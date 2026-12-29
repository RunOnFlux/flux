// weight: heavy
/*
 * A volume that lost its data while its node was down starts no app and sends nothing: it is found
 * so before anything can write to it, and filled again from the other holder.
 *
 * At a node's start syncthing comes up paused, and says nothing of a paused folder. An s: component
 * runs on policy, so it would start on the empty volume before the monitor's first pass, and here
 * its app writes a file as it starts: from then on the volume looks used.
 *
 * Two nodes hold an s:, an r: and a g: app with a save each and an s: app without data, on real
 * syncthing. On one of them FluxOS and syncthing go down and the containers stop; the volumes are
 * emptied, syncthing's marker left on them or not; the other holder saves; and syncthing comes back
 * paused, then FluxOS. In a second case the volumes stay mounted all along, as an old @reboot job
 * would have them. In the third only syncthing goes and comes back paused, under a running FluxOS:
 * an app that runs has had its volume all along, and is left running.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { dbClient } from '../framework/db-client.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import { isAppContainerRunning, crashFluxos, releaseFluxos } from '../framework/container.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  isDaemonUp, getFolderConfig, holdsEveryFile, scanFolder, stopDaemon, startDaemon,
} from '../framework/syncthing-real.js';
import { emptyUnmountedVolume } from '../framework/volume-fixture.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries } from '../framework/stray-entries.js';
import { lostVolumes } from '../framework/lost-volume.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDER = 1; // goes down
const OTHER = 2;
const HOLDERS = [HOLDER, OTHER];
const SYNC_MS = 240000;
const FILE_MOUNT = 'f:settings.conf:/etc/settings.conf';
// Locations outlive the time the node is down.
const LOCATION_TTL_S = 30 * 60;
const STARTED = 'appdata/started.sav';
// Apps that end when they are asked to, as one stopped with its node does: one killed would count as
// a crash, and be started later each time. The first writes into its data as it starts.
const UNTIL_STOPPED = 'trap "exit 0" TERM; while true; do /bin/busybox sleep 1; done';
const RUNS = ['/bin/busybox', 'sh', '-c', UNTIL_STOPPED];
const WRITES_AT_START = ['/bin/busybox', 'sh', '-c', `echo started > /appdata/started.sav; ${UNTIL_STOPPED}`];

describe('a volume emptied while its node was down', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const client = (node) => env.clients[node];
  const volumes = lostVolumes(() => env, SYNC_MS);
  const app = (tag, mode, files) => {
    const name = `e2enode${tag}${stamp}`;
    const holders = fileMountHolders(() => env, { appName: name, file: 'settings.conf', syncMs: SYNC_MS });
    return {
      mode, name, files, ...holders, strays: strayEntries(() => env, holders, SYNC_MS),
    };
  };
  const [shared, running, elected] = ['s', 'r', 'g'].map((mode) => app(mode, mode, { 'appdata/world.sav': 'world-1' }));
  const bare = app('bare', 's', {});
  const WITH_DATA = [shared, running, elected];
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

  // FluxOS and syncthing are down and no container runs; `empty` takes the data; the other holder saves; and the node comes back.
  async function nodeGoesAndComesBack(save, empty) {
    const { container } = client(HOLDER);
    const mark = client(HOLDER).getLastEventId();
    await crashFluxos(container, { hold: true });
    await stopDaemon(client(HOLDER));
    await Promise.all(APPS.map((a) => a.sh(HOLDER, `docker stop -t 10 ${a.container}`)));
    expect(await Promise.all(APPS.map((a) => a.sh(HOLDER, `docker inspect -f "{{.State.Running}} {{.State.ExitCode}}" ${a.container}`))), 'fixture: each app ended by itself').to.deep.equal(APPS.map(() => 'false 0'));
    // eslint-disable-next-line no-restricted-syntax
    for (const a of WITH_DATA) {
      // eslint-disable-next-line no-await-in-loop
      await empty(a);
    }
    await Promise.all(WITH_DATA.filter(otherRuns).map(async (a) => {
      await a.inApp(OTHER, `sh -c "echo ${save} > /appdata/${save}.sav"`);
      await scanFolder(client(OTHER), a.folderId);
      a.files = { ...a.files, [`appdata/${save}.sav`]: save };
    }));
    await startDaemon(client(HOLDER), { paused: true });
    expect(await Promise.all(APPS.map(async (a) => (await getFolderConfig(client(HOLDER), a.folderId)).paused)), 'fixture: the folders are paused as syncthing comes back').to.deep.equal(APPS.map(() => true));
    await releaseFluxos(container);
    return mark;
  }

  async function startsNothingAndIsFilledAgain(mark) {
    await until(() => WITH_DATA.every((a) => volumes.recorded(a, HOLDER, mark, true)), 'every emptied volume is found so');
    await until(async () => (await Promise.all(WITH_DATA.map(async (a) => {
      const now = await holds(a, HOLDER);
      return Object.entries(a.files).every(([file, content]) => now[file] === content);
    }))).every(Boolean), 'every file is back on the holder', 2 * SYNC_MS);
    await until(async () => (await Promise.all(APPS.map(up))).every(Boolean), 'every app runs again');
    // Each app writes as it starts, so one started before its release would have written on the empty volume.
    WITH_DATA.forEach((a) => {
      const [released] = since(mark, 'dataHold:released', (d) => d.identifier === a.identifier);
      const starts = since(mark, 'reconciler:actuated', (d) => d.identifier === a.identifier && d.action === 'started');
      expect(released, `${a.name}: its data is released`).to.not.equal(undefined);
      expect(starts.length, `canary: ${a.name}: starts seen`).to.be.at.least(1);
      expect(starts.filter((e) => e.id < released.id), `${a.name}: starts before its data was back`).to.deep.equal([]);
    });
    await Promise.all(WITH_DATA.map((a) => a.strays.types([HOLDER], ['sendreceive'], `${a.name}: its folder sends again`)));
    await Promise.all(WITH_DATA.flatMap((a) => HOLDERS.map((node) => scanFolder(client(node), a.folderId))));
    await until(async () => (await Promise.all(WITH_DATA.map((a) => holdsEveryFile(client(OTHER), a.folderId, Object.keys(a.files).length)))).every(Boolean), 'the other holder is in sync with a holder that sends');
    expect(await Promise.all(APPS.map((a) => dbClient(HOLDER + 1).dataHold(a.identifier))), 'holds that still stand').to.deep.equal(APPS.map(() => false));
  }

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
    await Promise.all(APPS.map((a) => pushBusybox(a.name, 'v1', 'busybox', { entrypoint: a === bare ? RUNS : WRITES_AT_START })));
    // eslint-disable-next-line no-restricted-syntax
    for (const a of APPS) {
      /* eslint-disable no-await-in-loop */
      const built = await buildSeedableSyncthingApp({
        name: a.name, mode: a.mode, instances: HOLDERS.length, extraMounts: [FILE_MOUNT],
      });
      if (a.mode === 'g') await electMaster(a.name, client(HOLDER).ip);
      await installOnNodes(env, built, [HOLDER]);
      await waitForUp(client(HOLDER), a.name, `${a.name} runs on its first holder`, { timeout: SYNC_MS, interval: 3000 });
      await installOnNodes(env, built, [OTHER]);
      await a.strays.types(HOLDERS, ['sendreceive', otherRuns(a) ? 'sendreceive' : 'receiveonly'], `${a.name}: its folders`);
      if (otherRuns(a)) await waitForUp(client(OTHER), a.name, `${a.name} runs on its second holder`, { timeout: SYNC_MS, interval: 3000 });
      if (a !== bare) {
        await a.arrives(HOLDER, STARTED, 'started', 'what its app wrote as it started');
        await a.inApp(HOLDER, 'sh -c "echo world-1 > /appdata/world.sav"');
        await scanFolder(client(HOLDER), a.folderId);
        await a.arrives(OTHER, 'appdata/world.sav', 'world-1', 'its save');
        await waitFor(() => holdsEveryFile(client(OTHER), a.folderId, 2), { timeout: SYNC_MS, interval: 2000, label: `${a.name}: the other holder's index lists its files` });
      }
      /* eslint-enable no-await-in-loop */
    }
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  [['with syncthing\'s marker', true], ['without the marker', false]].forEach(([what, marker], index) => {
    it(`${what}, starts nothing until its data is back`, async function () {
      this.timeout(10 * SYNC_MS);
      const mark = await nodeGoesAndComesBack(`down${index}`, (a) => emptyUnmountedVolume(client(HOLDER).container, a.folderId, { marker }));
      await startsNothingAndIsFilledAgain(mark);
      expect(volumes.recorded(elected, HOLDER, mark, true), 'canary: the g: app is among them').to.equal(true);
    });
  });

  it('found mounted by the FluxOS that starts, starts nothing until its data is back', async function () {
    this.timeout(10 * SYNC_MS);
    const mark = await nodeGoesAndComesBack('mounted', async (a) => {
      await a.sh(HOLDER, `find ${a.volume}/appdata -mindepth 1 -delete`);
      expect(await a.sh(HOLDER, `mountpoint -q ${a.volume} && find ${a.volume}/appdata -mindepth 1 | wc -l`), `fixture: ${a.name}: entries left on its mounted volume`).to.equal('0');
    });
    await startsNothingAndIsFilledAgain(mark);
  });

  it('is no such volume under an app that runs: syncthing back paused under a running FluxOS stops none', async function () {
    this.timeout(4 * SYNC_MS);
    const mark = client(HOLDER).getLastEventId();
    const started = await Promise.all(APPS.map((a) => a.startedAt(HOLDER)));
    await stopDaemon(client(HOLDER));
    await startDaemon(client(HOLDER), { paused: true });
    await until(async () => (await Promise.all(APPS.map(async (a) => (await getFolderConfig(client(HOLDER), a.folderId))?.paused))).every((paused) => paused === false), 'every folder is unpaused');
    await volumes.passes(HOLDER, 2);
    expect(await Promise.all(APPS.map((a) => a.startedAt(HOLDER))), 'when each container started, and whether it runs').to.deep.equal(started);
    expect(since(mark, 'dataHold:set', () => true).map((e) => e.data), 'data held').to.deep.equal([]);
    await keep();
  });
});
