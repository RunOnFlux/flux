// weight: heavy
/*
 * A holder whose volume is found without its data sends nothing of that volume until the
 * data is back from another holder, whatever lands on the volume meanwhile: the other
 * holder keeps every file it had, and never reads the emptied copy as a whole one.
 *
 * Two nodes hold an `s:`, an `r:` and a `g:` app, each with a save both hold. On one of
 * them the marker and the data go while the monitor is held; FluxOS finds the volume so,
 * holds the component's data, drops the node's own index of the folder and stops the app,
 * which saves a file onto the emptied volume as it stops. That is the state the case is
 * about, asserted as its own precondition: the folder receives with no record of what it
 * lost, the top of its volume fixed and without syncthing's marker, and the other
 * holder's syncthing reads the copy as one that needs its files. The other holder of an
 * `s:` or `r:` app then saves a new file (a `g:` app's other holder is a standby, and
 * saves nothing). The next pass makes the marker, and the copy takes the save it lost
 * and the new file as any copy takes what it lacks: it counts no deletion of its own,
 * and the file its app wrote after the loss is still there, its data still held. Let on
 * from there, that file is gone, the hold is released, the other holder's files are all
 * there on both, and it sends again; the `g:` app's folder never sends while its data is
 * held.
 *
 * The monitor is let through one pass at a time until that state is reached, so what
 * FluxOS did first is seen and not raced. Real syncthing, whose account of the copy is
 * the subject.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { isDaemonUp, holdsEveryFile, scanFolder } from '../framework/syncthing-real.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries } from '../framework/stray-entries.js';
import {
  lostVolumes, pushSavesOnStop, LOST, SAVE, SAVED_ON_STOP, SAVED_BY_PEER,
} from '../framework/lost-volume.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDER = 1; // loses its volume's data
const OTHER = 2;
const HOLDERS = [HOLDER, OTHER];
const SYNC_MS = 240000;
const FILE_MOUNT = 'f:settings.conf:/etc/settings.conf';

describe('a volume found without its data', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const client = (node) => env.clients[node];
  const volumes = lostVolumes(() => env, SYNC_MS);
  const app = (mode) => {
    const name = `e2elost${mode}${stamp}`;
    const holders = fileMountHolders(() => env, { appName: name, file: 'settings.conf', syncMs: SYNC_MS });
    return {
      name, mode, ...holders, strays: strayEntries(() => env, holders, SYNC_MS),
    };
  };
  const APPS = ['s', 'r', 'g'].map(app);

  before(async function () {
    this.timeout(1500000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: {
        fluxapps: { minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() } },
      },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(HOLDERS.map((node) => waitFor(() => isDaemonUp(client(node)), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${node}`,
    })));
    await resetFdm();
    await Promise.all(APPS.map((a) => pushSavesOnStop(a.name)));
    // eslint-disable-next-line no-restricted-syntax
    for (const a of APPS) {
      /* eslint-disable no-await-in-loop */
      const built = await buildSeedableSyncthingApp({ name: a.name, mode: a.mode, instances: 2, extraMounts: [FILE_MOUNT] });
      if (a.mode === 'g') await electMaster(a.name, client(HOLDER).ip);
      await installOnNodes(env, built, [HOLDER]);
      await waitForUp(client(HOLDER), a.name, `${a.name} runs on its holder`, { timeout: SYNC_MS, interval: 3000 });
      await installOnNodes(env, built, [OTHER]);
      await a.strays.types(HOLDERS, ['sendreceive', a.mode === 'g' ? 'receiveonly' : 'sendreceive'], `${a.name}: its folders`);
      await a.sh(HOLDER, `echo world-1 > ${a.volume}/${SAVE}`);
      await scanFolder(client(HOLDER), a.folderId);
      await a.arrives(OTHER, SAVE, 'world-1', 'the save');
      await waitFor(() => holdsEveryFile(client(OTHER), a.folderId, 1), { timeout: SYNC_MS, interval: 2000, label: `${a.name}: the other holder's index lists it` });
      /* eslint-enable no-await-in-loop */
    }
  });

  // A case that fails leaves no monitor held for the next.
  afterEach(async function () {
    await Promise.all(HOLDERS.map((node) => client(node).releaseAllCheckpoints().catch(() => {})));
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  APPS.forEach((a) => {
    describe(`${a.mode}:`, function () {
      let mark;
      // read as they happen: the node's event buffer keeps only its newest events
      const seen = { held: false, released: false, stoppedFor: null };
      // Every holder of an s: or r: app runs it and saves; a g: app's other holder is a standby.
      const peerSaves = a.mode !== 'g';
      const keeps = async () => expect(await a.read(OTHER, SAVE), `${a.name}: the save on the other holder`).to.equal('world-1');
      const until = (condition, label, timeout = SYNC_MS) => waitFor(async () => {
        await keeps();
        return condition();
      }, { timeout, interval: 1000, label: `${a.name}: ${label}` });

      it('takes back what it lost and sends none of its loss, with a file from the other holder and one its app saved on the volume', async function () {
        this.timeout(5 * SYNC_MS);
        mark = await volumes.loseDataAndMarker(a, HOLDER);

        // FluxOS finds the volume so: its data held, its own index dropped, its app stopped, which saves as it stops.
        seen.stoppedFor = await volumes.stopped(a, HOLDER, mark);
        await until(async () => (await a.read(HOLDER, SAVED_ON_STOP)) === 'saved-on-stop', 'its app saved onto the emptied volume as it stopped');
        expect(volumes.heldThenIndexDropped(a, HOLDER, mark), 'its data held, then its own index dropped, by the pass that found the volume so').to.equal(true);
        seen.held = volumes.recorded(a, HOLDER, mark, true);
        expect(await volumes.folderType(a, HOLDER), 'the folder of the copy found without its data').to.equal('receiveonly');
        expect(await volumes.hasMarker(a, HOLDER), 'a marker on the fixed top of the emptied volume, before the next pass').to.equal(false);
        await until(async () => {
          const read = await volumes.readBy(a, OTHER, HOLDER);
          return read.remoteState === 'valid' && read.needItems > 0;
        }, 'the other holder reads the emptied copy as one that needs its files');
        // The reading is taken before the look at the volume: a save that is not there after it was not there before it.
        const neverReadWhole = async () => {
          const read = await volumes.readBy(a, OTHER, HOLDER);
          if (!(await volumes.has(a, HOLDER, SAVE))) expect(read, 'the other holder\'s reading of the copy while it lacks the save').to.include({ whole: false });
        };

        // The other holder saves.
        if (peerSaves) {
          await a.sh(OTHER, `echo by-peer > ${a.volume}/${SAVED_BY_PEER}`);
          await scanFolder(client(OTHER), a.folderId);
        }
        // One pass and no more: it makes the marker, and the copy takes what it lacks.
        await volumes.onePass(HOLDER);
        await until(() => volumes.hasMarker(a, HOLDER), 'the marker is back once the next pass has run');
        await until(async () => {
          await neverReadWhole();
          return (await a.read(HOLDER, SAVE)) === 'world-1';
        }, 'the save it lost is back on the holder', 2 * SYNC_MS);
        if (peerSaves) await until(async () => (await a.read(HOLDER, SAVED_BY_PEER)) === 'by-peer', 'the emptied copy pulled the other holder\'s new file');
        expect(await volumes.ownDeletions(a, HOLDER), 'files the copy counts as deletions of its own').to.equal(0);
        expect(await a.read(HOLDER, SAVED_ON_STOP), 'what its app wrote after the loss, before the monitor looks again').to.equal('saved-on-stop');
        expect(volumes.recorded(a, HOLDER, mark, false), 'the hold released before the monitor has looked again').to.equal(false);
        expect(await volumes.folderType(a, HOLDER), 'the folder, with its data back and its app\'s late save on the volume').to.equal('receiveonly');

        // Let on from there.
        await volumes.letOn(HOLDER);
        await until(async () => {
          if (a.mode === 'g' && !volumes.recorded(a, HOLDER, mark, false)) {
            expect(await volumes.folderType(a, HOLDER), 'the g: folder while its data is held').to.equal('receiveonly');
          }
          return !(await volumes.has(a, HOLDER, SAVED_ON_STOP));
        }, 'what its app wrote after the loss is gone from the holder', 2 * SYNC_MS);
        expect(await a.read(HOLDER, SAVE), 'the save it lost, on the holder').to.equal('world-1');
        if (peerSaves) expect(await a.read(HOLDER, SAVED_BY_PEER), 'the other holder\'s new file on the holder').to.equal('by-peer');

        await waitForUp(client(HOLDER), a.name, `${a.name}: its component runs again`, { timeout: SYNC_MS, interval: 3000 });
        await a.strays.types([HOLDER], ['sendreceive'], `${a.name}: sends again`);
        // Whatever a scan can publish, on either side, it has.
        await Promise.all(HOLDERS.map((node) => scanFolder(client(node), a.folderId)));
        await until(async () => (await volumes.state(a, OTHER)) === 'idle' && (await volumes.state(a, HOLDER)) === 'idle', 'both folders are idle after a scan of each');
        await keeps();
        if (peerSaves) expect(await a.read(OTHER, SAVED_BY_PEER), 'the other holder\'s own new file').to.equal('by-peer');
        expect(await volumes.has(a, OTHER, SAVED_ON_STOP), 'what the app wrote after the loss, on the other holder').to.equal(false);
        seen.released = volumes.recorded(a, HOLDER, mark, false);
      });

      it('had its data held from the finding until it had healed, its component stopped for that', async function () {
        this.timeout(60000);
        expect(mark, 'the case before this one did not reach the loss').to.not.equal(undefined);
        expect(seen.held, 'canary: the loss was on record by the end of the pass that found it').to.equal(true);
        expect(seen.released, 'the hold was released').to.equal(true);
        expect(await volumes.heldPasses(a, HOLDER), 'passes that found it held and not yet healed').to.be.greaterThan(0);
        expect(await volumes.outcome(a, HOLDER, 'healed'), 'heals').to.equal(1);
        expect(await volumes.outcome(a, HOLDER, 'nothingListed'), 'releases for a cluster that lists nothing').to.equal(0);
        expect(seen.stoppedFor, 'what the reconciler stopped its component for').to.equal(LOST);
      });
    });
  });
});
