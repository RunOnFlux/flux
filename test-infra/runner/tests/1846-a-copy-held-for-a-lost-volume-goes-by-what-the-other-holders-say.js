// weight: heavy
/*
 * A copy held for a lost volume goes by what the other holders say, each of its own
 * syncthing and its own volume, and by nothing its own index says alone: it takes a
 * holder for a source of the data only once that holder's node has looked at its
 * volume and found the data, and it is released only on every other holder's word.
 *
 * Each case has an `s:` app whose app saves a file as it stops, and one holder whose
 * marker and data go while its monitor is held (lost-volume.js).
 *   - The other holder lost its data too and has not looked: its folder is halted on
 *     its old list, which reads whole. The first keeps its late save, and once the
 *     second has looked both end running with a late save, neither removed.
 *   - The other holder's data went in place, its marker left and nothing scanned, so
 *     its syncthing and its FluxOS take its list for true. Asked, it looks at its
 *     volume, does not vouch, and is owed its own mount check: the first keeps its late
 *     save pass after pass, and once the other's monitor goes on it finds its own loss
 *     and the first is released as it stands.
 *   - A third holder holds all but one file, and the holder with everything is out of
 *     reach. The copy takes back what the third has and its own index then reads
 *     whole; the third says it still needs a file, the whole holder says nothing, and
 *     it stays held and stopped until the whole holder is back.
 *
 * Real syncthing, three holders on a fleet of four, which keeps a holder's location for
 * as long as production does: a holder out of reach for the length of a case is still
 * a holder of its app, and its device stays on the folder. Each app's files have their
 * own content: syncthing fills a file from any folder on the node that holds the same
 * blocks.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';
import { dbClient } from '../framework/db-client.js';
import { isAppContainerRunning } from '../framework/container.js';
import { mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  isDaemonUp, holdsEveryFile, scanFolder, dropConnections, getConnectedDevices, getDeviceId, getFolderStatus, stopWatching,
} from '../framework/syncthing-real.js';
import { fixEntries } from '../framework/volume-fixture.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries } from '../framework/stray-entries.js';
import {
  lostVolumes, pushSavesOnStop, LOST, SAVE, SAVED_ON_STOP,
} from '../framework/lost-volume.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDER = 1; // loses its volume's data
const OTHER = 2;
const THIRD = 3;
const SYNC_MS = 240000;
const FILE_MOUNT = 'f:settings.conf:/etc/settings.conf';
const SECOND = 'appdata/second.sav';
const PASSES = 4;

describe('a copy held for a lost volume and the other holders', function () {
  let env;
  let cut = null;
  let letTake = null;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const client = (node) => env.clients[node];
  const volumes = lostVolumes(() => env, SYNC_MS);
  const app = (tag, holders) => {
    const name = `e2esaid${tag}${stamp}`;
    const reads = fileMountHolders(() => env, { appName: name, file: 'settings.conf', syncMs: SYNC_MS });
    return {
      name, holders, save: `world-${tag}`, ...reads, strays: strayEntries(() => env, reads, SYNC_MS),
    };
  };
  const bothLost = app('both', [HOLDER, OTHER]);
  const unnoticed = app('unnoticed', [HOLDER, OTHER]);
  const partHeld = app('part', [HOLDER, OTHER, THIRD]);
  const APPS = [bothLost, unnoticed, partHeld];

  const up = (a, node) => isAppContainerRunning(client(node).container, a.name);
  const stored = (a, node) => dbClient(node + 1).dataHold(a.identifier);
  const since = (node, mark) => client(node).getEventBuffer().filter((e) => e.id > mark);
  const removed = (a, node, mark) => since(node, mark).some((e) => e.event === 'app:removed' && e.data?.name === a.name);
  const looksThatFoundNoData = (a, node) => client(node).getDecisionCount('syncthing:volumeLook', a.folderId, 'false');
  // The copy as it is held, once the monitor has made `PASSES` more passes.
  async function staysHeld(a, node, why) {
    const from = await volumes.heldPasses(a, node);
    await volumes.passes(node, PASSES);
    expect(await volumes.folderType(a, node), `${a.name}: the folder, ${why}`).to.equal('receiveonly');
    expect(await up(a, node), `${a.name}: its component runs, ${why}`).to.equal(false);
    expect(await stored(a, node), `${a.name}: the hold as the node has it stored, ${why}`).to.equal(LOST);
    expect(await volumes.heldPasses(a, node), `${a.name}: passes that found it held, ${why}`).to.be.at.least(from + PASSES);
    expect(await volumes.outcome(a, node, 'healed'), `${a.name}: heals, ${why}`).to.equal(0);
    expect(await volumes.outcome(a, node, 'nothingListed'), `${a.name}: releases as it stands, ${why}`).to.equal(0);
  }
  // Every holder lost the save, so the late saves are the app's data: each holder ends
  // running and sending with one, released once. The first to be released is released
  // as it stands; one released after it has begun to send takes its late save from it.
  async function endWithTheLateSaves(a) {
    const released = {};
    // eslint-disable-next-line no-restricted-syntax
    for (const node of a.holders) {
      /* eslint-disable no-await-in-loop */
      await waitForUp(client(node), a.name, `${a.name}: its component runs again on node ${node}`, { timeout: 2 * SYNC_MS, interval: 3000 });
      await a.strays.types([node], ['sendreceive'], `${a.name}: the folder on node ${node} sends again`);
      released[node] = { asItStands: await volumes.outcome(a, node, 'nothingListed'), healed: await volumes.outcome(a, node, 'healed') };
      expect(released[node].asItStands + released[node].healed, `node ${node}: releases of its hold: ${JSON.stringify(released[node])}`).to.equal(1);
      expect(await stored(a, node), `node ${node}: the hold as the node has it stored`).to.equal(false);
      expect(await volumes.has(a, node, SAVE), `node ${node}: the save every holder lost`).to.equal(false);
      expect(await a.read(node, SAVED_ON_STOP), `node ${node}: a late save`).to.equal('saved-on-stop');
      /* eslint-enable no-await-in-loop */
    }
    expect(a.holders.filter((node) => released[node].asItStands === 1), `holders released as they stand: ${JSON.stringify(released)}`).to.have.length.of.at.least(1);
  }

  before(async function () {
    this.timeout(1700000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 4,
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
    await Promise.all([HOLDER, OTHER, THIRD].map((node) => waitFor(() => isDaemonUp(client(node)), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${node}`,
    })));
    await Promise.all(APPS.map((a) => pushSavesOnStop(a.name)));
    // eslint-disable-next-line no-restricted-syntax
    for (const a of APPS) {
      /* eslint-disable no-await-in-loop */
      const built = await buildSeedableSyncthingApp({ name: a.name, mode: 's', instances: a.holders.length, extraMounts: [FILE_MOUNT] });
      // eslint-disable-next-line no-restricted-syntax
      for (const node of a.holders) {
        await installOnNodes(env, built, [node]);
        await waitForUp(client(node), a.name, `${a.name} runs on node ${node}`, { timeout: SYNC_MS, interval: 3000 });
      }
      await a.strays.types(a.holders, a.holders.map(() => 'sendreceive'), `${a.name}: its folders send`);
      await a.sh(HOLDER, `echo ${a.save} > ${a.volume}/${SAVE}`);
      await scanFolder(client(HOLDER), a.folderId);
      // eslint-disable-next-line no-restricted-syntax
      for (const node of a.holders.filter((holder) => holder !== HOLDER)) {
        await a.arrives(node, SAVE, a.save, 'the save');
        await waitFor(() => holdsEveryFile(client(node), a.folderId, 1), { timeout: SYNC_MS, interval: 2000, label: `${a.name}: node ${node}'s index lists it` });
      }
      /* eslint-enable no-await-in-loop */
    }
  });

  // A case that fails leaves no monitor held, no holders cut off and no directory fixed for the next.
  afterEach(async function () {
    this.timeout(120000);
    await Promise.all([HOLDER, OTHER, THIRD].map((node) => client(node).releaseAllCheckpoints().catch(() => {})));
    if (cut) {
      await env.healPartition(...cut).catch(() => {});
      cut = null;
    }
    if (letTake) {
      await letTake().catch(() => {});
      letTake = null;
    }
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('keeps its late save beside a holder that lost its data too and has not looked, and both end with their late saves once it has', async function () {
    this.timeout(6 * SYNC_MS);
    const a = bothLost;
    const marks = {};
    // eslint-disable-next-line no-restricted-syntax
    for (const node of a.holders) {
      // eslint-disable-next-line no-await-in-loop
      marks[node] = await volumes.loseDataAndMarker(a, node, { looks: false });
    }
    expect((await volumes.readBy(a, HOLDER, OTHER)).whole, 'fixture: the first holder\'s syncthing reads the other, halted on its old list, as whole').to.equal(true);

    // The first holder looks; the second is let on as soon as the first has found its loss.
    await volumes.letOn(HOLDER);
    await waitFor(() => volumes.recorded(a, HOLDER, marks[HOLDER], true), { timeout: SYNC_MS, interval: 200, label: `${a.name}: the first holder has found its loss` });
    await volumes.letOn(OTHER);

    await endWithTheLateSaves(a);
    a.holders.forEach((node) => expect(removed(a, node, marks[node]), `node ${node}: its app was removed`).to.equal(false));
  });

  it('keeps its late save beside a holder whose data went in place unnoticed, which looks when asked and then finds its own loss', async function () {
    this.timeout(8 * SYNC_MS);
    const a = unnoticed;
    // The other holder's FluxOS does not look, and its syncthing scans nothing it is not asked to.
    await volumes.holdMonitor(OTHER);
    await stopWatching(client(OTHER), a.folderId);
    const mark = await volumes.loseDataAndMarker(a, HOLDER);
    await volumes.stopped(a, HOLDER, mark);
    await waitFor(async () => (await a.read(HOLDER, SAVED_ON_STOP)) === 'saved-on-stop', { timeout: SYNC_MS, interval: 1000, label: `${a.name}: fixture: its app saved as it stopped` });

    // The other holder's data goes in place: its marker is there, its app runs, its list is the old one.
    const otherMark = client(OTHER).getLastEventId();
    const looksBefore = await looksThatFoundNoData(a, OTHER);
    await a.sh(OTHER, `find ${a.volume}/appdata -mindepth 1 -delete`);
    expect(await volumes.hasMarker(a, OTHER), 'fixture: the other holder\'s marker').to.equal(true);
    expect(await up(a, OTHER), 'fixture: the other holder\'s component runs').to.equal(true);
    expect(await volumes.folderType(a, OTHER), 'fixture: the other holder\'s folder').to.equal('sendreceive');
    expect((await getFolderStatus(client(OTHER), a.folderId)).localFiles, 'fixture: files the other holder\'s own index still lists').to.be.at.least(1);

    await volumes.letOn(HOLDER);
    await waitFor(async () => (await volumes.readBy(a, HOLDER, OTHER)).whole, { timeout: SYNC_MS, interval: 1000, label: `${a.name}: fixture: the copy's own syncthing reads the emptied holder as whole` });
    await staysHeld(a, HOLDER, 'beside a holder whose volume was emptied unnoticed');
    expect(await a.read(HOLDER, SAVED_ON_STOP), 'its late save, with no holder shown to have the data').to.equal('saved-on-stop');
    expect(await looksThatFoundNoData(a, OTHER), 'canary: looks at its volume the other holder made when asked, that found no data').to.be.above(looksBefore);
    expect(volumes.recorded(a, OTHER, otherMark, true), 'the other holder held its data while its monitor was held').to.equal(false);

    // The other holder's monitor goes on: its mount check is owed, and finds its own loss.
    await volumes.letOn(OTHER);
    await waitFor(() => volumes.heldThenIndexDropped(a, OTHER, otherMark), { timeout: SYNC_MS, interval: 500, label: `${a.name}: the other holder has held its data and dropped its own index` });
    await endWithTheLateSaves(a);
    expect(await volumes.outcome(a, HOLDER, 'nothingListed'), 'the copy that kept its late save is released as it stands').to.equal(1);
  });

  it('stays held, whole by its own index on a part, while the holder with everything is out of reach and a third lacks a file', async function () {
    this.timeout(8 * SYNC_MS);
    const a = partHeld;
    // The third holder takes nothing more: it has the save and stays without the next file.
    letTake = await fixEntries(client(THIRD).container, `${a.volume}/appdata`);
    await a.sh(OTHER, `echo second-${a.name} > ${a.volume}/${SECOND}`);
    await scanFolder(client(OTHER), a.folderId);
    await a.arrives(HOLDER, SECOND, `second-${a.name}`, 'the second file');
    await waitFor(async () => (await getFolderStatus(client(THIRD), a.folderId)).needFiles === 1, {
      timeout: SYNC_MS, interval: 2000, label: `${a.name}: fixture: the third holder lists the second file and lacks it`,
    });
    expect(await volumes.has(a, THIRD, SECOND), 'fixture: the second file on the third holder').to.equal(false);

    // The holder with everything goes out of reach of the other two.
    cut = [[OTHER], [HOLDER, THIRD]];
    await env.partitionGroups(...cut);
    await dropConnections(client(OTHER), [client(HOLDER), client(THIRD)]);

    const mark = await volumes.loseDataAndMarker(a, HOLDER);
    await volumes.stopped(a, HOLDER, mark);
    await volumes.letOn(HOLDER);
    await a.arrives(HOLDER, SAVE, a.save, 'the save, taken back from the third holder');
    await waitFor(async () => {
      const status = await getFolderStatus(client(HOLDER), a.folderId);
      return status.state === 'idle' && status.needFiles === 0 && (await volumes.readBy(a, HOLDER, THIRD)).whole;
    }, { timeout: SYNC_MS, interval: 1000, label: `${a.name}: fixture: by its own index the copy needs nothing and the third holder is whole` });

    await staysHeld(a, HOLDER, 'with the whole holder out of reach');
    expect(await volumes.has(a, HOLDER, SECOND), 'the second file on the copy, with the whole holder out of reach').to.equal(false);
    const { needItems } = await volumes.readBy(a, THIRD, HOLDER);
    expect(needItems, 'canary: items the third holder\'s syncthing reads the copy as needing').to.be.at.least(1);

    // The whole holder is back.
    await env.healPartition(...cut);
    cut = null;
    const whole = await getDeviceId(client(OTHER));
    await waitFor(async () => (await getConnectedDevices(client(HOLDER))).includes(whole), {
      timeout: SYNC_MS, interval: 2000, label: `${a.name}: the copy's syncthing is connected to the whole holder again`,
    });
    await a.arrives(HOLDER, SECOND, `second-${a.name}`, 'the second file, from the whole holder');
    await waitForUp(client(HOLDER), a.name, `${a.name}: its component runs again`, { timeout: 2 * SYNC_MS, interval: 3000 });
    await a.strays.types([HOLDER], ['sendreceive'], `${a.name}: sends again`);
    expect(await volumes.outcome(a, HOLDER, 'healed'), 'heals').to.equal(1);
    expect(await volumes.outcome(a, HOLDER, 'nothingListed'), 'releases as it stands').to.equal(0);
    expect(await a.read(OTHER, SAVE), 'the save on the whole holder').to.equal(a.save);
    expect(await a.read(OTHER, SECOND), 'the second file on the whole holder').to.equal(`second-${a.name}`);
    await letTake();
    letTake = null;
  });
});
