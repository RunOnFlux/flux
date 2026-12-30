// Single-writer apps on two holders of a three-node fleet, on real syncthing, for
// the suites in which the standby's copy is changed to nothing while the primary
// still holds the data: A the standby, B the primary, C holds nothing and keeps the
// discovery ring closed. Each app's data is changed in one way, so that one figure
// of the standby's own index, a different one in each, is all that says its copy is
// not the cluster's.
import { expect } from 'chai';
import { createTestEnv } from './test-env.js';
import { A, B, LOCATION_TTL_S } from './silent-primary.js';
import { execInContainer, isAppContainerRunning, releaseFluxos } from './container.js';
import { pushImage, mirrorExecutorImage, executorImageReference } from './registry-helper.js';
import { buildSeedableSyncthingApp } from './seed-helper.js';
import { electMaster, resetFdm } from './fdm-control.js';
import { waitFor, waitForUp, waitForElectionDecisions } from './wait.js';
import { bootAndPeer, installOnNodes } from './reconciler-suite.js';
import {
  getConnectedDevices, getDeviceId, getFolders, getFolderStatus, isDaemonUp, readPath, scanFolder, startDaemon,
} from './syncthing-real.js';

export { A, B };
export const SYNC_MS = 300000;
const ABSENCE_GRACE_S = 120;
const PHANTOM = 'phantom_index_empty_disk';
const CONTENT = 'written-by-the-primary';
const FILE_MOUNT = 'settings.ini';
const CHANGE_FIGURES = ['receiveOnlyChangedFiles', 'receiveOnlyChangedDirectories', 'receiveOnlyChangedSymlinks', 'receiveOnlyChangedDeletes'];

/**
 * @param {function(): object} getEnv The suite's environment, once `boot` has made it.
 * @returns {object} The apps, and what a suite does and reads on their two holders.
 */
export function standbyChangedToNothing(getEnv) {
  const stamp = Date.now();
  const client = (i) => getEnv().clients[i];
  const sh = async (i, command) => {
    const r = await execInContainer(client(i).container, `sh -c '${command}'`);
    if (r.exitCode !== 0) throw new Error(`node ${i}: ${command}: ${r.output}`);
    return r.stdout.trim();
  };
  const describeApp = (short, {
    extraMounts = [], data, change, figure, ownChange,
  }) => {
    const name = `e2enothing${short}${stamp}`;
    const folder = `flux${name}_${name}`;
    return {
      name, folder, identifier: `${name}_${name}`, root: `/mnt/appdata/flux-apps/${folder}`, extraMounts, data, change, figure, ownChange,
    };
  };
  // `data`: the files the primary writes. `change`: what is done to them on the standby,
  // from the volume's root. `figure`: the figure of the standby's index that then counts them.
  // `ownChange`: makes one more entry of that kind, which nothing but the standby has a history of.
  const apps = [
    describeApp('dirs', {
      data: ['appdata/world.sav', 'appdata/second.sav'],
      change: 'rm appdata/world.sav appdata/second.sav && mkdir appdata/world.sav appdata/second.sav',
      figure: 'receiveOnlyChangedDirectories',
      ownChange: 'mkdir appdata/made-on-the-standby',
    }),
    describeApp('links', {
      data: ['appdata/world.sav', 'appdata/second.sav'],
      change: 'rm appdata/world.sav appdata/second.sav && ln -s /etc/hostname appdata/world.sav && ln -s /etc/hostname appdata/second.sav',
      figure: 'receiveOnlyChangedSymlinks',
      ownChange: 'ln -s /etc/hostname appdata/made-on-the-standby',
    }),
    describeApp('filemount', {
      extraMounts: [`f:${FILE_MOUNT}:/etc/${FILE_MOUNT}`],
      // Both names of the file mount replicate while a holder on an earlier release may hold the app.
      data: [`file-mounts/${FILE_MOUNT}`, FILE_MOUNT],
      change: `: > file-mounts/${FILE_MOUNT} && : > ${FILE_MOUNT}`,
      figure: 'receiveOnlyChangedFiles',
      ownChange: ': > file-mounts/made-on-the-standby',
    }),
  ];
  const folderType = async (i, app) => (await getFolders(client(i))).find((folder) => folder.id === app.folder)?.type;
  const isUp = (i, app) => isAppContainerRunning(client(i).container, app.name);

  /**
   * Boots the fleet and places every app: B runs it, A holds a synced copy of what
   * B wrote and has read B off FDM.
   * @param {object} hookCtx The suite's `before` context.
   * @returns {Promise<object>} The environment.
   */
  async function boot(hookCtx) {
    const env = await createTestEnv({
      hookCtx,
      nodes: 3,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: {
        fluxapps: {
          minOutgoing: 1,
          minIncoming: 1,
          absenceGraceS: ABSENCE_GRACE_S,
          locationTtlS: LOCATION_TTL_S,
          volumeOperations: { image: executorImageReference() },
        },
      },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all([A, B].map((i) => waitFor(() => isDaemonUp(env.clients[i]), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));
    await resetFdm();
    // eslint-disable-next-line no-restricted-syntax
    for (const app of apps) {
      /* eslint-disable no-await-in-loop */
      await pushImage(app.name, 'v1');
      const spec = await buildSeedableSyncthingApp({
        name: app.name, mode: 'g', instances: 2, extraMounts: app.extraMounts,
      });
      await electMaster(app.name, env.clients[B].ip);
      await installOnNodes(env, spec, [B]);
      await waitForUp(env.clients[B], app.name, `${app.name}: the primary runs`, { timeout: SYNC_MS, interval: 3000 });
      await waitFor(async () => (await getFolders(env.clients[B])).find((folder) => folder.id === app.folder)?.type === 'sendreceive', {
        timeout: SYNC_MS, interval: 3000, label: `${app.name}: the primary's folder sends`,
      });
      // One name of a file mount is a link to the other on the primary: written once.
      const written = [...new Set(app.data.map((file) => file.split('/').pop()))].map((base) => app.data.find((file) => file.endsWith(base)));
      const wrote = await execInContainer(env.clients[B].container, `sh -c '${written.map((file) => `printf ${CONTENT} > ${app.root}/${file}`).join(' && ')}'`);
      if (wrote.exitCode !== 0) throw new Error(`fixture: ${app.name}: ${wrote.output}`);
      await scanFolder(env.clients[B], app.folder);
      await installOnNodes(env, spec, [A]);
      await waitFor(async () => (await Promise.all(app.data.map((file) => readPath(env.clients[A], `${app.root}/${file}`))))
        .every((content) => content === CONTENT), {
        timeout: SYNC_MS, interval: 3000, label: `${app.name}: what the primary wrote reached the standby`,
      });
      const standbyFolder = (await getFolders(env.clients[A])).find((folder) => folder.id === app.folder)?.type;
      expect(standbyFolder, `fixture: ${app.name}: the standby's folder`).to.equal('receiveonly');
      await waitForElectionDecisions(env.clients[A], app.identifier, 'primaryObserved', 1, { timeout: 60000 });
      /* eslint-enable no-await-in-loop */
    }
    return env;
  }

  /**
   * Changes an app's data to nothing on the standby and has syncthing see it. Its
   * own index must then hold no file bytes, need nothing, and count the changed
   * files under the app's figure alone.
   * @param {object} app
   * @param {{withOwnChange?: boolean}} [options] `withOwnChange`: the app's own
   *   change is made on the standby as well: one more entry under the same figure,
   *   with no history but the standby's.
   */
  async function changeOnStandby(app, { withOwnChange = false } = {}) {
    await sh(A, `cd ${app.root} && ${app.change}${withOwnChange ? ` && ${app.ownChange}` : ''}`);
    await scanFolder(client(A), app.folder);
    const expected = {
      holdsData: true, localBytes: 0, needBytes: 0, ...Object.fromEntries(CHANGE_FIGURES.map((name) => [name, 0])),
    };
    expected[app.figure] = app.data.length + (withOwnChange ? 1 : 0);
    let says;
    await waitFor(async () => {
      const status = await getFolderStatus(client(A), app.folder);
      says = {
        holdsData: status.globalBytes > 0, localBytes: status.localBytes, needBytes: status.needBytes, ...Object.fromEntries(CHANGE_FIGURES.map((name) => [name, status[name]])),
      };
      return JSON.stringify(says) === JSON.stringify(expected);
    }, { timeout: 60000, interval: 2000, label: `fixture: ${app.name}: the standby's own index says ${JSON.stringify(expected)}` })
      .catch((error) => { throw new Error(`${error.message}; it says ${JSON.stringify(says)}`); });
  }

  // How many times the standby was refused, as a seed and as a synced copy, over a stale index.
  const seedRefusals = (app) => client(A).getDecisionCount('syncthing:seedRefused', app.folder, PHANTOM);
  const promotionRefusals = (app) => client(A).getDecisionCount('syncthing:promotionRefused', app.folder, PHANTOM);

  // The times the standby's folder turned to send since `since`. Read from the event:
  // a folder that sends for a moment and is turned back is missed by a look at its type.
  const turnedToSend = (app, since) => client(A).getEventBuffer()
    .filter((e) => e.id > since && e.event === 'syncthing:folderWritable' && e.data?.folder === app.folder).length;

  /**
   * Waits until the standby, named by FDM, has decided whether its folder may send,
   * and expects that it was refused, by the count given, and has neither sent since
   * `since` nor runs the app.
   * @param {object} app
   * @param {function(object): Promise<number>} refusals seedRefusals or promotionRefusals.
   * @param {number} since The standby's last event id before its FluxOS started.
   */
  async function expectStaysReceiving(app, refusals, since) {
    await waitFor(async () => (await refusals(app)) > 0 || turnedToSend(app, since) > 0, {
      timeout: SYNC_MS, interval: 1000, label: `${app.name}: the standby FDM names has decided whether its folder may send`,
    });
    expect(turnedToSend(app, since), 'times the standby\'s folder turned to send').to.equal(0);
    expect(await refusals(app), 'times the folder was refused as a stale index').to.be.above(0);
    // The refusal has the folder's own index dropped: syncthing does not hold the folder
    // for the moment between its removal and its return.
    await waitFor(async () => Boolean(await folderType(A, app)), { timeout: 60000, interval: 500, label: `${app.name}: syncthing holds the standby's folder` });
    expect(await folderType(A, app), 'the standby\'s folder').to.equal('receiveonly');
    expect(await isUp(A, app), 'the standby runs the app on what it holds').to.equal(false);
  }

  const holds = (i, app) => Promise.all(app.data.map((file) => readPath(client(i), `${app.root}/${file}`)));
  const whole = (app) => app.data.map(() => CONTENT);

  const healed = (app) => client(A).getDecisionCount('syncthing:volumeLostItsData', app.folder, 'healed');

  /**
   * Expects the standby, its data held since it was found without it, to have taken the
   * other holder's copy in place of its own changes, with that holder's data whole
   * throughout and the standby's folder never sending until it had.
   * @param {number} since The standby's last event id before its FluxOS started.
   */
  async function expectTakesTheOtherHoldersCopy(since) {
    // eslint-disable-next-line no-restricted-syntax
    for (const app of apps) {
      /* eslint-disable no-await-in-loop */
      await waitFor(async () => {
        expect(await holds(B, app), `${app.name}: what the other holder has`).to.deep.equal(whole(app));
        if ((await healed(app)) === 0) expect(turnedToSend(app, since), `${app.name}: times the standby's folder turned to send before it had the data back`).to.equal(0);
        return (await healed(app)) === 1 && JSON.stringify(await holds(A, app)) === JSON.stringify(whole(app));
      }, { timeout: SYNC_MS, interval: 2000, label: `${app.name}: the standby has the other holder's data in place of its own changes` });
      expect(await holds(B, app), `${app.name}: what the other holder has, once the standby has healed`).to.deep.equal(whole(app));
      /* eslint-enable no-await-in-loop */
    }
  }

  // Passes of the standby's heal that left its data held.
  const heldPasses = (app) => client(A).getDecisionCount('syncthing:volumeLostItsData', app.folder, 'held');
  const released = (app, since) => client(A).getEventBuffer()
    .some((e) => e.id > since && e.event === 'dataHold:released' && e.data?.identifier === app.identifier);
  const PASSES_HELD = 5;

  /**
   * Starts the primary's syncthing, its FluxOS still down, and expects the standby to
   * stay as it is, its data held: the primary's syncthing lists the data, and nobody on
   * the primary says what its volume holds.
   * @param {number} since The standby's last event id before its FluxOS started.
   */
  async function expectStaysHeldWhileThePrimarysFluxosIsDown(since) {
    const standbyDevice = await getDeviceId(client(A));
    await startDaemon(client(B), { paused: false });
    await waitFor(async () => (await getConnectedDevices(client(B))).includes(standbyDevice), {
      timeout: SYNC_MS, interval: 3000, label: 'the primary\'s syncthing is connected to the standby\'s',
    });
    // eslint-disable-next-line no-restricted-syntax
    for (const app of apps) {
      /* eslint-disable no-await-in-loop */
      const before = await heldPasses(app);
      await waitFor(async () => released(app, since) || (await heldPasses(app)) >= before + PASSES_HELD, {
        timeout: SYNC_MS, interval: 2000, label: `${app.name}: the standby's heal has passed ${PASSES_HELD} times beside the primary's syncthing, or its data is released`,
      });
      expect(released(app, since), `${app.name}: the standby's data is released`).to.equal(false);
      expect(await folderType(A, app), `${app.name}: the standby's folder`).to.equal('receiveonly');
      expect(await isUp(A, app), `${app.name}: the standby runs the app`).to.equal(false);
      expect(await holds(B, app), `${app.name}: what the primary has`).to.deep.equal(whole(app));
      /* eslint-enable no-await-in-loop */
    }
  }

  /**
   * Starts the primary's FluxOS, its syncthing already back, and expects the standby
   * to take the primary's copy in place of its own, then send and run each app, with
   * the primary's data whole on both.
   */
  async function expectHealsOnceThePrimaryAnswersAndTakesOver() {
    await releaseFluxos(client(B).container);
    // eslint-disable-next-line no-restricted-syntax
    for (const app of apps) {
      /* eslint-disable no-await-in-loop */
      await waitFor(async () => {
        expect(await holds(B, app), `${app.name}: what the primary has`).to.deep.equal(whole(app));
        return JSON.stringify(await holds(A, app)) === JSON.stringify(whole(app));
      }, { timeout: SYNC_MS, interval: 2000, label: `${app.name}: the standby has the primary's data again` });
      await waitFor(async () => (await folderType(A, app)) === 'sendreceive' && isUp(A, app), {
        timeout: SYNC_MS, interval: 3000, label: `${app.name}: the standby sends and runs the app`,
      });
      expect({ standby: await holds(A, app), primary: await holds(B, app) }, `${app.name}: what each has once the standby sends`)
        .to.deep.equal({ standby: whole(app), primary: whole(app) });
      /* eslint-enable no-await-in-loop */
    }
  }

  return {
    apps, boot, changeOnStandby, folderType, isUp, seedRefusals, promotionRefusals, expectStaysReceiving, expectTakesTheOtherHoldersCopy,
    expectStaysHeldWhileThePrimarysFluxosIsDown, expectHealsOnceThePrimaryAnswersAndTakesOver,
  };
}
