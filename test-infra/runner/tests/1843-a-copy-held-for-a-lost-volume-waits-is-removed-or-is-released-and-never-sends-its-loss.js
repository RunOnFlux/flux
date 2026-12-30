// weight: heavy
/*
 * A copy whose data is held because its volume lost it stays held through a FluxOS
 * restart, its owner's start and a time with no holder to take the data from; is removed
 * when it cannot take the data; and is released as it stands only when no holder lists
 * any data at all. In none of them does another holder lose a file.
 *
 * Two nodes hold each `s:` app, whose app saves a file as it stops. One holder's marker
 * and data go while its monitor is held (lost-volume.js), FluxOS finds the volume so, and
 * the case goes on from the state suite 1842 asserts: the component's data held, the
 * node's own index of the folder dropped, the folder receiving without its marker, the
 * app's late save on the volume.
 *   - FluxOS is started again there: the hold is read from the node, the reconciler
 *     keeps the component stopped for it, and the copy heals.
 *   - The holders are cut off from each other before FluxOS looks: the copy's index is
 *     dropped with no holder to send its list again, so it knows of no data anywhere.
 *     Nothing is reverted, the late save stays, the folder receives and the hold stands,
 *     pass after pass. Its owner starts the app: it stays
 *     stopped, the owner is told why, and a backup of it is refused. Joined again, it
 *     heals.
 *   - Its data cannot be written to: it is nudged, then the app is removed from that
 *     node, the hold going with it; the other holder runs on with its save. (The fleet
 *     has no third node to take the app, so the spawner then installs it there afresh.)
 *   - Both holders lose the data at once: neither has anything to heal from. Each is
 *     released as it stands, sends again and runs; the late saves are what the app has.
 *     The same with an app that saves nothing: both end empty, sending and running.
 *
 * Real syncthing. The monitor is let through one pass at a time until each state is
 * reached. The fleet keeps a holder's location for as long as production does: a holder
 * cut off for the length of a case is still a holder of its app.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { authenticate } from '../auth.js';
import { createTestEnv } from '../framework/test-env.js';
import { PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';
import { dbClient } from '../framework/db-client.js';
import { appOwnerKey } from '../framework/keys.js';
import { restartFluxos, isAppContainerRunning } from '../framework/container.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { componentStates } from '../framework/restore-fixture.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  isDaemonUp, holdsEveryFile, scanFolder, dropConnections, getConnectedDevices, getDeviceId, getFolderStatus,
} from '../framework/syncthing-real.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries } from '../framework/stray-entries.js';
import {
  lostVolumes, pushSavesOnStop, LOST, SAVE, SAVED_ON_STOP,
} from '../framework/lost-volume.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDER = 1; // loses its volume's data
const OTHER = 2;
const HOLDERS = [HOLDER, OTHER];
const SYNC_MS = 240000;
const FILE_MOUNT = 'f:settings.conf:/etc/settings.conf';
const PASSES = 4;

describe('a copy held for a lost volume', function () {
  let env;
  let cut = false;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const client = (node) => env.clients[node];
  const volumes = lostVolumes(() => env, SYNC_MS);
  const ownerAuth = async (node) => (await authenticate(client(node).url, appOwnerKey())).zelidauth;
  const app = (tag, { saves = true } = {}) => {
    const name = `e2eheld${tag}${stamp}`;
    const holders = fileMountHolders(() => env, { appName: name, file: 'settings.conf', syncMs: SYNC_MS });
    return {
      // Each app's save is its own: syncthing fills a file from any folder on the node that holds the same blocks.
      name, saves, save: `world-${tag}`, ...holders, strays: strayEntries(() => env, holders, SYNC_MS),
    };
  };
  const restarted = app('restart');
  const cutOff = app('cutoff');
  const stuck = app('stuck');
  const allLost = app('alllost');
  const allLostBare = app('bare', { saves: false });
  const APPS = [restarted, cutOff, stuck, allLost, allLostBare];

  const up = (a, node) => isAppContainerRunning(client(node).container, a.name);
  const keeps = async (a) => expect(await a.read(OTHER, SAVE), `${a.name}: the save on the other holder`).to.equal(a.save);
  const until = (a, condition, label, timeout = SYNC_MS) => waitFor(async () => {
    await keeps(a);
    return condition();
  }, { timeout, interval: 1000, label: `${a.name}: ${label}` });
  const stored = (a, node) => dbClient(node + 1).dataHold(a.identifier);

  // The holder's volume is found without its data: its data is held, its own index of the folder dropped, and the
  // app has stopped and saved. The monitor is held before its next pass, so the folder has no marker and takes nothing yet.
  async function heldWithItsLateSave(a, options) {
    const mark = await volumes.loseDataAndMarker(a, HOLDER, options);
    await volumes.stopped(a, HOLDER, mark);
    await until(a, async () => (await a.read(HOLDER, SAVED_ON_STOP)) === 'saved-on-stop', 'fixture: its app saved onto the emptied volume as it stopped');
    expect(volumes.heldThenIndexDropped(a, HOLDER, mark), `fixture: ${a.name}: its data held, then its own index dropped`).to.equal(true);
    expect(await volumes.folderType(a, HOLDER), `fixture: ${a.name}: the folder of the copy found without its data`).to.equal('receiveonly');
    expect(await volumes.hasMarker(a, HOLDER), `fixture: ${a.name}: a marker on the emptied volume before the next pass`).to.equal(false);
    expect(await volumes.has(a, HOLDER, SAVE), `fixture: ${a.name}: the lost save on the holder`).to.equal(false);
    return mark;
  }
  // Back as it was: the save it lost, none of what its app wrote after the loss, sending and running.
  async function healed(a) {
    await until(a, async () => (await a.read(HOLDER, SAVE)) === a.save, 'the save it lost is back on the holder', 2 * SYNC_MS);
    await until(a, async () => !(await volumes.has(a, HOLDER, SAVED_ON_STOP)), 'what its app wrote after the loss is gone from the holder');
    await waitForUp(client(HOLDER), a.name, `${a.name}: its component runs again`, { timeout: SYNC_MS, interval: 3000 });
    await a.strays.types([HOLDER], ['sendreceive'], `${a.name}: sends again`);
    await Promise.all(HOLDERS.map((node) => scanFolder(client(node), a.folderId)));
    await keeps(a);
    expect(await volumes.has(a, OTHER, SAVED_ON_STOP), `${a.name}: what the app wrote after the loss, on the other holder`).to.equal(false);
  }
  // The copy as it is held, once the monitor has made `PASSES` more passes.
  async function staysHeld(a, why) {
    const from = await volumes.heldPasses(a, HOLDER);
    await volumes.passes(HOLDER, PASSES);
    expect(await volumes.folderType(a, HOLDER), `${a.name}: the folder, ${why}`).to.equal('receiveonly');
    expect(await up(a, HOLDER), `${a.name}: its component runs, ${why}`).to.equal(false);
    expect(await stored(a, HOLDER), `${a.name}: the hold as the node has it stored, ${why}`).to.equal(LOST);
    expect(await volumes.heldPasses(a, HOLDER), `${a.name}: passes that found it held, ${why}`).to.be.at.least(from + PASSES);
    expect(await volumes.outcome(a, HOLDER, 'healed'), `${a.name}: heals, ${why}`).to.equal(0);
    expect(await volumes.outcome(a, HOLDER, 'nothingListed'), `${a.name}: releases for a cluster that lists nothing, ${why}`).to.equal(0);
  }

  before(async function () {
    this.timeout(1700000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: {
        fluxapps: {
          ...PRODUCTION_LOCATION_EXPIRIES, minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() },
        },
      },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(HOLDERS.map((node) => waitFor(() => isDaemonUp(client(node)), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${node}`,
    })));
    await Promise.all(APPS.map((a) => (a.saves ? pushSavesOnStop(a.name) : pushBusybox(a.name, 'v1'))));
    // eslint-disable-next-line no-restricted-syntax
    for (const a of APPS) {
      /* eslint-disable no-await-in-loop */
      const built = await buildSeedableSyncthingApp({ name: a.name, mode: 's', instances: 2, extraMounts: [FILE_MOUNT] });
      await installOnNodes(env, built, [HOLDER]);
      await waitForUp(client(HOLDER), a.name, `${a.name} runs on its holder`, { timeout: SYNC_MS, interval: 3000 });
      await installOnNodes(env, built, [OTHER]);
      await waitForUp(client(OTHER), a.name, `${a.name} runs on the other holder`, { timeout: SYNC_MS, interval: 3000 });
      await a.strays.types(HOLDERS, ['sendreceive', 'sendreceive'], `${a.name}: its folders send`);
      await a.sh(HOLDER, `echo ${a.save} > ${a.volume}/${SAVE}`);
      await scanFolder(client(HOLDER), a.folderId);
      await a.arrives(OTHER, SAVE, a.save, 'the save');
      await waitFor(() => holdsEveryFile(client(OTHER), a.folderId, 1), { timeout: SYNC_MS, interval: 2000, label: `${a.name}: the other holder's index lists it` });
      /* eslint-enable no-await-in-loop */
    }
  });

  // A case that fails leaves no monitor held and no holders cut off for the next.
  afterEach(async function () {
    this.timeout(120000);
    await Promise.all(HOLDERS.map((node) => client(node).releaseAllCheckpoints().catch(() => {})));
    if (cut) {
      await env.healPartition([HOLDER], [OTHER]).catch(() => {});
      cut = false;
    }
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('is still held once FluxOS has started again, and heals', async function () {
    this.timeout(6 * SYNC_MS);
    const a = restarted;
    await heldWithItsLateSave(a);
    expect(await stored(a, HOLDER), 'the hold as the node has it stored, before the restart').to.equal(LOST);

    await restartFluxos(client(HOLDER).container);

    await until(a, async () => (await volumes.reconcilerHolds(a, HOLDER)) > 0, `since the restart, the reconciler has kept it stopped as ${LOST}`);
    await healed(a);
    expect(await stored(a, HOLDER), 'the hold as the node has it stored, once healed').to.equal(false);
  });

  it('reverts nothing and sends nothing while no holder is there to take the data from, whatever its owner asks, and heals once one is', async function () {
    this.timeout(8 * SYNC_MS);
    const a = cutOff;
    // Cut off before FluxOS looks: the index is dropped with no other holder to send its list again.
    await heldWithItsLateSave(a, {
      beforeItLooks: async () => {
        await env.partitionGroups([HOLDER], [OTHER]);
        cut = true;
        await dropConnections(client(HOLDER), [client(OTHER)]);
      },
    });
    expect((await getFolderStatus(client(HOLDER), a.folderId)).globalBytes, 'fixture: bytes the cut-off copy knows any holder to list').to.equal(0);
    await volumes.letOn(HOLDER);

    await until(a, () => volumes.hasMarker(a, HOLDER), 'canary: a pass has made the marker, so the folder is out of error and has been read');
    await staysHeld(a, 'cut off from the other holder');
    expect(await a.read(HOLDER, SAVED_ON_STOP), 'canary: nothing was reverted, its app\'s late save still on the volume').to.equal('saved-on-stop');
    expect(await volumes.has(a, HOLDER, SAVE), 'the lost save on the holder').to.equal(false);

    // Its owner starts it: the hold is not theirs to lift.
    const auth = await ownerAuth(HOLDER);
    const keptStopped = await volumes.reconcilerHolds(a, HOLDER);
    await client(HOLDER).getAuthed(`/apps/appstart/${a.name}`, auth);
    await waitFor(async () => (await volumes.reconcilerHolds(a, HOLDER)) > keptStopped, {
      timeout: SYNC_MS, interval: 1000, label: `${a.name}: the reconciler has left it stopped as ${LOST} since its owner's start`,
    });
    await staysHeld(a, 'after its owner\'s start');
    const states = await componentStates(client(HOLDER), a.name, auth);
    expect(states.status, `its owner's reading: ${JSON.stringify(states)}`).to.equal('success');
    expect(states.data.map(({ component, running, desired, reason }) => ({
      component, running, desired, reason,
    })), 'what its owner is told').to.deep.equal([{
      component: a.identifier, running: false, desired: false, reason: LOST,
    }]);
    const backup = await client(HOLDER).appendBackupTask(a.name, [a.name], auth);
    expect(String(typeof backup === 'string' ? backup : JSON.stringify(backup)), 'a backup of the held component').to.include('holds none of its data');
    await staysHeld(a, 'after a backup of it was asked for');

    // The holders reach each other again.
    await env.healPartition([HOLDER], [OTHER]);
    cut = false;
    const peer = await getDeviceId(client(OTHER));
    await waitFor(async () => (await getConnectedDevices(client(HOLDER))).includes(peer), {
      timeout: SYNC_MS, interval: 2000, label: `${a.name}: the holders' syncthing are connected again`,
    });
    await healed(a);
    expect(await volumes.outcome(a, HOLDER, 'healed'), 'heals').to.equal(1);
  });

  it('is nudged, then removed from the node, when it cannot take the data; the other holder runs on', async function () {
    this.timeout(6 * SYNC_MS);
    const a = stuck;
    const mark = await volumes.loseDataAndMarker(a, HOLDER);
    await volumes.stopped(a, HOLDER, mark);
    // Nothing can be written into its data, or taken out of it.
    await a.sh(HOLDER, `chattr +i ${a.volume}/appdata`);
    await volumes.letOn(HOLDER);

    await keeps(a);
    await client(HOLDER).waitForEvent('app:removed', (data) => data?.name === a.name, 2 * SYNC_MS, { afterId: mark });
    expect(await volumes.outcome(a, HOLDER, 'healed'), 'heals').to.equal(0);
    expect(await stored(a, HOLDER), 'the hold, once the app is removed from the node').to.not.equal(LOST);
    expect(await up(a, OTHER), 'the other holder\'s component runs').to.equal(true);
    await keeps(a);
  });

  [allLost, allLostBare].forEach((a) => {
    it(`is released as it stands when every holder lost the data and none lists any: ${a.saves ? 'the app\'s late saves are its data' : 'an app that saved nothing ends empty'}`, async function () {
      this.timeout(6 * SYNC_MS);
      const marks = {};
      // eslint-disable-next-line no-restricted-syntax
      for (const node of HOLDERS) {
        // eslint-disable-next-line no-await-in-loop
        marks[node] = await volumes.loseDataAndMarker(a, node);
      }
      await Promise.all(HOLDERS.map(async (node) => {
        await volumes.stopped(a, node, marks[node]);
        if (a.saves) await waitFor(async () => (await a.read(node, SAVED_ON_STOP)) === 'saved-on-stop', { timeout: SYNC_MS, interval: 1000, label: `${a.name}: fixture: its app saved as it stopped on node ${node}` });
        expect(await stored(a, node), `fixture: ${a.name}: the hold stored on node ${node}`).to.equal(LOST);
      }));
      await Promise.all(HOLDERS.map((node) => volumes.letOn(node)));

      await Promise.all(HOLDERS.map((node) => waitForUp(client(node), a.name, `${a.name}: its component runs again on node ${node}`, { timeout: 2 * SYNC_MS, interval: 3000 })));
      await a.strays.types(HOLDERS, ['sendreceive', 'sendreceive'], `${a.name}: both folders send again`);
      // eslint-disable-next-line no-restricted-syntax
      for (const node of HOLDERS) {
        /* eslint-disable no-await-in-loop */
        expect(await volumes.outcome(a, node, 'nothingListed'), `node ${node}: releases for a cluster that lists nothing`).to.equal(1);
        expect(await volumes.outcome(a, node, 'healed'), `node ${node}: heals`).to.equal(0);
        expect(await stored(a, node), `node ${node}: the hold as the node has it stored`).to.equal(false);
        expect(await volumes.has(a, node, SAVE), `node ${node}: the save every holder lost`).to.equal(false);
        if (a.saves) expect(await a.read(node, SAVED_ON_STOP), `node ${node}: its app's late save`).to.equal('saved-on-stop');
        /* eslint-enable no-await-in-loop */
      }
      if (!a.saves) {
        await Promise.all(HOLDERS.map((node) => scanFolder(client(node), a.folderId)));
        // Each holder settles its own file mount as it is released, and syncthing puts a
        // pull that meets a file not yet rescanned off for a minute.
        const needs = () => Promise.all(HOLDERS.map(async (node) => {
          const status = await getFolderStatus(client(node), a.folderId);
          return { needDeletes: status.needDeletes, needFiles: status.needFiles };
        }));
        await waitFor(async () => (await needs()).every((need) => need.needDeletes === 0 && need.needFiles === 0), {
          timeout: SYNC_MS, interval: 2000, label: `${a.name}: neither holder needs anything of the other`,
        });
      }
    });
  });
});
