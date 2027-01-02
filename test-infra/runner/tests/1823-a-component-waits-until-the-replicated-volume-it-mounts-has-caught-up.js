/*
 * A component that mounts another component's replicated volume starts on a node
 * only once that volume has caught up there, and nothing is made on the volume
 * for it before then.
 *
 * Two nodes hold two apps. In each, `data` replicates, with a file mount of its
 * own, and `web` mounts its folder, a directory and a file of it. A running
 * container keeps the file it was started on, so what one reads of its file mount
 * tells whether the file was there when it started.
 *   - `r:`: the second holder is given the app while the first has its data, and
 *     its data is then replaced by a forced redeploy. Each time its syncthing
 *     monitor is held first, so the volume is there and has not caught up.
 *     A forced redeploy that comes while the monitor is already acting on the app
 *     waits for it: nothing the monitor then does lands on the new volume.
 *   - `g:`: the standby's data is replaced, and the primary's node goes down once
 *     the standby has the index and before its local changes are judged. The
 *     standby takes over, and the first node comes back: the files both containers' file
 *     mounts are must be the ones the first primary had, on both.
 *     Then the new primary's data is replaced in turn, and once more with the
 *     election held as it is about to decide the app: the redeploy waits for it.
 *     Last, a monitor pass begins while a redeploy holds the app, waiting for the
 *     election, and comes to the app once the redeploy has ended: it leaves the
 *     app to the next pass.
 *     Then the primary's node goes down and the first node is promoted, held once
 *     its folder sends and before the component is to run, and its data is replaced:
 *     the redeploy waits for the promotion.
 *     Last, the other node is promoted with the election held as it is about to decide:
 *     the redeploy takes the app first, and the election, let go, begins no promotion
 *     on an app an operation holds.
 *
 * Real syncthing, because every claim is about what crossed between two nodes.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { crashFluxos, releaseFluxos } from '../framework/container.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { sharedVolumeCompose, sharedVolumeOn, FILE } from '../framework/shared-volume.js';
import { MONITOR_BEFORE_FOLDERS } from '../framework/stray-entries.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import {
  isDaemonUp, getFolders, scanFolder, startDaemon, stopDaemon,
} from '../framework/syncthing-real.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';

const FIRST = 1;
const SECOND = 2;
const HOLDERS = [FIRST, SECOND];
const OWN_FILE = 'own.ini';
const SYNC_MS = 300000;
const BEFORE_CHANGES_ARE_JUDGED = 'syncthing:beforeLocalChangeCheck';
const MONITOR_ON_THE_FOLDER = 'syncthing:beforeFolderStep';
const ELECTION_BEFORE_DECISION = 'masterSlave:beforeDecision';
const PROMOTION_BEFORE_RUN = 'masterSlave:beforeRun';
// Every place a file mount's file is, and the directory and folder web mounts.
const PLACES = [`file-mounts/${FILE}`, FILE, `file-mounts/${OWN_FILE}`, OWN_FILE, 'conf/kept', 'appdata/kept'];

describe('a component waits until the replicated volume it mounts has caught up', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const client = (i) => env.clients[i];
  const describeApp = (name, mode) => {
    const on = Object.fromEntries(HOLDERS.map((i) => [i, sharedVolumeOn(() => client(i), name)]));
    const folderId = `fluxdata_${name}`;
    const type = async (i) => (await getFolders(client(i)).catch(() => [])).find((folder) => folder.id === folderId)?.type;
    const typed = (i, wanted, label) => waitFor(async () => (await type(i)) === wanted, { timeout: 600000, interval: 3000, label: `${name}: ${label}` });
    const heldBy = async (i) => Object.fromEntries(await Promise.all(PLACES.map(async (place) => [place, await on[i].read(place)])));
    const all = (content) => Object.fromEntries(PLACES.map((place) => [place, content]));
    const holds = (i, content, label) => waitFor(async () => {
      await scanFolder(client(i), folderId).catch(() => {});
      return Object.values(await heldBy(i)).every((value) => value === content);
    }, { timeout: SYNC_MS, interval: 3000, label: `${name}: ${label}` });
    const webReads = (i) => on[i].inApp('web', `cat /etc/${FILE}`);
    // The file mounts' files there, whatever they hold.
    const fileMountsMade = (i) => on[i].sh(`cd ${on[i].volume} && ls -d ${FILE} ${OWN_FILE} file-mounts/* 2>/dev/null | tr "\\n" " "`);
    const build = () => {
      const compose = sharedVolumeCompose(name, { mode });
      compose[0].containerData += `|f:${OWN_FILE}:/etc/${OWN_FILE}`;
      return buildSeedableApp({ env, name, instances: 2, compose });
    };
    async function fill(content) {
      await on[FIRST].put(content);
      await on[FIRST].inApp('data', `sh -c "echo ${content} > /etc/${OWN_FILE}"`);
      await holds(FIRST, content, 'the first holder has what its containers wrote');
    }
    async function redeployData(i) {
      const { zelidauth } = await authenticate(client(i).url, appOwnerKey());
      const body = await client(i).redeployComponent(name, 'data', zelidauth, { force: true });
      expect(body, body.slice(-500)).to.match(/successfully installed/);
    }
    return {
      name, on, folderId, type, typed, heldBy, all, holds, webReads, fileMountsMade, build, fill, redeployData,
    };
  };
  const both = describeApp(`e2ewaitr${stamp}`, 'r:');
  const elected = describeApp(`e2ewaitg${stamp}`, 'g:');

  const waitingPasses = (app) => client(SECOND).getDecisionCount('reconciler:held', `web_${app.name}`, 'awaitsSharedVolume');
  // Holds the second node's syncthing monitor, so that a volume made meanwhile does not catch up.
  async function monitorHeld() {
    const from = client(SECOND).getLastEventId();
    await client(SECOND).holdCheckpoint(MONITOR_BEFORE_FOLDERS);
    await client(SECOND).waitForEvent('checkpoint:held', (d) => d.name === MONITOR_BEFORE_FOLDERS, SYNC_MS, { afterId: from });
  }
  // With the volume there and its folder not caught up: web is either left waiting or started.
  async function expectWebWaits(app, passes) {
    await app.on[SECOND].run(['side'], 'side runs on the second holder', SYNC_MS);
    await waitFor(async () => (await waitingPasses(app)) > passes || app.on[SECOND].isRunning('web'), {
      timeout: 120000, interval: 1000, label: 'the second holder decides about web',
    });
    expect(await app.on[SECOND].isRunning('web'), 'web runs on a volume that has not caught up').to.equal(false);
    expect(await app.fileMountsMade(SECOND), 'the files made on a volume that has not caught up').to.equal('');
  }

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
    await Promise.all(HOLDERS.map((i) => waitFor(() => isDaemonUp(client(i)), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));
    await resetFdm();
    await Promise.all([both, elected].map((app) => pushBusybox(app.name, 'v1')));
    await electMaster(elected.name, client(FIRST).ip);
  });

  afterEach(async function () {
    this.timeout(60000);
    await client(SECOND).releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('on a node newly given the app: web starts once the data is there, on the file the first holder has', async function () {
    this.timeout(3 * SYNC_MS + 600000);
    const spec = await both.build();

    await installOnNodes(env, spec, [FIRST]);
    await both.on[FIRST].run(['data', 'web', 'side'], 'a first holder, with nobody to wait for, runs every component', 600000);
    await both.fill('first');

    await monitorHeld();
    const passes = await waitingPasses(both);
    await installOnNodes(env, spec, [SECOND]);
    await expectWebWaits(both, passes);

    await client(SECOND).releaseCheckpoint(MONITOR_BEFORE_FOLDERS);
    await both.on[SECOND].run(['data', 'web', 'side'], 'every component runs on the second holder', 600000);
    expect(await both.webReads(SECOND), 'what web reads of the file it was started on').to.equal('first');
    await both.holds(SECOND, 'first', 'the second holder has the data');
    expect(await both.heldBy(FIRST), 'what the first holder has').to.deep.equal(both.all('first'));
  });

  it('after a forced redeploy: web starts once the data is back, on the file the first holder has', async function () {
    this.timeout(3 * SYNC_MS + 600000);
    await monitorHeld();
    const passes = await waitingPasses(both);
    await both.redeployData(SECOND);
    await expectWebWaits(both, passes);

    await client(SECOND).releaseCheckpoint(MONITOR_BEFORE_FOLDERS);
    await both.on[SECOND].run(['data', 'web', 'side'], 'every component runs on the second holder', 600000);
    expect(await both.webReads(SECOND), 'what web reads of the file it was started on').to.equal('first');
    expect(await both.heldBy(FIRST), 'what the first holder has').to.deep.equal(both.all('first'));
  });

  // Holds a pass of the second node at `checkpoint`, already acting on the app, and
  // sends a forced redeploy of `data`: the redeploy must wait for the pass, with the
  // old container still there, and run once the pass has ended.
  async function redeployWaitsForThePass(app, checkpoint, key) {
    const node = client(SECOND);
    const data = await app.on[SECOND].id('data');
    const from = node.getLastEventId();
    await node.holdCheckpoint(checkpoint, key);
    await node.waitForEvent('checkpoint:held', (d) => d.name === checkpoint, SYNC_MS, { afterId: from });
    const redeploy = { ended: false };
    redeploy.running = app.redeployData(SECOND).finally(() => { redeploy.ended = true; });
    redeploy.running.catch(() => {});
    const sinceSent = (event, more = () => true) => node.getEventBuffer().some((e) => e.id > from && e.event === event
      && e.data?.appName === app.name && e.data.operation === 'redeploy' && more(e.data));
    const waited = () => sinceSent('app:operationWaiting', (d) => d.for === 'pass');
    const started = () => sinceSent('app:operationStarted');
    await waitFor(() => waited() || started() || redeploy.ended, {
      timeout: SYNC_MS, interval: 500, label: `${app.name}: the redeploy waits for the pass, or has begun`,
    });
    expect({ waited: waited(), started: started() }, 'the redeploy, with a pass acting on its app').to.deep.equal({ waited: true, started: false });
    expect(await app.on[SECOND].id('data'), 'the container the waiting redeploy replaces').to.equal(data);
    await node.releaseCheckpoint(checkpoint, key);
    await redeploy.running;
    expect(started(), 'canary: the redeploy began once the pass had ended').to.equal(true);
    expect(await app.on[SECOND].id('data'), 'canary: data was made again').to.not.equal(data);
  }

  it('a forced redeploy waits for the monitor already acting on the app, and web starts on the file the first holder has', async function () {
    this.timeout(3 * SYNC_MS + 600000);
    await redeployWaitsForThePass(both, MONITOR_ON_THE_FOLDER, both.folderId);
    await both.on[SECOND].run(['data', 'web', 'side'], 'every component runs on the second holder', 600000);
    expect(await both.webReads(SECOND), 'what web reads of the file it was started on').to.equal('first');
    expect(await both.heldBy(FIRST), 'what the first holder has').to.deep.equal(both.all('first'));
  });

  it('a standby redeployed as its primary goes down takes over with the files the primary had', async function () {
    this.timeout(5 * SYNC_MS + 900000);
    const spec = await elected.build();
    await installOnNodes(env, spec, [FIRST]);
    await elected.on[FIRST].run(['data', 'web', 'side'], 'the primary runs', 600000);
    await elected.fill('first');
    await installOnNodes(env, spec, [SECOND]);
    await elected.typed(SECOND, 'receiveonly', 'the standby receives');
    await elected.holds(SECOND, 'first', 'the standby has the data');

    // The standby's volume is new; whatever it holds that the primary did not send is
    // judged while no holder runs the app.
    await client(SECOND).holdCheckpoint(BEFORE_CHANGES_ARE_JUDGED, elected.folderId);
    await elected.redeployData(SECOND);
    await waitFor(async () => (await elected.on[SECOND].read('appdata/kept')) === 'first', {
      timeout: SYNC_MS, interval: 2000, label: 'the primary\'s data is back on the standby',
    });
    await crashFluxos(client(FIRST).container, { hold: true });
    await stopDaemon(client(FIRST));
    await Promise.all(['data', 'web'].map((name) => elected.on[FIRST].sh(`docker kill ${elected.on[FIRST].container(name)}`)));
    await client(SECOND).releaseCheckpoint(BEFORE_CHANGES_ARE_JUDGED, elected.folderId);
    await electMaster(elected.name, client(SECOND).ip);
    await elected.on[SECOND].run(['data', 'web'], 'the standby takes over', 900000);
    await elected.typed(SECOND, 'sendreceive', 'the new primary sends');
    const [own, shared] = await Promise.all([elected.on[SECOND].inApp('data', `cat /etc/${OWN_FILE}`), elected.webReads(SECOND)]);

    await startDaemon(client(FIRST));
    await releaseFluxos(client(FIRST).container);
    await elected.typed(FIRST, 'receiveonly', 'the node that came back receives');
    await elected.on[SECOND].inApp('data', 'sh -c "echo back > /appdata/after"');
    await scanFolder(client(SECOND), elected.folderId);
    await waitFor(async () => (await elected.on[FIRST].read('appdata/after')) === 'back', {
      timeout: SYNC_MS, interval: 3000, label: 'the node that came back has what the new primary wrote',
    });
    expect({ own, shared, onTheNewPrimary: await elected.heldBy(SECOND), onTheNodeThatCameBack: await elected.heldBy(FIRST) }).to.deep.equal({
      own: 'first', shared: 'first', onTheNewPrimary: elected.all('first'), onTheNodeThatCameBack: elected.all('first'),
    });
  });

  it('a primary redeployed runs again on the data its standby kept', async function () {
    this.timeout(3 * SYNC_MS + 900000);
    const data = await elected.on[SECOND].id('data');

    await elected.redeployData(SECOND);
    await elected.on[SECOND].run(['data', 'web'], 'the primary runs again', 900000);

    expect(await elected.on[SECOND].id('data'), 'canary: data was made again').to.not.equal(data);
    expect({
      own: await elected.on[SECOND].inApp('data', `cat /etc/${OWN_FILE}`), shared: await elected.webReads(SECOND),
    }, 'the files the containers were started on').to.deep.equal({ own: 'first', shared: 'first' });
    expect(await elected.heldBy(SECOND), 'what the primary holds').to.deep.equal(elected.all('first'));
    expect(await elected.heldBy(FIRST), 'what the standby holds').to.deep.equal(elected.all('first'));
  });

  it('a forced redeploy waits for the election already deciding the app, and the primary runs again on the data its standby kept', async function () {
    this.timeout(3 * SYNC_MS + 900000);
    await redeployWaitsForThePass(elected, ELECTION_BEFORE_DECISION, `data_${elected.name}`);
    await elected.on[SECOND].run(['data', 'web'], 'the primary runs again', 900000);

    expect({
      own: await elected.on[SECOND].inApp('data', `cat /etc/${OWN_FILE}`), shared: await elected.webReads(SECOND),
    }, 'the files the containers were started on').to.deep.equal({ own: 'first', shared: 'first' });
    expect(await elected.heldBy(SECOND), 'what the primary holds').to.deep.equal(elected.all('first'));
    expect(await elected.heldBy(FIRST), 'what the standby holds').to.deep.equal(elected.all('first'));
  });

  it('a monitor pass that began while a forced redeploy held the app leaves it once the redeploy has ended, and the primary runs again on the data its standby kept', async function () {
    this.timeout(4 * SYNC_MS + 900000);
    const node = client(SECOND);
    const electionKey = `data_${elected.name}`;
    const leftByThePass = () => node.getDecisionCount('syncthing:folderPass', elected.folderId, 'leftToOperation');
    const since = (from, event, more = () => true) => node.getEventBuffer().some((e) => e.id > from && e.event === event
      && e.data?.appName === elected.name && e.data.operation === 'redeploy' && more(e.data));
    await elected.typed(SECOND, 'sendreceive', 'fixture: the primary sends');

    // The redeploy takes the app and waits for the election's pass on it: nothing is torn down.
    const from = node.getLastEventId();
    await node.holdCheckpoint(ELECTION_BEFORE_DECISION, electionKey);
    await node.waitForEvent('checkpoint:held', (d) => d.name === ELECTION_BEFORE_DECISION, SYNC_MS, { afterId: from });
    const redeploy = { running: elected.redeployData(SECOND) };
    redeploy.running.catch(() => {});
    await waitFor(() => since(from, 'app:operationWaiting', (d) => d.for === 'pass'), {
      timeout: SYNC_MS, interval: 500, label: 'the redeploy holds the app and waits for the election',
    });

    // A monitor pass that ends now may have begun before the redeploy took the app:
    // the one held next began under it, and has read the folder as sending.
    const taken = node.getLastEventId();
    await node.waitForEvent('syncthing:passComplete', () => true, SYNC_MS, { afterId: taken });
    await monitorHeld();
    expect(since(from, 'app:operationStarted'), 'fixture: the redeploy began before the monitor pass was held').to.equal(false);
    expect(await elected.type(SECOND), 'fixture: the folder the held pass read').to.equal('sendreceive');

    await node.releaseCheckpoint(ELECTION_BEFORE_DECISION, electionKey);
    await redeploy.running;
    const left = await leftByThePass();
    const released = node.getLastEventId();
    await node.releaseCheckpoint(MONITOR_BEFORE_FOLDERS);
    await node.waitForEvent('syncthing:passComplete', () => true, SYNC_MS, { afterId: released });
    expect(await leftByThePass(), 'the passes that left the app since the redeploy ended').to.equal(left + 1);

    await elected.on[SECOND].run(['data', 'web'], 'the primary runs again', 900000);
    expect({
      own: await elected.on[SECOND].inApp('data', `cat /etc/${OWN_FILE}`), shared: await elected.webReads(SECOND),
    }, 'the files the containers were started on').to.deep.equal({ own: 'first', shared: 'first' });
    expect(await elected.heldBy(SECOND), 'what the primary holds').to.deep.equal(elected.all('first'));
    expect(await elected.heldBy(FIRST), 'what the standby holds').to.deep.equal(elected.all('first'));
  });

  // A promotion makes the folder send and then records that the component is to run, after
  // the election pass that began it has ended. Held between the two, it is all that is under
  // way on the app. A standby is promoted once the primary's node is down, as in the takeover
  // above.
  it('a forced redeploy waits for a promotion under way on the app, and the new primary runs on the data the other holder kept', async function () {
    this.timeout(5 * SYNC_MS + 900000);
    const node = client(FIRST);
    const key = `data_${elected.name}`;
    const since = (from, event, more = () => true) => node.getEventBuffer().some((e) => e.id > from && e.event === event
      && e.data?.appName === elected.name && e.data.operation === 'redeploy' && more(e.data));
    await elected.typed(FIRST, 'receiveonly', 'fixture: the standby receives');
    await elected.holds(FIRST, 'first', 'fixture: the standby has the data');

    const from = node.getLastEventId();
    await node.holdCheckpoint(PROMOTION_BEFORE_RUN, key);
    try {
      await crashFluxos(client(SECOND).container, { hold: true });
      await stopDaemon(client(SECOND));
      await Promise.all(['data', 'web'].map((name) => elected.on[SECOND].sh(`docker kill ${elected.on[SECOND].container(name)}`)));
      await electMaster(elected.name, node.ip);
      await node.waitForEvent('checkpoint:held', (d) => d.name === PROMOTION_BEFORE_RUN && d.key === key, 900000, { afterId: from });
      const redeploy = { running: elected.redeployData(FIRST) };
      redeploy.running.catch(() => {});
      await waitFor(() => since(from, 'app:operationWaiting', (d) => d.for === 'pass') || since(from, 'app:operationStarted'), {
        timeout: SYNC_MS, interval: 500, label: 'the redeploy holds the app',
      });
      expect(since(from, 'app:operationStarted'), 'the redeploy began beside the promotion').to.equal(false);

      await node.releaseCheckpoint(PROMOTION_BEFORE_RUN, key);
      await redeploy.running;
    } finally {
      await node.releaseCheckpoint(PROMOTION_BEFORE_RUN, key).catch(() => {});
      await startDaemon(client(SECOND)).catch(() => {});
      await releaseFluxos(client(SECOND).container).catch(() => {});
    }

    await elected.on[FIRST].run(['data', 'web'], 'the new primary runs', 900000);
    expect({
      own: await elected.on[FIRST].inApp('data', `cat /etc/${OWN_FILE}`), shared: await elected.webReads(FIRST),
    }, 'the files the containers were started on').to.deep.equal({ own: 'first', shared: 'first' });
    expect(await elected.heldBy(FIRST), 'what the new primary holds').to.deep.equal(elected.all('first'));
    expect(await elected.heldBy(SECOND), 'what the other holder holds').to.deep.equal(elected.all('first'));
  });

  // The election pass that would begin a promotion is under way on the app itself. Held as it
  // is about to decide, it is what the redeploy finds in flight when it takes the app; let go,
  // it decides with the app held, and begins nothing on it. The redeploy then waits for
  // nothing more. A later election pass, once the redeploy has let the app go, promotes the
  // node on the volume it was given.
  it('the election begins no promotion on an app a forced redeploy took while it was deciding, and the new primary runs on the data the other holder kept', async function () {
    this.timeout(6 * SYNC_MS + 900000);
    const node = client(SECOND);
    const key = `data_${elected.name}`;
    const since = (from, event, more = () => true) => node.getEventBuffer().some((e) => e.id > from && e.event === event
      && e.data?.appName === elected.name && e.data.operation === 'redeploy' && more(e.data));
    const promotionsBegun = (from) => node.getEventBuffer().filter((e) => e.id > from && e.event === 'masterSlave:started' && e.data?.identifier === key).length;
    const startsHeld = () => node.getDecisionCount('masterSlave:decision', key, 'startHeldForOperation');
    await elected.typed(SECOND, 'receiveonly', 'fixture: the standby receives');
    await elected.holds(SECOND, 'first', 'fixture: the standby has the data');

    const from = node.getLastEventId();
    await node.holdCheckpoint(ELECTION_BEFORE_DECISION, key);
    let begunUnderTheRedeploy;
    let heldOff;
    try {
      await node.waitForEvent('checkpoint:held', (d) => d.name === ELECTION_BEFORE_DECISION && d.key === key, SYNC_MS, { afterId: from });
      await crashFluxos(client(FIRST).container, { hold: true });
      await stopDaemon(client(FIRST));
      await Promise.all(['data', 'web'].map((name) => elected.on[FIRST].sh(`docker kill ${elected.on[FIRST].container(name)}`)));
      await electMaster(elected.name, node.ip);
      const redeploy = { running: elected.redeployData(SECOND) };
      redeploy.running.catch(() => {});
      await waitFor(() => since(from, 'app:operationWaiting', (d) => d.for === 'pass'), {
        timeout: SYNC_MS, interval: 500, label: 'the redeploy holds the app and waits for the election',
      });
      expect(since(from, 'app:operationStarted'), 'fixture: the redeploy began before the election was let go').to.equal(false);
      expect(promotionsBegun(from), 'fixture: promotions begun before the redeploy took the app').to.equal(0);

      const held = await startsHeld();
      await node.releaseCheckpoint(ELECTION_BEFORE_DECISION, key);
      // the election, let go, reaches its start of the component
      await waitFor(async () => (await startsHeld()) > held || promotionsBegun(from) > 0, {
        timeout: SYNC_MS, interval: 500, label: 'the election asks for the start of the component',
      });
      heldOff = (await startsHeld()) - held;
      await redeploy.running;
      const ended = node.getEventBuffer().find((e) => e.id > from && e.event === 'app:operationEnded'
        && e.data?.appName === elected.name && e.data.operation === 'redeploy');
      begunUnderTheRedeploy = node.getEventBuffer().filter((e) => e.id > from && (!ended || e.id < ended.id)
        && e.event === 'masterSlave:started' && e.data?.identifier === key).length;
    } finally {
      await node.releaseCheckpoint(ELECTION_BEFORE_DECISION, key).catch(() => {});
      await startDaemon(client(FIRST)).catch(() => {});
      await releaseFluxos(client(FIRST).container).catch(() => {});
    }
    expect(begunUnderTheRedeploy, 'promotions begun on the app while the redeploy held it').to.equal(0);
    expect(heldOff, 'canary: starts the election asked for and found the app held').to.be.at.least(1);

    await elected.on[SECOND].run(['data', 'web'], 'the new primary runs', 900000);
    expect({
      own: await elected.on[SECOND].inApp('data', `cat /etc/${OWN_FILE}`), shared: await elected.webReads(SECOND),
    }, 'the files the containers were started on').to.deep.equal({ own: 'first', shared: 'first' });
    expect(await elected.heldBy(SECOND), 'what the new primary holds').to.deep.equal(elected.all('first'));
    expect(await elected.heldBy(FIRST), 'what the other holder holds').to.deep.equal(elected.all('first'));
  });
});
