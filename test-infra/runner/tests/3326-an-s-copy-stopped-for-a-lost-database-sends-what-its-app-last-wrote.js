// weight: heavy
/*
 * An s: copy stopped because its node lost its database sends again once the database
 * answers, with what its app last wrote: nothing of it is reverted, it reaches the other
 * holder, and its component is not stopped a second time.
 *
 * A node whose local database does not answer for the absence grace stops its apps and
 * sets every folder to receive. What an app wrote in its last seconds, and syncthing had
 * not read by then, is from then on counted as the receiving folder's own change. Two
 * nodes hold an s: app on real syncthing, each with a save and a file the app made at
 * its start. On one of them the app deletes that file and writes a last save once the
 * database has stopped answering and before the grace runs out, the daemon's watch of
 * the folder off, so the stop finds both unread: one deletion and one new file in a
 * folder whose volume holds all its data.
 *
 * The fleet shares one mongod, so both holders lose the database at once (mongo-control,
 * 3324); the other holder's folder holds no change of its own.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { waitFor, waitForUp, waitForDown } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  isDaemonUp, getFolderStatus, holdsEveryFile, scanFolder, stopWatching,
} from '../framework/syncthing-real.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries } from '../framework/stray-entries.js';
import { holdCommands, releaseCommands } from '../framework/mongo-control.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDER = 1; // its app writes last
const OTHER = 2;
const HOLDERS = [HOLDER, OTHER];
const SYNC_MS = 240000;
const SAVE = 'appdata/world.sav';
const MADE_AT_START = 'appdata/app.pid';
const LAST_SAVE = 'appdata/last.sav';
const FILE_MOUNT = 'f:settings.conf:/etc/settings.conf';
const CALL_TIMEOUT_MS = 10 * 1000;
const MAINTENANCE_CALL_TIMEOUT_MS = 20 * 1000;
// test-infra/config/shared.js fluxapps.absenceGraceS.
const LOSS_CONFIRM_MS = 30 * 1000;
const LOCATION_TTL_S = 300;
// Where a gate's grace has run out and it has not yet confirmed its loss (fluxEventBus).
const GRACE_RAN_OUT = 'gate:beforeLossConfirmed';
// A call held from the start of a hold fails within its bound and the retry of a read.
const LOST_WITHIN_MS = 3 * CALL_TIMEOUT_MS + 15000;
// The hold mongod applies: longer than the case holds for, which releases it.
const HOLD_MS = 10 * 60 * 1000;

describe('an s: copy stopped for a lost database', function () {
  let env;
  let held = false;
  // The last event on the holder before the database answers again.
  let released;
  dumpLogsOnFailure(() => env);

  const name = `e2esdbloss${Date.now()}`;
  const client = (node) => env.clients[node];
  const holders = fileMountHolders(() => env, { appName: name, file: 'settings.conf', syncMs: SYNC_MS });
  const a = { name, ...holders, strays: strayEntries(() => env, holders, SYNC_MS) };

  async function hold() {
    await holdCommands(HOLD_MS);
    held = true;
  }
  async function release() {
    await releaseCommands();
    held = false;
  }

  before(async function () {
    this.timeout(1200000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: {
        database: {
          callTimeoutMs: CALL_TIMEOUT_MS,
          maintenanceCallTimeoutMs: MAINTENANCE_CALL_TIMEOUT_MS,
        },
        // A record outlives the loss, as it does in production (125 minutes against
        // the 7-minute grace): the node announces nothing while its database is lost.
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
    await pushBusybox(name, 'v1');
    const built = await buildSeedableSyncthingApp({
      name, mode: 's', instances: HOLDERS.length, extraMounts: [FILE_MOUNT],
    });
    await installOnNodes(env, built, [HOLDER]);
    await waitForUp(client(HOLDER), name, `${name} runs on its first holder`, { timeout: SYNC_MS, interval: 3000 });
    await installOnNodes(env, built, [OTHER]);
    await waitForUp(client(OTHER), name, `${name} runs on its second holder`, { timeout: SYNC_MS, interval: 3000 });
    await a.strays.types(HOLDERS, ['sendreceive', 'sendreceive'], `${name}: its folders send`);
    await a.inApp(HOLDER, 'sh -c "echo world-1 > /appdata/world.sav; echo 1 > /appdata/app.pid"');
    await scanFolder(client(HOLDER), a.folderId);
    await a.arrives(OTHER, SAVE, 'world-1', 'the save');
    await a.arrives(OTHER, MADE_AT_START, '1', 'the file the app made at its start');
    await waitFor(() => holdsEveryFile(client(OTHER), a.folderId, 2), {
      timeout: SYNC_MS, interval: 2000, label: `${name}: the other holder's index lists both files`,
    });
  });

  afterTeardown(async function () {
    if (held) await releaseCommands().catch(() => {});
    await env?.teardown();
  });

  it('keeps what its app last wrote, and sends again once the database answers', async function () {
    this.timeout(LOST_WITHIN_MS + LOSS_CONFIRM_MS + 2 * SYNC_MS + 300000);
    const subject = client(HOLDER);
    const mark = subject.getLastEventId();

    // The grace's end is held until the app has written, so its writes are its last.
    await subject.holdCheckpoint(GRACE_RAN_OUT, 'localDatabase');
    await hold();
    try {
      const lost = await subject.waitForEvent('localDatabase:lost', () => true, LOST_WITHIN_MS, { afterId: mark });
      await stopWatching(subject, a.folderId);
      await a.inApp(HOLDER, 'rm /appdata/app.pid');
      await a.inApp(HOLDER, 'sh -c "echo last > /appdata/last.sav"');
      expect([await a.read(HOLDER, MADE_AT_START), await a.read(HOLDER, LAST_SAVE)], 'fixture: what the app last did, on its volume').to.deep.equal(['', 'last']);
      await subject.releaseCheckpoint(GRACE_RAN_OUT, 'localDatabase');
      await subject.waitForEvent('localDatabase:lossConfirmed', () => true, LOSS_CONFIRM_MS + 60000, { afterId: lost.id });
      await waitForDown(subject, name, 'the app is stopped', { timeout: 60000 });
      await a.strays.types([HOLDER], ['receiveonly'], `${name}: its folder receives while the database is lost`);
      await scanFolder(subject, a.folderId);
      const status = await getFolderStatus(subject, a.folderId);
      expect(
        { deleted: status.receiveOnlyChangedDeletes, files: status.receiveOnlyChangedFiles },
        `fixture: what syncthing counts as the receiving folder's own changes: ${JSON.stringify(status)}`,
      ).to.deep.equal({ deleted: 1, files: 1 });
      released = subject.getLastEventId();
    } finally {
      await subject.releaseCheckpoint(GRACE_RAN_OUT, 'localDatabase').catch(() => {});
      await release();
    }

    await subject.waitForEvent('localDatabase:back', () => true, 60000, { afterId: mark });
    await a.strays.types([HOLDER], ['sendreceive'], `${name}: its folder sends again`);
    expect(a.strays.reverts(HOLDER, released), 'reverts of the folder since the database answered').to.deep.equal([]);
    expect(await a.read(HOLDER, LAST_SAVE), 'its app\'s last save, on its own volume').to.equal('last');
    expect(await a.read(HOLDER, MADE_AT_START), 'the file its app deleted, on its own volume').to.equal('');
    expect(await a.read(HOLDER, SAVE), 'its save').to.equal('world-1');
  });

  it('gives the other holder what its app last wrote', async function () {
    this.timeout(2 * SYNC_MS + 60000);
    await a.arrives(OTHER, LAST_SAVE, 'last', 'the last save');
    await waitFor(async () => (await a.read(OTHER, MADE_AT_START)) === '', {
      timeout: SYNC_MS, interval: 2000, label: `node ${OTHER} no longer holds the file the app deleted`,
    });
    expect(await a.read(OTHER, SAVE), 'the save on the other holder').to.equal('world-1');
    expect(await a.read(HOLDER, LAST_SAVE), 'the last save on the holder that wrote it').to.equal('last');
  });

  it('runs its component again, which the monitor does not stop', async function () {
    this.timeout(SYNC_MS + 60000);
    const subject = client(HOLDER);
    await waitForUp(subject, name, 'the app runs again', { timeout: SYNC_MS, interval: 3000 });
    // canary: the monitor has been over the folder, which only it sets to send
    await a.strays.types([HOLDER], ['sendreceive'], `${name}: its folder sends`);
    const stops = subject.getEventBuffer().filter((e) => e.id > released && e.event === 'reconciler:desiredChanged'
      && e.data?.identifier === a.identifier && e.data.state === 'stopped');
    expect(stops.map((e) => e.data.reason), 'what asked for its component to be stopped since the database answered').to.deep.equal([]);
  });
});
