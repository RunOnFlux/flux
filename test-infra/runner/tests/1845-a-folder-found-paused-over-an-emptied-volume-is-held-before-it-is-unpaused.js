// weight: heavy
/*
 * A folder found paused has its volume looked at before it is unpaused: one whose
 * volume lost its data while its node was down is held, sends none of the loss, and is
 * filled again from the other holder.
 *
 * At a node's start syncthing comes up paused, and says nothing of a paused folder: its
 * status reads as an index that lists nothing. Two nodes hold an `r:`, a `g:` and an
 * `s:` app with a save each, and an `r:` app without data, on real syncthing. On one of
 * them FluxOS and syncthing go down and the containers stop; the volumes of the apps
 * with data are emptied where they are mounted; the other holder of the `r:` and the
 * `s:` app saves a new file; syncthing comes back paused, then FluxOS.
 *
 * An `r:` or `g:` component waits for the monitor, so its volume is looked at with its
 * container stopped. An `s:` component runs on policy and may be started first; its app
 * here writes nothing as it starts and its volume has lost syncthing's marker too, so
 * whichever comes first its folder is unpaused without the marker, sends nothing, and
 * is judged on its index. What an `s:` app that writes at its start would send is not
 * this suite's: nothing here looks at a volume before the component can start on it.
 *
 * In the second case only syncthing goes and comes back paused, under a running
 * FluxOS: a container that runs has had its volume all along, and is left running.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import { isAppContainerRunning, crashFluxos, releaseFluxos } from '../framework/container.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  isDaemonUp, getFolderConfig, holdsEveryFile, scanFolder, stopDaemon, startDaemon,
} from '../framework/syncthing-real.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries } from '../framework/stray-entries.js';
import { lostVolumes, LOST } from '../framework/lost-volume.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDER = 1; // goes down
const OTHER = 2;
const HOLDERS = [HOLDER, OTHER];
const SYNC_MS = 240000;
// Locations outlive the time the node is down.
const LOCATION_TTL_S = 30 * 60;

describe('a folder found paused', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const client = (node) => env.clients[node];
  const volumes = lostVolumes(() => env, SYNC_MS);
  const app = (tag, mode, files) => {
    const name = `e2epaused${tag}${stamp}`;
    const holders = fileMountHolders(() => env, { appName: name, file: 'unused', syncMs: SYNC_MS });
    return {
      mode, name, files, ...holders, strays: strayEntries(() => env, holders, SYNC_MS),
    };
  };
  const [running, elected, shared] = ['r', 'g', 's'].map((mode) => app(mode, mode, { 'appdata/world.sav': 'world-1' }));
  const bare = app('bare', 'r', {});
  const WITH_DATA = [running, elected, shared];
  const APPS = [...WITH_DATA, bare];
  // A g: app's other holder is a standby, whose app does not run and saves nothing.
  const otherRuns = (a) => a.mode !== 'g';

  const holds = async (a, node) => Object.fromEntries(await Promise.all(Object.keys(a.files).map(async (file) => [file, await a.read(node, file)])));
  const keep = async () => {
    // eslint-disable-next-line no-restricted-syntax
    for (const a of WITH_DATA) {
      // eslint-disable-next-line no-await-in-loop
      expect(await holds(a, OTHER), `${a.name}: what the other holder has`).to.deep.equal(a.files);
    }
  };
  const until = (condition, label, timeout = SYNC_MS) => waitFor(async () => {
    await keep();
    return condition();
  }, { timeout, interval: 1000, label });
  const up = (a) => isAppContainerRunning(client(HOLDER).container, a.name);
  const since = (mark, event, matches) => client(HOLDER).getEventBuffer().filter((e) => e.id > mark && e.event === event && matches(e.data ?? {}));
  const judged = (a, verdict) => client(HOLDER).getDecisionCount('syncthing:pausedFolder', a.folderId, verdict);
  const paused = async (a) => (await getFolderConfig(client(HOLDER), a.folderId))?.paused;

  before(async function () {
    this.timeout(1500000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: {
        fluxapps: {
          minOutgoing: 1, minIncoming: 1, locationTtlS: LOCATION_TTL_S, volumeOperations: { image: executorImageReference() },
        },
      },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(HOLDERS.map((node) => waitFor(() => isDaemonUp(client(node)), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${node}`,
    })));
    await resetFdm();
    await Promise.all(APPS.map((a) => pushBusybox(a.name, 'v1', 'busybox')));
    // eslint-disable-next-line no-restricted-syntax
    for (const a of APPS) {
      /* eslint-disable no-await-in-loop */
      const built = await buildSeedableSyncthingApp({ name: a.name, mode: a.mode, instances: HOLDERS.length });
      if (a.mode === 'g') await electMaster(a.name, client(HOLDER).ip);
      await installOnNodes(env, built, [HOLDER]);
      await waitForUp(client(HOLDER), a.name, `${a.name} runs on its first holder`, { timeout: SYNC_MS, interval: 3000 });
      await installOnNodes(env, built, [OTHER]);
      await a.strays.types(HOLDERS, ['sendreceive', otherRuns(a) ? 'sendreceive' : 'receiveonly'], `${a.name}: its folders`);
      if (otherRuns(a)) await waitForUp(client(OTHER), a.name, `${a.name} runs on its second holder`, { timeout: SYNC_MS, interval: 3000 });
      if (a !== bare) {
        await a.inApp(HOLDER, 'sh -c "echo world-1 > /appdata/world.sav"');
        await scanFolder(client(HOLDER), a.folderId);
        await a.arrives(OTHER, 'appdata/world.sav', 'world-1', 'its save');
        await waitFor(() => holdsEveryFile(client(OTHER), a.folderId, 1), { timeout: SYNC_MS, interval: 2000, label: `${a.name}: the other holder's index lists its save` });
      }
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

  it('over a volume emptied while its node was down is held, sends none of the loss, and is filled again', async function () {
    this.timeout(10 * SYNC_MS);
    const { container } = client(HOLDER);
    const mark = client(HOLDER).getLastEventId();
    await crashFluxos(container, { hold: true });
    await stopDaemon(client(HOLDER));
    await Promise.all(APPS.map((a) => a.sh(HOLDER, `docker stop -t 1 ${a.container}`)));
    // eslint-disable-next-line no-restricted-syntax
    for (const a of WITH_DATA) {
      /* eslint-disable no-await-in-loop */
      await a.sh(HOLDER, `find ${a.volume}/appdata -mindepth 1 -delete`);
      // the s: app's volume has lost syncthing's marker as well
      if (a === shared) await a.sh(HOLDER, `chattr -i ${a.volume}; rm -rf ${a.volume}/.stfolder`);
      expect(await a.sh(HOLDER, `mountpoint -q ${a.volume} && find ${a.volume}/appdata -mindepth 1 | wc -l`), `fixture: ${a.name}: entries left on its mounted volume`).to.equal('0');
      /* eslint-enable no-await-in-loop */
    }
    expect(await volumes.hasMarker(shared, HOLDER), 'fixture: the s: app\'s volume has its marker').to.equal(false);
    await Promise.all(WITH_DATA.filter(otherRuns).map(async (a) => {
      await a.inApp(OTHER, 'sh -c "echo by-peer > /appdata/by-peer.sav"');
      await scanFolder(client(OTHER), a.folderId);
      a.files = { ...a.files, 'appdata/by-peer.sav': 'by-peer' };
    }));
    await startDaemon(client(HOLDER), { paused: true });
    expect(await Promise.all(APPS.map(paused)), 'fixture: the folders are paused as syncthing comes back').to.deep.equal(APPS.map(() => true));
    await releaseFluxos(container);

    await until(() => WITH_DATA.every((a) => volumes.recorded(a, HOLDER, mark, true)), 'every emptied volume is found so');
    await until(async () => (await Promise.all(WITH_DATA.map(async (a) => {
      const now = await holds(a, HOLDER);
      return Object.entries(a.files).every(([file, content]) => now[file] === content);
    }))).every(Boolean), 'every file is back on the holder', 2 * SYNC_MS);
    await until(async () => (await Promise.all(APPS.map(up))).every(Boolean), 'every app runs again');

    // A component that waits for the monitor is not started before its data is back.
    [running, elected].forEach((a) => {
      const [released] = since(mark, 'dataHold:released', (d) => d.identifier === a.identifier);
      const starts = since(mark, 'reconciler:actuated', (d) => d.identifier === a.identifier && d.action === 'started');
      expect(released, `${a.name}: its data is released`).to.not.equal(undefined);
      expect(starts.length, `canary: ${a.name}: starts seen`).to.be.at.least(1);
      expect(starts.filter((e) => e.id < released.id), `${a.name}: starts before its data was back`).to.deep.equal([]);
    });
    // The app without data: held while its index could not be read, and released as an app that has none.
    expect(since(mark, 'dataHold:set', (d) => d.identifier === bare.identifier).map((e) => e.data.reason), `${bare.name}: what its data was held for`).to.deep.equal([LOST]);
    expect(await volumes.outcome(bare, HOLDER, 'nothingListed'), `${bare.name}: releases for an index that lists nothing`).to.equal(1);
    expect(await volumes.outcome(bare, HOLDER, 'healed'), `${bare.name}: heals`).to.equal(0);

    await Promise.all(WITH_DATA.map((a) => a.strays.types([HOLDER], ['sendreceive'], `${a.name}: its folder sends again`)));
    await Promise.all(WITH_DATA.flatMap((a) => HOLDERS.map((node) => scanFolder(client(node), a.folderId))));
    await until(async () => (await Promise.all(WITH_DATA.map((a) => holdsEveryFile(client(OTHER), a.folderId, Object.keys(a.files).length)))).every(Boolean), 'the other holder is in sync with a holder that sends');
    expect(since(mark, 'dataHold:released', () => true).map((e) => e.data.identifier).sort(), 'holds released').to.deep.equal(APPS.map((a) => a.identifier).sort());
  });

  it('under a container that runs is unpaused as it stands: syncthing back paused under a running FluxOS stops no app and holds nothing', async function () {
    this.timeout(4 * SYNC_MS);
    const mark = client(HOLDER).getLastEventId();
    const started = await Promise.all(APPS.map((a) => a.startedAt(HOLDER)));
    const before = await Promise.all(APPS.map((a) => judged(a, 'asWritten')));
    const asReceiverBefore = await Promise.all(APPS.map((a) => judged(a, 'asReceiver')));
    await stopDaemon(client(HOLDER));
    await startDaemon(client(HOLDER), { paused: true });
    await until(async () => (await Promise.all(APPS.map(paused))).every((isPaused) => isPaused === false), 'every folder is unpaused');
    await volumes.passes(HOLDER, 2);

    expect(await Promise.all(APPS.map((a) => a.startedAt(HOLDER))), 'when each container started, and whether it runs').to.deep.equal(started);
    expect(since(mark, 'dataHold:set', () => true).map((e) => e.data), 'data held').to.deep.equal([]);
    const after = await Promise.all(APPS.map((a) => judged(a, 'asWritten')));
    APPS.forEach((a, i) => expect(after[i], `canary: ${a.name}: its paused folder was judged, as written`).to.be.greaterThan(before[i]));
    expect(await Promise.all(APPS.map((a) => judged(a, 'asReceiver'))), 'folders unpaused only as receivers, counted since the node came back').to.deep.equal(asReceiverBefore);
    await keep();
  });
});
