// weight: heavy
/*
 * A node whose CPU returns wrong results gives up an app another node runs and keeps
 * one no other node has: it stays installed, announced and down, and the node stays in
 * service for it. Once the CPU passes three times in a row the app runs there again.
 *
 * Both apps run on the node before it is restarted with a stand-in for flux-cpuverifyd
 * that answers wrong (framework/cpu-verify.js): `shared` also runs on another node, and
 * `only` nowhere else. Neither is synced, so a copy counts by the node saying it runs it.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { waitFor } from '../framework/wait.js';
import { dbClient } from '../framework/db-client.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { gComponent } from '../framework/g-components.js';
import { execInContainer, isAppContainerRunning } from '../framework/container.js';
import { PASS_PERIOD_BLOCKS, RESIDENTIAL_PACING } from '../framework/residential-fleet.js';
import {
  answerCpuCheck, CpuAnswer, installCpuCheck, waitForCpuCheck,
} from '../framework/cpu-verify.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const BAD = 1;
const OTHER = 2;
const subnet = getSubnetConfig();

describe('the only copy on a node whose CPU is wrong', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const only = `e2eonly${stamp}`;
  const shared = `e2eshared${stamp}`;
  const marker = `/mnt/appdata/flux-apps/fluxweb_${only}/appdata/marker`;
  let restarted;

  const bad = () => env.clients[BAD];
  const runs = (i, name) => isAppContainerRunning(env.clients[i].container, name);
  const installedHere = async () => (await bad().installedApps()).data.map((app) => app.name);

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      tickerAutostart: false,
      configOverrides: {
        fluxapps: {
          minOutgoing: 1,
          minIncoming: 1,
          daemonInfoIntervalMs: 1000,
          removeFluxAppsPeriod: PASS_PERIOD_BLOCKS,
          handbackTurnMs: RESIDENTIAL_PACING.handbackTurnMs,
        },
      },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    const place = async (name, nodes) => {
      await pushTestApp(name, 'v1', name);
      const app = await buildSeedableApp({
        env, name, instances: nodes.length, compose: [{ ...gComponent(name, 'web'), containerData: '/appdata' }],
      });
      await installOnNodes(env, app, nodes);
      await waitFor(async () => (await Promise.all(nodes.map((i) => runs(i, name)))).every(Boolean), {
        timeout: 180000, interval: 2000, label: `${name} runs on nodes ${nodes}`,
      });
    };
    await place(only, [BAD]);
    await place(shared, [BAD, OTHER]);
    const wrote = await execInContainer(bad().container, `echo kept > ${marker}`);
    expect(wrote.exitCode, `fixture: the marker was written (${wrote.output})`).to.equal(0);

    await installCpuCheck(bad(), CpuAnswer.WRONG);
    restarted = bad().getLastEventId();
    await env.restartNode(BAD);
    await waitForCpuCheck(bad(), (d) => d.bad === true, 180000, { afterId: restarted });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('gives up the app another node runs', async function () {
    this.timeout(500000);
    await bad().waitForEvent('app:removed', (d) => d.name === shared, 400000, { afterId: restarted });
    expect(await runs(OTHER, shared), 'the other copy runs').to.equal(true);
  });

  it('keeps the app no other node has: installed, announced, down, its data whole, the node in service', async function () {
    this.timeout(300000);
    const from = bad().getLastEventId();
    const declined = await bad().waitForEvent('giveUp:considered', (d) => d.appName === only, 200000, { afterId: from });
    expect(declined.data).to.include({ giveUp: false, reason: 'BAD_CPU', code: 'AWAITING_STAYING_COPIES' });
    const asked = Date.now();
    await waitFor(async () => (await dbClient(OTHER + 1).getAppLocations(only))
      .some((l) => l.ip.startsWith(subnet.nodeIp(BAD + 1)) && new Date(l.broadcastedAt).getTime() > asked), {
      timeout: 90000, interval: 2000, label: 'the node announces the app again',
    });

    expect(await installedHere()).to.deep.equal([only]);
    expect(await runs(BAD, only), 'it runs here').to.equal(false);
    expect((await execInContainer(bad().container, `cat ${marker}`)).stdout.trim()).to.equal('kept');
    expect(bad().getEventBuffer().filter((e) => e.id > restarted && e.event === 'dos:changed' && e.data.dosState >= 100)
      .map((e) => e.data), 'out of service while it holds an app').to.deep.equal([]);
  });

  it('runs it again once the CPU has passed three times in a row', async function () {
    this.timeout(300000);
    const from = bad().getLastEventId();
    await answerCpuCheck(bad(), CpuAnswer.PASS);
    await waitForCpuCheck(bad(), (d) => d.bad === false, 120000, { afterId: from });
    await waitFor(() => runs(BAD, only), { timeout: 60000, interval: 2000, label: 'the app runs again' });
    expect((await execInContainer(bad().container, `cat ${marker}`)).stdout.trim()).to.equal('kept');
  });
});
