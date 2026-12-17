// weight: heavy
/*
 * FluxOS checks a node's CPUs before boot starts any app and whenever none runs, and
 * never while one does. A node without the program is not checked, and one whose check
 * hangs starts its apps all the same.
 *
 * The real flux-cpuverifyd runs at the first boot here. After that a stand-in
 * (framework/cpu-verify.js) writes down which app containers were running each time
 * FluxOS ran it, so the suite asks the check itself what it ran beside, and says when it is under way,
 * so a start can be asked for inside one.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { waitFor } from '../framework/wait.js';
import { PRODUCTION } from '../framework/coupled-knobs.js';
import { gComponent } from '../framework/g-components.js';
import { containerStartedAt, isAppContainerRunning } from '../framework/container.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import {
  answerCpuCheck, CpuAnswer, cpuCheckRunning, cpuCheckRuns, installCpuCheck, installRealCpuCheck, waitForCpuCheck,
} from '../framework/cpu-verify.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const CHECKED = 1;
const WITHOUT = 2;
const GOOD_MS = 4000;
const CHECK_S = 3;
const KILL_AFTER_MS = 8000;

describe('the check of a node\'s CPUs', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2ecpucheck${Date.now()}`;
  const WEB = `web_${appName}`;
  const container = `flux${WEB}`;

  const node = () => env.clients[CHECKED];
  const up = (i = CHECKED) => isAppContainerRunning(env.clients[i].container, appName);
  const startedMs = async () => Date.parse(await containerStartedAt(node().container, container));
  const cpuOf = async (i) => (await env.clients[i].get('/flux/cpu')).data;
  const restart = async () => {
    const from = node().getLastEventId();
    await env.restartNode(CHECKED);
    return from;
  };
  const startAfter = (from) => node().waitForEvent('reconciler:actuated', (d) => d.identifier === WEB && d.action === 'started', 240000, { afterId: from });

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      tickerAutostart: false,
      configOverrides: {
        cpuVerify: { goodIntervalMs: GOOD_MS, killAfterMs: KILL_AFTER_MS },
        fluxapps: {
          minOutgoing: 1,
          minIncoming: 1,
          // Boot removes an app whose place lapsed while the node was down. A hung check
          // holds boot for KILL_AFTER_MS, a small part of the shutdown grace in
          // production and most of what is left of the fleet's.
          sigtermExpiryS: PRODUCTION.sigtermExpiryS,
          locationTtlS: PRODUCTION.locationTtlS,
        },
      },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await pushTestApp(appName, 'v1', appName);
    const app = await buildSeedableApp({
      env, name: appName, instances: 2, compose: [{ ...gComponent(appName, 'web'), containerData: '/appdata' }],
    });
    await installOnNodes(env, app, [CHECKED, WITHOUT]);
    await waitFor(async () => (await up(CHECKED)) && (await up(WITHOUT)), { timeout: 180000, interval: 2000, label: 'the app runs on both nodes' });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('is not made on a node without the program, which runs its apps', async function () {
    this.timeout(60000);
    expect(await up(WITHOUT)).to.equal(true);
    const cpu = await cpuOf(WITHOUT);
    expect(cpu.bad).to.equal(false);
    expect(cpu.state).to.be.oneOf(['unavailable', 'unchecked']);
  });

  it('passes with the real program at boot, before the app starts', async function () {
    this.timeout(400000);
    await installRealCpuCheck(node());
    const from = await restart();
    const checked = await waitForCpuCheck(node(), (d) => d.state !== 'skipped', 180000, { afterId: from });
    expect(checked.data).to.deep.include({ state: 'passed', bad: false, cpus: [] });
    const started = await startAfter(from);
    expect(started.id, 'the app started before the check ended').to.be.greaterThan(checked.id);
  });

  it('is skipped while an app runs, and made while none does', async function () {
    this.timeout(300000);
    await installCpuCheck(node(), CpuAnswer.PASS, { takesS: CHECK_S });
    let from = node().getLastEventId();
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const skipped = await waitForCpuCheck(node(), () => true, 30000, { afterId: from });
      expect(skipped.data.state, 'a check due while the app runs').to.equal('skipped');
      from = skipped.id;
    }
    expect(await cpuCheckRuns(node()), 'the program ran beside the app').to.deep.equal([]);

    const auth = (await authenticate(node().url, appOwnerKey())).zelidauth;
    await node().appControl('appstop', appName, auth);
    await waitFor(async () => !(await up()), { timeout: 60000, interval: 500, label: 'the app is stopped' });
    await waitFor(async () => (await cpuCheckRuns(node())).length >= 2, { timeout: 60000, interval: 1000, label: 'the CPUs are checked while the app is stopped' });
  });

  it('holds a start until it has ended', async function () {
    this.timeout(200000);
    const auth = (await authenticate(node().url, appOwnerKey())).zelidauth;
    const before = (await cpuCheckRuns(node())).length;
    await waitFor(() => cpuCheckRunning(node()), { timeout: 60000, interval: 100, label: 'a check runs' });
    const ended = (await cpuCheckRuns(node())).length;
    await node().appControl('appstart', appName, auth);
    await waitFor(() => up(), { timeout: 60000, interval: 300, label: 'the app runs' });
    await waitFor(async () => (await cpuCheckRuns(node())).length > ended, { timeout: 60000, interval: 300, label: 'the check the start was asked for in has ended' });

    const runs = await cpuCheckRuns(node());
    const started = await startedMs();
    const during = runs[ended];
    expect(ended, 'canary: checks had ended before').to.be.at.least(before);
    expect(started, 'the app started before the check had ended').to.be.at.least(during.endedMs);
    expect(runs.filter((run) => run.apps.length), 'checks that ran beside an app').to.deep.equal([]);
  });

  it('is ended when it hangs, and the node starts its apps', async function () {
    this.timeout(400000);
    await answerCpuCheck(node(), CpuAnswer.HANG);
    const from = await restart();
    const checked = await waitForCpuCheck(node(), (d) => d.state !== 'skipped', 180000, { afterId: from });
    expect(checked.data).to.include({ state: 'inconclusive', bad: false });
    await startAfter(from);
    await waitFor(() => up(), { timeout: 60000, interval: 1000, label: 'the app runs' });
  });
});
