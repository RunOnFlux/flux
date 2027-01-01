/*
 * An r: or s: component whose restore stopped part way through sends nothing of what
 * the restore left and heals from the peers that hold the data: while held its folder
 * receives, its container does not run, it claims no holdings, and its peers keep
 * their copy; once synced from them with no local change left, it is released. A soft
 * redeploy does not start it, a FluxOS crash part way through its restore does not
 * make it send, and the restore another instance broadcasts leaves its record and its
 * owner's stop as they are. A copy whose demotion syncthing refused heals only once
 * syncthing has scanned it receiving. An s: copy its owner starts sends as the restore
 * left it, with what was written to it since: nothing of it is reverted, and every
 * other holder takes it.
 *
 * Three holders on real syncthing daemons and a fourth node that keeps the ring whole.
 * Every copy sends once its holder is ready; the data is written on one and reaches the
 * others through syncthing. It is damaged as a failed clear leaves it: two files deleted, one kept in
 * a directory the clear could not remove.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import {
  isAppContainerRunning, crashFluxos, releaseFluxos, blockTraffic, unblockTraffic,
} from '../framework/container.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { waitFor, waitHolding } from '../framework/wait.js';
import {
  isDaemonUp, isFolderSynced, getFolderConfig, getFolderStatus, dropConnections,
  stopDaemon, startDaemon, getDeviceId, getConnectedDevices, scanFolder,
} from '../framework/syncthing-real.js';
import {
  ORIGINAL, DELETED_BY_CLEAR, writeAppdata, readAppdata, lockPart, unlockPart, stageLocalArchive,
  restoreRecord, restoreLocal, recordWrites, componentStates,
} from '../framework/restore-fixture.js';
import { authenticate } from '../auth.js';
import { appOwnerKey, fluxTeamKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { loadSharedConfig } from '../framework/coupled-knobs.js';

const API_PORT = 16127;
const SYNCTHING_PORT = API_PORT + 2;
const RESTORED = Object.freeze({ 'restored.txt': 'restored' });
const WRITTEN_SINCE = Object.freeze({ 'since.txt': 'written-since' });
const NO_CLAIM = Object.freeze({ unreadable: true });
const AFTER_FOLDER_READ = 'syncthing:afterFolderRead';
// A node asks its peers whether it is available this often, and sooner after a refusal.
const { availabilityCheckIntervalMs, availabilityRecheckMs } = loadSharedConfig().fluxapps;
const AVAILABILITY_MS = 2 * (availabilityCheckIntervalMs + availabilityRecheckMs);

describe('an r: or s: component a restore left part replaced sends nothing and heals from its peers', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const ts = Date.now();
  const HOLDERS = [1, 2, 3];
  const client = (i) => env.clients[i];
  const ownerAuth = async (i) => (await authenticate(client(i).url, appOwnerKey())).zelidauth;
  const teamAuth = async (i) => (await authenticate(client(i).url, fluxTeamKey())).zelidauth;

  const appOf = (appName, mode) => ({
    appName, mode, identifier: `${appName}_${appName}`, folder: `flux${appName}_${appName}`,
  });
  const R = appOf(`e2erheal${ts}`, 'r');
  const S = appOf(`e2esheal${ts}`, 's');

  const sending = async (i, app) => {
    const config = await getFolderConfig(client(i), app.folder);
    return config?.type === 'sendreceive' && config?.paused !== true;
  };
  const isUp = (i, app) => isAppContainerRunning(client(i).container, app.appName);
  const holds = async (i, app) => JSON.stringify(await readAppdata(client(i), app.appName, app.appName, Object.keys(ORIGINAL))) === JSON.stringify(ORIGINAL);
  const heldPasses = (i, app) => client(i).getDecisionCount('syncthing:restoreUnfinished', app.folder, 'held');
  const healed = (i, app) => client(i).getDecisionCount('syncthing:restoreUnfinished', app.folder, 'healed');
  // Asserted on every poll while node i's record holds the component: its folder
  // does not send, its container does not run, and every other holder keeps the data.
  // The folder and container are read before the record, which is cleared before
  // either may start: a breach read this way happened while the record stood.
  const heldInvariant = async (i, app, peers = HOLDERS.filter((h) => h !== i)) => {
    const sends = await sending(i, app);
    const up = await isUp(i, app);
    if (!(await restoreRecord(i, app.identifier))) return;
    expect(sends, `node ${i}'s held folder sends`).to.equal(false);
    expect(up, `node ${i} runs its held component`).to.equal(false);
    // eslint-disable-next-line no-restricted-syntax
    for (const peer of peers) {
      // eslint-disable-next-line no-await-in-loop
      expect(await holds(peer, app), `node ${peer} lost the data the held copy deleted`).to.equal(true);
    }
  };

  async function damageAndFail(i, app, auth = null) {
    await stageLocalArchive(client(i), app.appName, app.appName, RESTORED);
    await lockPart(client(i), app.appName);
    const mark = client(i).getLastEventId();
    const body = await restoreLocal(client(i), app.appName, [app.appName], auth ?? await ownerAuth(i));
    expect(body, 'fixture: the restore failed at the clear').to.match(/could not clear/i);
    const left = await readAppdata(client(i), app.appName, app.appName, Object.keys(ORIGINAL));
    DELETED_BY_CLEAR.forEach((path) => expect(left[path], `fixture: the clear deleted ${path}`).to.equal(null));
    expect(recordWrites(client(i), app.identifier, mark), 'the restore recorded the component held').to.deep.equal([true]);
    return mark;
  }

  // Holds the invariant until node i's record is cleared by healing, and checks the
  // healed copy. `healedBefore` is the count of healings read before the restore failed.
  async function healsFromPeers(i, app, mark, label, { peers, healedBefore } = {}) {
    const from = healedBefore ?? await healed(i, app);
    await waitHolding(async () => {
      await heldInvariant(i, app, peers);
      return recordWrites(client(i), app.identifier, mark).includes(false);
    }, { timeout: 600000, interval: 2000, label });
    expect(await healed(i, app), 'the record was cleared by healing').to.be.above(from);
    expect(await holds(i, app), 'the healed copy').to.equal(true);
  }

  async function place(app) {
    await pushImage(app.appName, 'v1');
    const spec = await buildSeedableSyncthingApp({ name: app.appName, mode: app.mode, env, instances: HOLDERS.length });
    await installOnNodes(env, spec, HOLDERS);
    await Promise.all(HOLDERS.map((i) => waitFor(() => isUp(i, app), {
      timeout: 300000, interval: 3000, label: `node ${i} runs ${app.appName}`,
    })));
    // every copy sends once its holder is ready, and the data reaches the rest from one
    await Promise.all(HOLDERS.map((i) => waitFor(() => sending(i, app), {
      timeout: 300000, interval: 3000, label: `node ${i}'s ${app.appName} folder sends`,
    })));
    await writeAppdata(client(HOLDERS[0]), app.appName, app.appName, ORIGINAL);
    await Promise.all(HOLDERS.map((i) => waitFor(async () => (await isFolderSynced(client(i), app.folder)) && holds(i, app), {
      timeout: 300000, interval: 3000, label: `node ${i} holds the ${app.appName} data`,
    })));
  }

  before(async function () {
    this.timeout(1200000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 4,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: { fluxapps: { minOutgoing: 1, minIncoming: 1 } },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(env.clients.map((c, i) => waitFor(() => isDaemonUp(c), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));
    await place(R);
    await place(S);
  });

  afterTeardown(async function () {
    if (env) {
      await Promise.all(HOLDERS.flatMap((i) => [R, S].map((app) => unlockPart(client(i), app.appName).catch(() => {}))));
    }
    await env?.teardown();
  });

  it('turns a held r: copy that was sending receive-only, claims nothing of it, and heals it from its peers', async function () {
    this.timeout(900000);
    const writer = HOLDERS[0];
    const healedBefore = await healed(writer, R);
    const mark = await damageAndFail(writer, R);
    const auth = await teamAuth(writer);
    await waitHolding(async () => {
      await heldInvariant(writer, R);
      if (!(await restoreRecord(writer, R.identifier)) || (await heldPasses(writer, R)) < 1) return false;
      // the holdings form of the answer, which a node or the Flux team may read
      const { data } = await client(writer).post('/apps/promotedfolders', {}, { zelidauth: auth });
      const seen = JSON.stringify(data);
      expect(data?.holding, `fixture: the Flux team reads holdings: ${seen}`).to.be.an('object');
      expect(data.folders, `the held folder is offered as writable: ${seen}`).to.not.include(R.folder);
      expect(data.holding[R.folder] ?? NO_CLAIM, `what the held folder claims to its peers: ${seen}`).to.deep.equal(NO_CLAIM);
      expect(data.seeding?.[R.folder], `the held folder seeds: ${seen}`).to.equal(undefined);
      return true;
    }, { timeout: 300000, interval: 2000, label: 'a folder pass over the held copy' });
    // At no moment while the record stands. The record is read after the claim, so a
    // claim that is judged was made while it stood.
    const claims = new Set();
    await waitFor(async () => {
      const { data } = await client(writer).post('/apps/promotedfolders', {}, { zelidauth: auth });
      if (!(await restoreRecord(writer, R.identifier))) return true;
      if (data?.holding && R.folder in data.holding) claims.add(JSON.stringify(data.holding[R.folder]));
      return false;
    }, { timeout: 600000, interval: 25, label: 'the record of the held copy is cleared' });
    expect([...claims].filter((claim) => claim !== JSON.stringify(NO_CLAIM)), 'claims made of the held folder while its record stood').to.deep.equal([]);
    await unlockPart(client(writer), R.appName);
    await healsFromPeers(writer, R, mark, 'the held r: copy heals from its peers', { healedBefore });
    await waitFor(() => isUp(writer, R), { timeout: 300000, interval: 3000, label: 'the healed component runs' });
  });

  it('does not start a held r: component through a soft redeploy', async function () {
    this.timeout(900000);
    const subject = HOLDERS[1];
    const mark = await damageAndFail(subject, R);
    await client(subject).redeployApp(R.appName, await ownerAuth(subject), { force: false });
    await client(subject).waitForEvent('app:softRedeployed', (d) => d.name === R.appName, 300000, { afterId: mark });
    await unlockPart(client(subject), R.appName);
    await healsFromPeers(subject, R, mark, 'the soft-redeployed held copy heals from its peers');
  });

  it('does not make a held r: copy send when FluxOS stops part way through its restore', async function () {
    this.timeout(900000);
    const writer = HOLDERS[2];
    await waitFor(() => sending(writer, R), { timeout: 300000, interval: 3000, label: 'the folder sends before its restore' });
    const p = client(writer);
    await stageLocalArchive(p, R.appName, R.appName, RESTORED);
    await p.holdCheckpoint('restore:beforeClear', R.folder);
    const mark = p.getLastEventId();
    const restore = restoreLocal(p, R.appName, [R.appName], await ownerAuth(writer)).catch(() => null);
    await p.waitForEvent('checkpoint:held', (d) => d.name === 'restore:beforeClear' && d.key === R.folder, 180000, { afterId: mark });
    const folder = await getFolderConfig(p, R.folder);
    expect({ type: folder?.type, paused: folder?.paused }, 'fixture: the folder as the restore left it').to.deep.equal({ type: 'sendreceive', paused: true });
    await crashFluxos(p.container, { hold: true });
    await restore;
    const outlived = await restoreRecord(writer, R.identifier);
    await releaseFluxos(p.container);
    expect(outlived, 'fixture: the record outlives the crash').to.equal(true);
    await waitHolding(async () => {
      await heldInvariant(writer, R);
      return !(await restoreRecord(writer, R.identifier));
    }, { timeout: 600000, interval: 2000, label: 'the record of a restore that deleted nothing is cleared' });
    expect(await holds(writer, R), 'the data').to.equal(true);
  });

  it('heals a held s: copy from its peers, and its peers keep their data meanwhile', async function () {
    this.timeout(900000);
    const subject = HOLDERS[1];
    const mark = await damageAndFail(subject, S);
    await unlockPart(client(subject), S.appName);
    await healsFromPeers(subject, S, mark, 'the held s: copy heals from its peers');
  });

  // A failed restore demotes its folder; when syncthing refuses the demotion the folder
  // is left paused and sending. Syncthing scans no paused folder and counts local
  // changes only in a receiving one, so it reports none of the restore's deletions.
  it('heals an s: copy whose demotion was refused only once syncthing has scanned it receiving', async function () {
    this.timeout(1200000);
    const subject = HOLDERS[2];
    const p = client(subject);
    const peers = HOLDERS.filter((i) => i !== subject);
    await waitFor(() => sending(subject, S), { timeout: 300000, interval: 3000, label: 'the folder sends before its restore' });
    await stageLocalArchive(p, S.appName, S.appName, RESTORED);
    // a node whose syncthing is down refuses logins, so the session comes first
    const auth = await ownerAuth(subject);
    const peerIds = await Promise.all(peers.map((i) => getDeviceId(client(i))));
    await lockPart(p, S.appName);
    await p.holdCheckpoint('restore:beforeClear', S.folder);
    const mark = p.getLastEventId();
    try {
      const restore = restoreLocal(p, S.appName, [S.appName], auth);
      await p.waitForEvent('checkpoint:held', (d) => d.name === 'restore:beforeClear' && d.key === S.folder, 180000, { afterId: mark });
      // syncthing goes down after the restore paused the folder and before it demotes
      // it, and no folder pass runs until the fixture is read
      await stopDaemon(p);
      await p.holdCheckpoint(AFTER_FOLDER_READ);
      await p.releaseCheckpoint('restore:beforeClear', S.folder);
      expect(await restore, 'fixture: the restore failed at the clear').to.match(/could not clear/i);
      expect(recordWrites(p, S.identifier, mark), 'fixture: the restore recorded the component held').to.deep.equal([true]);
      await startDaemon(p);
      const folder = await getFolderConfig(p, S.folder);
      expect({ type: folder?.type, paused: folder?.paused }, 'fixture: the held folder as the refused demotion left it').to.deep.equal({ type: 'sendreceive', paused: true });
      await waitFor(async () => {
        const connected = await getConnectedDevices(p);
        return peerIds.every((id) => connected.includes(id));
      }, { timeout: 180000, interval: 2000, label: 'the held node\'s syncthing reaches its peers' });
      const left = await readAppdata(p, S.appName, S.appName, Object.keys(ORIGINAL));
      DELETED_BY_CLEAR.forEach((path) => expect(left[path], `fixture: the clear deleted ${path}`).to.equal(null));
      const status = await getFolderStatus(p, S.folder);
      const counted = ['receiveOnlyChangedFiles', 'receiveOnlyChangedDirectories', 'receiveOnlyChangedDeletes']
        .reduce((sum, field) => sum + (status?.[field] ?? 0), 0);
      expect(counted, `what syncthing counts of the restore's deletions: ${JSON.stringify(status)}`).to.equal(0);
    } finally {
      await unlockPart(p, S.appName);
      await p.releaseAllCheckpoints().catch(() => {});
      if (!(await isDaemonUp(p))) await startDaemon(p);
    }
    await healsFromPeers(subject, S, mark, 'the held s: copy heals once scanned receiving');
    // syncthing counted none of the deletions while the folder sent, so a heal that
    // decided before a scan of the receiving folder would clear the record on a zero
    const events = p.getEventBuffer().filter((e) => e.id > mark && e.data?.identifier === S.identifier);
    const scanned = events.find((e) => e.event === 'restore:scanned');
    const cleared = events.find((e) => e.event === 'restore:record' && e.data.unfinished === false);
    expect(scanned, 'a scan asked for since the restore was recorded').to.not.equal(undefined);
    expect(scanned.id, 'the scan was recorded before the record was cleared').to.be.below(cleared.id);
  });

  // An owner's start accepts the copy as the restore left it. Its syncthing reaches no
  // peer until the start has been decided on, so nothing heals it first and no peer's
  // help is what lets it send.
  it('sends an s: copy as its restore left it once its owner starts it, reverting nothing', async function () {
    this.timeout(1500000);
    const subject = HOLDERS[1];
    const p = client(subject);
    const others = HOLDERS.filter((i) => i !== subject);
    const kept = { 'locked/kept.txt': ORIGINAL['locked/kept.txt'], ...WRITTEN_SINCE };
    const paths = [...Object.keys(ORIGINAL), ...Object.keys(WRITTEN_SINCE)];
    const asLeft = async (i) => {
      const data = await readAppdata(client(i), S.appName, S.appName, paths);
      return DELETED_BY_CLEAR.every((path) => data[path] === null) && Object.entries(kept).every(([path, content]) => data[path] === content);
    };
    const reverts = (afterId) => p.getEventBuffer().filter((e) => e.id > afterId && e.event === 'syncthing:localChangesReverted' && e.data?.folder === S.folder);
    await Promise.all(HOLDERS.map((i) => waitFor(async () => (await sending(i, S)) && (await isFolderSynced(client(i), S.folder)) && holds(i, S), {
      timeout: 300000, interval: 3000, label: `fixture: node ${i} sends the ${S.appName} folder and holds its data`,
    })));
    await Promise.all(HOLDERS.map((i) => waitFor(async () => (await client(i).getDOSState()).data.dosState === 0, {
      timeout: AVAILABILITY_MS, interval: 2000, label: `node ${i} is in service`,
    })));
    // a node whose syncthing no peer reaches refuses logins, so the session comes first
    const auth = await ownerAuth(subject);
    const otherIps = others.map((i) => client(i).ip);
    await blockTraffic(p.container, otherIps, SYNCTHING_PORT);
    let started;
    try {
      await dropConnections(p, others.map(client));
      await damageAndFail(subject, S, auth);
      await unlockPart(p, S.appName);
      await writeAppdata(p, S.appName, S.appName, WRITTEN_SINCE);
      await scanFolder(p, S.folder);
      const status = await getFolderStatus(p, S.folder);
      expect(status.receiveOnlyChangedDeletes, `fixture: the deletions syncthing counts in the receiving folder: ${JSON.stringify(status)}`).to.be.at.least(DELETED_BY_CLEAR.length);
      expect(status.receiveOnlyChangedFiles, `fixture: the files syncthing counts as changed there: ${JSON.stringify(status)}`).to.be.at.least(1);

      started = p.getLastEventId();
      await p.getAuthed(`/apps/appstart/${S.appName}`, auth);
      await waitFor(() => recordWrites(p, S.identifier, started).includes(false), {
        timeout: 120000, interval: 1000, label: 'the owner\'s start clears the record',
      });
      await waitFor(async () => reverts(started).length > 0 || sending(subject, S), {
        timeout: 300000, interval: 2000, label: 'the monitor has decided the copy its owner started',
      });
      expect(reverts(started).map((e) => e.data), 'reverts of the copy its owner started').to.deep.equal([]);
      expect(await asLeft(subject), 'the copy as the restore left it, with what was written since').to.equal(true);
    } finally {
      await unblockTraffic(p.container, otherIps, SYNCTHING_PORT);
      await unlockPart(p, S.appName).catch(() => {});
    }

    await waitFor(() => isUp(subject, S), { timeout: 300000, interval: 3000, label: 'the started component runs' });
    await Promise.all(others.map((i) => waitFor(() => asLeft(i), {
      timeout: 300000, interval: 3000, label: `node ${i} takes the copy the owner started`,
    })));
    expect(reverts(started).map((e) => e.data), 'reverts of the copy its owner started').to.deep.equal([]);
    expect(await asLeft(subject), 'the started copy once its peers have it').to.equal(true);

    // what the cases after this one start from
    await writeAppdata(client(HOLDERS[0]), S.appName, S.appName, ORIGINAL);
    await Promise.all(HOLDERS.map((i) => waitFor(async () => (await isFolderSynced(client(i), S.folder)) && holds(i, S), {
      timeout: 300000, interval: 3000, label: `node ${i} holds the ${S.appName} data again`,
    })));
  });

  it('leaves another instance\'s record and its owner\'s stop as they are when a restore broadcasts its restart', async function () {
    this.timeout(1200000);
    const [restorer, , held] = HOLDERS;
    const others = HOLDERS.filter((i) => i !== held);
    // a node whose syncthing no peer reaches refuses logins, so the sessions come first
    // A node whose syncthing port did not answer was called unavailable by the peers it
    // asked, and is out of service, refusing logins, until they next call it available.
    await Promise.all(HOLDERS.map((i) => waitFor(async () => (await client(i).getDOSState()).data.dosState === 0, {
      timeout: AVAILABILITY_MS, interval: 2000, label: `node ${i} is in service`,
    })));
    const heldAuth = await ownerAuth(held);
    // its syncthing reaches no peer, so nothing heals it meanwhile
    await blockTraffic(client(held).container, others.map((i) => client(i).ip), SYNCTHING_PORT);
    await dropConnections(client(held), others.map(client));
    await damageAndFail(held, S, heldAuth);
    const stopped = client(held).getLastEventId();
    await client(held).getAuthed(`/apps/appstop/${S.appName}`, heldAuth);
    await client(held).waitForEvent('app:operatorIntent', (d) => d.identifier === S.identifier && d.stopped === true, 120000, { afterId: stopped });

    await unlockPart(client(restorer), S.appName);
    await stageLocalArchive(client(restorer), S.appName, S.appName, RESTORED);
    const mark = client(held).getLastEventId();
    const body = await restoreLocal(client(restorer), S.appName, [S.appName], await ownerAuth(restorer));
    expect(body, 'the other instance\'s restore').to.match(/Finalizing/);
    // the restart reached the held instance, which made none
    const asked = await client(held).waitForEvent('app:restartRequested', (d) => d.identifier === S.identifier, 180000, { afterId: mark });
    expect(asked.data.restarted, 'the held instance restarted a component its owner stopped').to.equal(false);
    const intents = client(held).getEventBuffer().filter((e) => e.id > mark && e.event === 'app:operatorIntent' && e.data?.identifier === S.identifier);
    expect(intents, 'the held instance\'s owner intent changed').to.deep.equal([]);

    expect(await restoreRecord(held, S.identifier), 'the held instance\'s record').to.equal(true);
    expect(recordWrites(client(held), S.identifier, mark), 'record writes on the held instance').to.deep.equal([]);
    const states = await componentStates(client(held), S.appName, heldAuth);
    expect(states.data?.[0]?.reason, 'why the held instance is stopped').to.equal('operatorStopped');
  });
});
