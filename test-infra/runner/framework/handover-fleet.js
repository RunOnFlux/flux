import { expect } from 'chai';
import { createTestEnv } from './test-env.js';
import { pushTestApp } from './registry-helper.js';
import { buildSeedableApp } from './seed-helper.js';
import { execInContainer, killAppContainer, listAppContainers } from './container.js';
import { followPrimary, resetFdm } from './fdm-control.js';
import {
  electionDecisionCount, waitFor, waitForReconcileActuated, waitHolding,
} from './wait.js';
import { bootAndPeer, installOnNodes } from './reconciler-suite.js';
import { gComponent, watchGComponents } from './g-components.js';
import { hideFolderVolume, showFolderVolume } from './volume-fixture.js';
import {
  getFolderConfig, getFolderStatus, isDaemonUp, isFolderSynced, readPath, scanFolder,
} from './syncthing-real.js';
import { REGISTRY_FAULTS_HOST, REGISTRY_REPO_HOST } from './subnet-config.js';

// A g: app on two holders of a three-node fleet on real syncthing, for the suites in which
// a component of it cannot run on its primary, or on the standby. Its volume does not mount
// (loseVolume), or its container is gone and cannot be rebuilt (loseContainer). The app's
// images are pulled under the
// registry's second name, which a suite closes to one node (closeRegistryApart) or has refuse
// one app everywhere (setRegistryFault). FDM follows the app as the real one does. Node 2
// holds nothing and keeps the discovery ring whole.
//
// FIRST is installed first and is the primary; SECOND has its data and containers. A suite of
// more holders names them, in the order they are installed.

export const FIRST = 0;
export const SECOND = 1;
export const HOLDERS = [FIRST, SECOND];

// Retries come at most 20 s apart, so a registry opened again is found open soon, and the
// last rung, which hands the app back (4308), is minutes away.
const LADDER_MS = [0, 5000, ...Array(58).fill(20000)];

// How many passes a suite watches a primary decide to stay before it holds that it does.
const STAYED_PASSES = 5;

/**
 * Creates the fleet; bootHandoverFleet boots it. Two steps, so a suite holds the env,
 * and its teardown covers the fleet, before anything of the boot can fail.
 * @param {object} opts
 * @param {object} opts.hookCtx The suite's `before` context
 * @param {object} [opts.fluxapps] More of the fleet's fluxapps settings
 * @param {object} [opts.env] More of the fleet, as createTestEnv takes it
 * @returns {Promise<object>} The env.
 */
export function createHandoverFleet({ hookCtx, fluxapps = {}, env: moreFleet = {} }) {
  return createTestEnv({
    hookCtx,
    nodes: 3,
    syncthing: 'binary',
    tickerAutostart: false,
    ...moreFleet,
    configOverrides: {
      fluxapps: {
        minOutgoing: 1, minIncoming: 1, crashBackoffDelaysMs: LADDER_MS, ...fluxapps,
      },
    },
  });
}

/**
 * Peers the fleet and waits for its syncthing daemons, FDM reset.
 * @param {object} env
 * @returns {Promise<void>}
 */
export async function bootHandoverFleet(env) {
  await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
  await Promise.all(env.clients.map((c, i) => waitFor(() => isDaemonUp(c), {
    timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
  })));
  await resetFdm();
}

/**
 * Places one app of its own on the fleet; a fleet holds as many as a suite places.
 * @param {object} env
 * @param {string} appName
 * @param {string[]} components Names of its g: components, in compose order.
 * @param {object} [opts]
 * @param {number[]} [opts.holders] The nodes that hold it, the primary first.
 * @param {string[]} [opts.unsynced] Names of components after those, whose data does not sync.
 * @param {boolean} [opts.writes] Whether each component writes `<name>.txt` into its data.
 * @returns {Promise<object>}
 */
export async function placeHandoverApp(env, appName, components, { writes = true, unsynced = [], holders = HOLDERS } = {}) {
  const client = (i) => env.clients[i];
  const watch = watchGComponents(() => env, { appName, components, holders });
  const { folderOf, oneHolderAtMost } = watch;
  const idOf = (name) => `${name}_${appName}`;
  const anchor = idOf(components[0]);
  const roots = {};
  const file = (name, relative) => `${roots[name]}/appdata/${relative}`;
  const hasData = async (i, name) => {
    if (writes) return isFolderSynced(client(i), folderOf(name));
    return (await getFolderStatus(client(i), folderOf(name)).catch(() => null))?.state === 'idle';
  };
  const built = async (i, name) => (await listAppContainers(client(i).container, { all: true })).some((c) => c.name === folderOf(name));

  await pushTestApp(appName, 'v1', appName, { user: 1000 });
  await followPrimary(appName, { nodes: env.clients.map((c) => new URL(c.url).host), gNames: components.map(folderOf) });
  const app = await buildSeedableApp({
    env,
    name: appName,
    instances: holders.length,
    compose: [...components, ...unsynced].map((name) => {
      const component = gComponent(appName, name);
      return {
        ...component,
        repotag: component.repotag.replace(REGISTRY_REPO_HOST, REGISTRY_FAULTS_HOST),
        ...(writes ? {} : { environmentParameters: [] }),
        ...(unsynced.includes(name) ? { containerData: '/appdata' } : {}),
      };
    }),
  });
  const [primary, ...standbys] = holders;
  await installOnNodes(env, app, [primary]);
  await waitHolding(async () => (await oneHolderAtMost())[primary].length === components.length, {
    timeout: 300000, interval: 3000, label: `the first holder runs ${appName}`,
  });
  await Promise.all(components.map(async (name) => {
    roots[name] = (await getFolderConfig(client(primary), folderOf(name))).path;
  }));
  // One at a time: the election ranks the holders in the order they were installed.
  // eslint-disable-next-line no-restricted-syntax
  for (const standby of standbys) {
    // eslint-disable-next-line no-await-in-loop
    await installOnNodes(env, app, [standby]);
    // eslint-disable-next-line no-await-in-loop
    await waitFor(async () => (await Promise.all([
      ...components.map((name) => hasData(standby, name)),
      ...[...components, ...unsynced].map((name) => built(standby, name)),
    ])).every(Boolean), {
      timeout: 300000, interval: 3000, label: `node ${standby} has the data and the containers of ${appName}`,
    });
  }

  const placed = {
    ...watch,
    appName,
    identifier: anchor,
    built,
    /** Writes a file into a component's data on a node. */
    write: async (i, name, relative, content) => {
      const wrote = await execInContainer(client(i).container, `printf '%s' '${content}' > ${file(name, relative)}`);
      if (wrote.exitCode !== 0) throw new Error(`write ${relative} on node ${i}: ${wrote.output}`);
    },
    read: (i, name, relative) => readPath(client(i), file(name, relative)),
    /** Removes every file of a component's data on a node, its folders left. */
    removeData: async (i, name) => {
      const removed = await execInContainer(client(i).container, `find ${file(name, '')} -type f -delete && find ${file(name, '')} -type f | wc -l`);
      if (removed.exitCode !== 0 || removed.stdout.trim() !== '0') throw new Error(`removeData ${name} on node ${i}: ${removed.output}`);
    },
    folderType: async (i, name) => (await getFolderConfig(client(i), folderOf(name)))?.type,
    /** Removes a component's container on a node whose registry is closed, and returns once its rebuild has failed. */
    loseContainer: async (i, name) => {
      const afterId = client(i).getLastEventId();
      const removed = await killAppContainer(client(i).container, appName, name);
      if (removed.exitCode !== 0) throw new Error(`loseContainer ${name} on node ${i}: ${removed.output}`);
      await waitForReconcileActuated(client(i), idOf(name), 'recreateFailedKept', 120000, { afterId });
    },
    /** This node's hand-overs since `afterId`: `{ appName, cannotRun, holder }`. */
    handedOver: (i, afterId) => client(i).getEventBuffer()
      .filter((e) => e.event === 'masterSlave:handedOver' && e.id > afterId && e.data.appName === appName)
      .map((e) => e.data),
    waitForHandedOver: (i, afterId, timeout = 120000) => client(i)
      .waitForEvent('masterSlave:handedOver', (d) => d.appName === appName, timeout, { afterId }),
    /**
     * Unmounts a component's volume on a node so that it does not mount again, and the node cannot
     * tell why: it keeps the app and tries again, until giveVolumeBack.
     */
    loseVolume: (i, name) => hideFolderVolume(client(i).container, folderOf(name)),
    /** Has a node's syncthing scan a component's folder while its volume is away, which puts the folder in error. */
    findVolumeAway: async (i, name) => {
      await scanFolder(client(i), folderOf(name));
      await waitFor(async () => (await getFolderStatus(client(i), folderOf(name))).state === 'error', {
        timeout: 60000, interval: 1000, label: `syncthing on node ${i} has the folder of ${name} in error`,
      });
    },
    giveVolumeBack: (i, name) => showFolderVolume(client(i).container, folderOf(name)),
    /**
     * Samples a node's copy of what each g: component wrote every 2 s. `stop()` tells the names of
     * the components it was ever missing from.
     */
    watchCopies: (i) => {
      const missing = new Set();
      const sampler = setInterval(() => components.forEach((name) => {
        readPath(client(i), file(name, `${name}.txt`)).then((content) => { if (content !== name) missing.add(name); }).catch(() => {});
      }), 2000);
      return { stop: () => { clearInterval(sampler); return [...missing]; } };
    },
    waitForRebuilt: (i, name, afterId, timeout = 120000) => waitForReconcileActuated(client(i), idOf(name), 'recreated', timeout, { afterId }),
    /** Holds, asserted on every poll, until node i runs every g: component and no other node any. */
    waitForRunsAll: (i, timeout = 300000) => waitHolding(async () => (await oneHolderAtMost())[i].length === components.length, {
      timeout, interval: 2000, label: `node ${i} runs ${appName}`,
    }),
    /**
     * Holds, asserted on every poll, until one holder has run every g: component for 20 s, the
     * other none, and both have every container. Which one runs is whichever could first; one that
     * is still stopping what it ran is not it.
     * @returns {Promise<number>} The holder that runs the app.
     */
    waitForOneRunsAll: async (timeout = 300000) => {
      let runner;
      let since;
      await waitHolding(async () => {
        const running = await oneHolderAtMost();
        const now = holders.find((i) => running[i].length === components.length);
        if (now === undefined || now !== runner) since = Date.now();
        runner = now;
        if (runner === undefined || Date.now() - since < 20000) return false;
        return (await Promise.all(holders.flatMap((i) => components.map((name) => built(i, name))))).every(Boolean);
      }, { timeout, interval: 2000, label: `one holder runs ${appName} and both have its containers` });
      return runner;
    },
    /**
     * Returns once node i has decided STAYED_PASSES more times that no holder can take over,
     * and has not handed the app over since `afterId`, asserted on every poll.
     */
    waitForStayed: async (i, afterId, whilePolling = async () => {}) => {
      const from = await electionDecisionCount(client(i), anchor, 'noHolderCanTakeOver');
      await waitHolding(async () => {
        expect(placed.handedOver(i, afterId), `node ${i} handed the app over`).to.deep.equal([]);
        await oneHolderAtMost();
        await whilePolling();
        return await electionDecisionCount(client(i), anchor, 'noHolderCanTakeOver') >= from + STAYED_PASSES;
      }, { timeout: 180000, interval: 2000, label: `node ${i} finds no holder able to take ${appName} over` });
    },
    installedOn: async (i) => ((await client(i).getInstalledApps()).data ?? []).some((a) => a.name === appName),
  };
  return placed;
}
