import { createTestEnv } from './test-env.js';
import { pushImage } from './registry-helper.js';
import { buildSeedableSyncthingApp } from './seed-helper.js';
import { execInContainer, getAppContainerStatus } from './container.js';
import { electMaster, resetFdm } from './fdm-control.js';
import { waitFor, waitForFolderTakenOn, waitForUp, waitForElectionDecisions } from './wait.js';
import { bootAndPeer, installOnNodes, seedSyncScopedData } from './reconciler-suite.js';
import { isDaemonUp, listFolderFiles, scanFolder } from './syncthing-real.js';

// A single-writer (g:) app on two holders of a three-node fleet, for the suites
// that take its primary away and watch what the standby does: B runs it, A holds
// a synced copy and has read B off FDM, C holds nothing and keeps the discovery
// ring closed.
//
// Locations outlive every wait a suite makes, so they do not release the standby
// in place of what the suite is about.

export const A = 0;
export const B = 1;
export const C = 2;

export const LOCATION_TTL_S = 30 * 60;

const appDir = (name) => `/mnt/appdata/flux-apps/flux${name}_${name}`;

async function isUp(client, appName) {
  const status = await getAppContainerStatus(client.container, appName);
  return !!(status && status.status.startsWith('Up'));
}

/**
 * Boots the fleet: three nodes running real syncthing, peered, FDM reset.
 * @param {object} opts
 * @param {object} opts.hookCtx The suite's `before` context
 * @param {number} opts.absenceGraceS The fleet's shutdown window, and the grace
 *   a restarted syncthing waits out
 * @param {object} [opts.peers] The fleet's peer liveness, both halves, when the
 *   suite needs other than the shared fleet's
 * @param {object} [opts.system] The fleet's system settings, when the suite needs
 *   other than the shared fleet's
 * @param {object} [opts.env] More fleet: nodes beyond the three, deferred ones,
 *   collateral shared between machines - as createTestEnv takes them
 * @returns {Promise<object>} The env.
 */
export async function bootSilentPrimaryFleet({
  hookCtx, absenceGraceS, peers, system, env: moreFleet = {},
}) {
  const env = await createTestEnv({
    hookCtx,
    nodes: 3,
    ...moreFleet,
    syncthing: 'binary',
    tickerAutostart: false,
    configOverrides: {
      fluxapps: {
        minOutgoing: 1,
        minIncoming: 1,
        absenceGraceS,
        locationTtlS: LOCATION_TTL_S,
      },
      ...(peers ? { peers } : {}),
      ...(system ? { system } : {}),
    },
  });
  await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
  await Promise.all(env.clients.map((c, i) => c && waitFor(() => isDaemonUp(c), {
    timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
  })));
  await resetFdm();
  return env;
}

/**
 * Places a g: app on a fleet bootSilentPrimaryFleet booted: B the primary, A the
 * standby holding its data. Samples, from then until `stop`, every moment more
 * than one node runs it. A fleet holds as many of these apps as a suite places.
 * @param {object} env
 * @param {string} appName
 * @returns {Promise<object>}
 */
export async function placeSilentPrimaryAppOn(env, appName) {
  const identifier = `${appName}_${appName}`;
  const client = (i) => env.clients[i];
  await pushImage(appName, 'v1');
  // Two instances: the holders the suites place. Wanting more, the spawner would
  // place a third on C, which would then judge and take over beside them.
  const app = await buildSeedableSyncthingApp({ name: appName, mode: 'g', instances: 2 });

  await electMaster(appName, client(B).ip);
  const primaryAfter = client(B).getLastEventId();
  await installOnNodes(env, app, [B]);
  await waitForFolderTakenOn(client(B), identifier, 120000, { afterId: primaryAfter });
  await seedSyncScopedData(env, appName, B);
  await waitForUp(client(B), appName, 'the primary is running', { timeout: 180000, interval: 3000 });

  const standbyAfter = client(A).getLastEventId();
  await installOnNodes(env, app, [A]);
  await waitForFolderTakenOn(client(A), identifier, 120000, { afterId: standbyAfter });
  await waitFor(async () => (await listFolderFiles(client(A), `${appDir(appName)}/appdata`)).split(' ').includes('seed-data'), {
    timeout: 240000, interval: 5000, label: 'the primary\'s data reached the standby',
  });
  // Once FDM goes quiet the standby asks the primary it read off FDM.
  await waitForElectionDecisions(client(A), identifier, 'primaryObserved', 1, { timeout: 60000 });

  const twoRan = [];
  const sampler = setInterval(() => {
    // every node the fleet has started, a deferred one included once it has
    Promise.all(env.clients.filter(Boolean).map((c) => isUp(c, appName)))
      .then((up) => { if (up.filter(Boolean).length > 1) twoRan.push(Date.now()); })
      .catch(() => {});
  }, 2000);

  return {
    env,
    app,
    identifier,
    // When more than one node ran the component.
    twoRan,
    stop: () => clearInterval(sampler),
    isUp: (i) => isUp(client(i), appName),
    // How many times node i's election judged a silent peer with this verdict.
    verdicts: (i, verdict) => client(i).getDecisionCount('peer:silenceVerdict', identifier, verdict),
    // Node i's changes of role to primary after `afterId`.
    becamePrimary: (i, afterId) => client(i).getEventBuffer()
      .filter((e) => e.event === 'primaryRole:changed' && e.id > afterId
        && e.data?.identifier === identifier && e.data?.to === 'primary'),
  };
}

/**
 * placeSilentPrimaryAppOn, with files the primary wrote and the standby holds.
 * @param {object} env
 * @param {string} appName
 * @param {string[]} files Names of the files, each holding its name.
 * @returns {Promise<object>} The app, and:
 *   holdsEveryFile(i): whether node i's volume holds every file, the seeded one included;
 *   watchFiles(i): samples node i's volume every 2 s until its `stop()`, which returns
 *   whether a file was ever missing from it.
 */
export async function placeSilentPrimaryAppWithFiles(env, appName, files) {
  const app = await placeSilentPrimaryAppOn(env, appName);
  const folder = `flux${appName}_${appName}`;
  const appdata = `${appDir(appName)}/appdata`;
  const wanted = ['seed-data', ...files];
  const holdsEveryFile = async (i) => {
    const held = (await listFolderFiles(env.clients[i], appdata)).split(' ');
    return wanted.every((name) => held.includes(name));
  };
  const wrote = await execInContainer(env.clients[B].container, files.map((name) => `printf '${name}' > ${appdata}/${name}`).join(' && '));
  if (wrote.exitCode !== 0) throw new Error(`placeSilentPrimaryAppWithFiles: ${wrote.output}`);
  await scanFolder(env.clients[B], folder);
  await waitFor(() => holdsEveryFile(A), { timeout: 240000, interval: 3000, label: `the standby holds every file of ${appName}` });
  return {
    ...app,
    folder,
    holdsEveryFile,
    watchFiles: (i) => {
      let missing = false;
      const sampler = setInterval(() => {
        holdsEveryFile(i).then((held) => { if (!held) missing = true; }).catch(() => {});
      }, 2000);
      return { stop: () => { clearInterval(sampler); return missing; } };
    },
  };
}

/**
 * Boots the fleet and places one app on it: bootSilentPrimaryFleet, then
 * placeSilentPrimaryAppOn.
 * @param {object} opts As bootSilentPrimaryFleet, and `appName`.
 * @returns {Promise<object>}
 */
export async function placeSilentPrimaryApp({ appName, ...fleet }) {
  const env = await bootSilentPrimaryFleet(fleet);
  return placeSilentPrimaryAppOn(env, appName);
}
