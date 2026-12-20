/*
 * A node that cannot learn by boot's deadline whether the chain confirms it removes its
 * apps and stays in service. The confirmation is read once the startup steps before it
 * are done, and a step that keeps failing is run again for as long as it fails. Without
 * the deadline the node would serve on with its apps neither started nor removed.
 *
 * The holder runs an app, then FluxOS is killed and held. Its record of the app's payment
 * loses its position in its block, as a record made before positions were recorded has
 * none, and its fluxd refuses the one call that gives the position back. Started again,
 * the node knows its collateral, its address and fluxd, so nothing holds it out of
 * service, and its startup stands at that step. Once fluxd answers, startup goes on.
 *
 * The canary: the step has failed more than once and the payment still has no position
 * when boot decides.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  crashFluxos, listAppContainers, releaseFluxos, stopAppContainer,
} from '../framework/container.js';
import {
  clearJournal, clearRpcFailures, failRpc, getJournal,
} from '../framework/daemon-control.js';
import { dbClient } from '../framework/db-client.js';
import { assertNoEvent, waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODES = 3;
const HOLDER = 1;
// system.bootDeadlineMs in test-infra/config/shared.js.
const BOOT_DEADLINE_MS = 60000;
// Past the deadline by more than a deadline check takes.
const PAST_DEADLINE_MS = BOOT_DEADLINE_MS + 20000;
const BOOT_HOLD = /^boot did not meet/;
const POSITIONS = 'getaddressdeltas';

describe('a node whose confirmation is not known by boot\'s deadline', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2enostatus${Date.now()}`;
  const db = dbClient(HOLDER + 1);
  let holder;
  let payment;
  let anchor;
  let releasedAt;

  const isUp = async () => (await listAppContainers(holder.container))
    .some((c) => c.name === `flux${appName}_${appName}` && c.status?.startsWith('Up'));
  const position = async () => (await db.appHashRecord(payment)).txIndex;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({ hookCtx: this, nodes: NODES, tickerAutostart: false });
    await bootAndPeer(env);
    holder = env.clients[HOLDER];

    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [{
        name: appName,
        description: 'confirmation unknown at boot',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: [80],
        containerData: '/tmp',
        cpu: 0.1,
        ram: 100,
        hdd: 1,
        repoauth: '',
      }],
    });
    await installOnNodes(env, app, [HOLDER]);
    await waitFor(isUp, { timeout: 300000, interval: 3000, label: 'the app runs on the holder' });

    const [message] = await db.permanentMessages({ 'appSpecifications.name': appName });
    payment = message.hash;
    expect(await position(), 'fixture: the payment\'s position is recorded').to.be.a('number');

    await crashFluxos(holder.container, { hold: true });
    const stopped = await stopAppContainer(holder.container, appName, appName);
    if (stopped.exitCode !== 0) throw new Error(`could not stop ${appName}: ${stopped.output}`);
    await db.unsetTxIndex(payment);
    await failRpc(holder.ip, POSITIONS, { times: 1000000 });
    await clearJournal();
    anchor = holder.getLastEventId();
    releasedAt = Date.now();
    await releaseFluxos(holder.container, { readyTimeoutMs: 120000 });
  });

  afterTeardown(async function () {
    if (holder) await clearRpcFailures(holder.ip).catch(() => {});
    await env?.teardown();
  });

  it('removes its apps at the deadline, and settles', async function () {
    this.timeout(300000);
    const settled = await holder.waitForEvent('boot:settled', () => true, 2 * BOOT_DEADLINE_MS, { afterId: anchor });
    expect(await position(), 'fixture: the startup step was done, so the confirmation could be read').to.equal(undefined);
    expect((await getJournal({ method: POSITIONS, sourceIp: holder.ip })).total, 'fixture: the step failed and was run again').to.be.at.least(2);
    expect(settled.data.decision).to.equal('appsUndecided');
    await holder.waitForEvent('app:removed', (d) => d.name === appName, 120000, { afterId: anchor });
  });

  it('is not held out of service, and gives fluxbench its login phrase', async function () {
    this.timeout(PAST_DEADLINE_MS + 60000);
    await assertNoEvent(holder, 'dos:changed', (d) => BOOT_HOLD.test(d?.dosMessage ?? ''),
      Math.max(1000, releasedAt + PAST_DEADLINE_MS - Date.now()), { afterId: anchor });
    const { data: dos } = await holder.getDOSState();
    expect(dos.dosMessage ?? '', 'held out of service by boot').to.not.match(BOOT_HOLD);
    const phrase = await holder.request('GET', '/id/loginphrase');
    expect(phrase.status).to.equal(200);
    expect(phrase.data?.status, JSON.stringify(phrase.data)).to.equal('success');
  });

  it('goes on starting once fluxd answers', async function () {
    this.timeout(420000);
    const early = holder.getEventBuffer().filter((e) => ['confirmed:back', 'confirmed:lost'].includes(e.event) && e.id > anchor);
    expect(early, 'fixture: the confirmation was read before fluxd answered').to.have.length(0);
    const answered = holder.getLastEventId();
    await clearRpcFailures(holder.ip);
    await holder.waitForEvent('confirmed:back', () => true, 60000, { afterId: answered });
    await waitFor(async () => (await holder.getTestState('orchestrator'))?.appDatabase === true, {
      timeout: 300000, interval: 2000, label: 'the node\'s app database is ready',
    });
    expect(await isUp(), 'the app it removed was started').to.equal(false);
  });
});
