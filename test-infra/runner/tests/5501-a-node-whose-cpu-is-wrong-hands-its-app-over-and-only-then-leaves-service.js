// weight: heavy
/*
 * A node whose CPU returns wrong results starts no app, hands the app it is the
 * primary of to its standby with the last thing it wrote, and goes out of service only
 * once it holds none. Three passes in a row bring it back.
 *
 * No harness CPU computes wrong: the node runs a stand-in for flux-cpuverifyd that
 * answers as the suite tells it (framework/cpu-verify.js). The node is restarted with
 * it, as a machine is found bad at boot: the app's containers are down, its folder is
 * still the sending one, and the standby starts nothing while this node holds the app.
 * Its give-up pass is held from each start of FluxOS until the suite lets it go, so the
 * node holds the app for as long as the standby is watched.
 *
 * The last write is made with the primary's syncthing stopped, so no index anywhere
 * names it: it reaches the standby only if the primary's folder is scanned and sent
 * after the restart, by a node that never runs the app again. Real syncthing, and FDM
 * following the app as the real one does.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  electionDecisionCount, waitFor, waitForElectionDecisions, waitHolding,
} from '../framework/wait.js';
import {
  getFolderConfig, isDaemonUp, isFolderSynced, readPath, stopDaemon,
} from '../framework/syncthing-real.js';
import { gComponent, watchGComponents } from '../framework/g-components.js';
import { execInContainer, restartFluxos } from '../framework/container.js';
import { followPrimary, resetFdm } from '../framework/fdm-control.js';
import { PASS_PERIOD_BLOCKS, RESIDENTIAL_PACING } from '../framework/residential-fleet.js';
import {
  answerCpuCheck, CpuAnswer, installCpuCheck, waitForCpuCheck,
} from '../framework/cpu-verify.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const APP_UID = 1000;
const BAD = 1;
const STANDBY = 2;
const HOLDERS = [BAD, STANDBY];
const GIVEUP_BEFORE_PASS = 'giveUp:beforePass';
// More of the standby's election passes than FDM takes to stop naming a primary that no
// longer holds the app, and the standby to start it after that.
const PASSES_WATCHED = 10;

describe('a node whose CPU is wrong', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2ebadcpu${Date.now()}`;
  const DB = `db_${appName}`;
  let root;
  let restarted;

  const bad = () => env.clients[BAD];
  const { folderOf, oneHolderAtMost, runningOn } = watchGComponents(() => env, {
    appName, components: ['db'], holders: HOLDERS,
  });
  const since = (name, from, pred = () => true) => bad().getEventBuffer()
    .filter((e) => e.id > from && e.event === name && pred(e.data ?? {}));
  const outOfService = (from) => since('dos:changed', from, (d) => d.dosState >= 100);

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: {
        fluxapps: {
          minOutgoing: 1,
          minIncoming: 1,
          removeFluxAppsPeriod: PASS_PERIOD_BLOCKS,
          handbackTurnMs: RESIDENTIAL_PACING.handbackTurnMs,
        },
      },
      nodeConfigOverrides: { [BAD]: { testCheckpointsHeldAtStart: [GIVEUP_BEFORE_PASS] } },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(env.clients.map((c, i) => waitFor(() => isDaemonUp(c), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));
    await followPrimary(appName, { nodes: env.clients.map((c) => new URL(c.url).host), gNames: [folderOf('db')] });
    await pushTestApp(appName, 'v1', 'badcpu', { user: APP_UID });
    const app = await buildSeedableApp({
      env, name: appName, instances: HOLDERS.length, compose: [gComponent(appName, 'db')],
    });
    await installOnNodes(env, app, [BAD]);
    await waitHolding(async () => (await oneHolderAtMost())[BAD].includes('db'), {
      timeout: 300000, interval: 3000, label: 'the primary runs db',
    });
    await installOnNodes(env, app, [STANDBY]);
    await waitFor(() => isFolderSynced(env.clients[STANDBY], folderOf('db')), {
      timeout: 300000, interval: 3000, label: 'the standby has the primary\'s data',
    });
    root = (await getFolderConfig(bad(), folderOf('db'))).path;

    await installCpuCheck(bad(), CpuAnswer.WRONG);
    await stopDaemon(bad());
    const wrote = await execInContainer(bad().container, `echo last > ${root}/appdata/last.sav && chown ${APP_UID} ${root}/appdata/last.sav`);
    expect(wrote.exitCode, `fixture: the primary wrote last.sav (${wrote.output})`).to.equal(0);
    expect(await readPath(env.clients[STANDBY], `${root}/appdata/last.sav`), 'fixture: the standby does not have it').to.equal(null);
    restarted = bad().getLastEventId();
    await env.restartNode(BAD);
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('starts no app, takes no new one, says which CPU, and stays in service while it holds one', async function () {
    this.timeout(300000);
    await waitForCpuCheck(bad(), (d) => d.bad === true, 180000, { afterId: restarted });
    await bad().waitForEvent('placementHold:set', (d) => d.owner === 'cpu', 30000, { afterId: restarted });
    await bad().waitForEvent('boot:settled', () => true, 180000, { afterId: restarted });

    const info = await bad().get('/flux/info');
    expect(info.data.flux.cpu).to.deep.equal({ state: 'failed', bad: true, cpus: [3] });
    expect(outOfService(restarted).map((e) => e.data), 'out of service while it holds the app').to.deep.equal([]);
  });

  it('holds the app until it gives it up: its standby has the last thing it wrote, and does not start', async function () {
    this.timeout(300000);
    await waitForElectionDecisions(bad(), DB, 'startsRefused', 2, { timeout: 120000 });
    await waitFor(async () => (await readPath(env.clients[STANDBY], `${root}/appdata/last.sav`))?.trim() === 'last', {
      timeout: 120000, interval: 2000, label: 'the standby has the last write',
    });
    const from = await electionDecisionCount(env.clients[STANDBY], DB, 'evaluated');
    await waitHolding(async () => {
      expect(await runningOn(STANDBY), 'the standby runs the app while the node with the bad CPU holds it').to.deep.equal([]);
      return await electionDecisionCount(env.clients[STANDBY], DB, 'evaluated') >= from + PASSES_WATCHED;
    }, { timeout: 120000, interval: 1000, label: `${PASSES_WATCHED} election passes of the standby` });
    expect(since('app:removed', restarted, (d) => d.name === appName), 'canary: the node still holds the app').to.deep.equal([]);
  });

  it('hands the app to its standby with the last thing it wrote', async function () {
    this.timeout(600000);
    await bad().releaseCheckpoint(GIVEUP_BEFORE_PASS);
    const removed = await bad().waitForEvent('app:removed', (d) => d.name === appName, 400000, { afterId: restarted });
    const gave = since('giveUp:considered', restarted, (d) => d.appName === appName && d.giveUp);
    expect(gave.map((e) => e.data.reason), 'why it gave the app up').to.include('BAD_CPU');
    expect(outOfService(restarted).filter((e) => e.id < removed.id).map((e) => e.data), 'out of service before it gave the app up').to.deep.equal([]);

    await waitFor(async () => (await runningOn(STANDBY)).includes('db'), {
      timeout: 300000, interval: 3000, label: 'the standby runs db',
    });
    expect((await readPath(env.clients[STANDBY], `${root}/appdata/last.sav`))?.trim(), 'the last write, on the new primary').to.equal('last');
    expect(since('reconciler:actuated', restarted, (d) => d.identifier === DB && d.action === 'started').map((e) => e.data), 'starts on the node with the bad CPU').to.deep.equal([]);
  });

  it('goes out of service once it holds no app', async function () {
    this.timeout(120000);
    const removed = since('app:removed', restarted, (d) => d.name === appName)[0];
    const out = await bad().waitForEvent('dos:changed', (d) => d.dosState >= 100, 60000, { afterId: removed.id });
    expect(out.data.dosMessage).to.include('CPU returned wrong results');
  });

  it('keeps its verdict and its count across a FluxOS restart, and returns at the third pass in a row', async function () {
    this.timeout(400000);
    const from = bad().getLastEventId();
    await answerCpuCheck(bad(), CpuAnswer.PASS);
    await waitForCpuCheck(bad(), (d) => d.state === 'passed' && d.passes === 1, 60000, { afterId: from });

    const before = bad().getLastEventId();
    await restartFluxos(bad().container);
    const first = await waitForCpuCheck(bad(), (d) => d.state === 'passed', 120000, { afterId: before });
    expect(first.data, 'the first check after the restart').to.include({ bad: true, passes: 2 });

    const back = await waitForCpuCheck(bad(), (d) => d.state === 'passed', 60000, { afterId: first.id });
    expect(back.data, 'the third pass').to.include({ bad: false, passes: 0 });
    await waitFor(async () => (await bad().getDOSState()).data.dosMessage?.includes('CPU returned') !== true, {
      timeout: 30000, interval: 1000, label: 'the node is not held out of service for its CPU',
    });
    const recurrence = await bad().getTestState('dosRecurrence');
    expect(recurrence.record.episodeHeights, 'the failure is counted').to.not.deep.equal([]);
  });
});
