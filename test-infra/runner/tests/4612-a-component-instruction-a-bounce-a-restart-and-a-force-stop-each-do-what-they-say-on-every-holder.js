/*
 * Each kind of app instruction does what it says on every node holding the app: a bounce
 * restarts what runs and leaves a stopped component stopped; a stop naming a component
 * stops that component alone; a restart everywhere runs every component, starting one
 * that was stopped and restarting one that ran; a force stop stops every component and
 * its stop lock records the stop as forced.
 *
 * The app has two components, web and db, and is pinned to A and B. Each test starts
 * from the state the one before it left.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { waitFor } from '../framework/wait.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { containerStartedAt, execInContainer } from '../framework/container.js';
import { dbClient } from '../framework/db-client.js';
import { appOwnerKey } from '../framework/keys.js';
import { sessionGrantsConfig, startSessionLog } from '../framework/session-grants.js';
import { startTicker } from '../framework/daemon-control.js';
import { instruct } from '../framework/app-instructions.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { deliverToFleet } from '../framework/app-delivery.js';
import { REGISTRY_REPO_HOST, getSubnetConfig } from '../framework/subnet-config.js';

// Never index 0 (every backward arc wraps onto it).
const A = 1;
const B = 2;
const HOLDERS = [A, B];
const COMPONENTS = ['web', 'db'];

const subnet = getSubnetConfig();
const dateOf = (signed) => Number(/ date=(\d+)/.exec(signed.line)[1]);

const component = (name) => ({
  name,
  description: `${name} component`,
  repotag: `${REGISTRY_REPO_HOST}/e2e-pause:v1`,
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
});

describe('each kind of instruction on every holder', function () {
  let env;
  const grants = sessionGrantsConfig();
  const appName = `e2ekinds${Date.now()}`;
  dumpLogsOnFailure(() => env);

  const dockerName = (name) => `flux${name}_${appName}`;
  const running = async (index, name) => {
    const r = await execInContainer(env.clients[index].container, `docker inspect -f '{{.State.Running}}' ${dockerName(name)}`);
    return r.exitCode === 0 && r.output.trim() === 'true';
  };
  const startedAt = (index, name) => containerStartedAt(env.clients[index].container, dockerName(name));
  const startTimes = async () => Object.fromEntries(await Promise.all(HOLDERS.flatMap((index) => COMPONENTS
    .map(async (name) => [`${index}:${name}`, await startedAt(index, name)]))));
  const lockOf = (index, name) => dbClient(index + 1).operatorLock(`${name}_${appName}`);

  // Waits for every holder to carry out an instruction, as `matches` recognises its event.
  async function carriedOutEverywhere(marks, matches, label) {
    await Promise.all(HOLDERS.map((index) => env.clients[index].waitForEvent(
      'apps:instructionApplied', (d) => d.app === appName && matches(d), 120000, { afterId: marks[index] },
    ).catch((error) => { throw new Error(`${label} on node ${index}: ${error.message}`); })));
  }

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({ hookCtx: this, nodes: 4, configOverrides: grants });
    await bootAndPeer(env);
    await startSessionLog(env.clients, grants);
    // The chain goes on making blocks, as it does on the network.
    await startTicker();
    const app = await buildSeedableApp({
      name: appName,
      env,
      instances: 2,
      compose: COMPONENTS.map(component),
      nodes: HOLDERS.map((index) => `${subnet.nodeIp(index + 1)}:16127`),
    });
    await deliverToFleet(env, app);
    await waitFor(async () => (await Promise.all(HOLDERS.flatMap((index) => COMPONENTS.map((name) => running(index, name))))).every(Boolean), {
      timeout: 300000, interval: 3000, label: 'every component runs on both holders',
    });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('bounces every running component on every holder', async function () {
    this.timeout(240000);
    const before_ = await startTimes();
    const marks = env.clients.map((c) => c.getLastEventId());
    const { signed, res } = await instruct(env.clients[A], appOwnerKey(), appName, 'bounce');
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    const date = dateOf(signed);
    await carriedOutEverywhere(marks, (d) => d.kind === 'bounce' && d.date === date && d.done === 'carried out', 'the bounce');
    await waitFor(async () => {
      const after = await startTimes();
      return Object.keys(before_).every((key) => after[key] !== before_[key]);
    }, { timeout: 120000, interval: 2000, label: 'every component on both holders started again' });
  });

  it('stops only the component a component instruction names', async function () {
    this.timeout(240000);
    const marks = env.clients.map((c) => c.getLastEventId());
    const { res } = await instruct(env.clients[A], appOwnerKey(), appName, 'stopped', { component: 'web' });
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    await carriedOutEverywhere(marks, (d) => d.identifier === `web_${appName}` && d.change === 'stopped', 'the component stop');
    await waitFor(async () => (await Promise.all(HOLDERS.map((index) => running(index, 'web')))).every((r) => !r), {
      timeout: 120000, interval: 2000, label: 'web stopped on both holders',
    });
    for (const index of HOLDERS) {
      // eslint-disable-next-line no-await-in-loop
      expect(await running(index, 'db'), `db on node ${index}`).to.equal(true);
      // eslint-disable-next-line no-await-in-loop
      expect(await lockOf(index, 'web'), `web's lock on node ${index}`).to.include({ stopped: true, force: false });
    }
  });

  it('bounces what runs and leaves the stopped component stopped', async function () {
    this.timeout(240000);
    const dbBefore = await Promise.all(HOLDERS.map((index) => startedAt(index, 'db')));
    const marks = env.clients.map((c) => c.getLastEventId());
    const { signed, res } = await instruct(env.clients[A], appOwnerKey(), appName, 'bounce');
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    const date = dateOf(signed);
    await carriedOutEverywhere(marks, (d) => d.kind === 'bounce' && d.date === date && d.done === 'carried out', 'the bounce');
    // The canary that the bounce reached each holder: its running component started again.
    await waitFor(async () => (await Promise.all(HOLDERS.map((index) => startedAt(index, 'db'))))
      .every((at, i) => at !== dbBefore[i]), { timeout: 120000, interval: 2000, label: 'db started again on both holders' });
    for (const index of HOLDERS) {
      // eslint-disable-next-line no-await-in-loop
      expect(await running(index, 'web'), `web on node ${index}`).to.equal(false);
    }
  });

  it('runs every component on a restart everywhere, starting the stopped one and restarting the one that ran', async function () {
    this.timeout(240000);
    const dbBefore = await Promise.all(HOLDERS.map((index) => startedAt(index, 'db')));
    const marks = env.clients.map((c) => c.getLastEventId());
    const { res } = await instruct(env.clients[A], appOwnerKey(), appName, 'restart');
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    await carriedOutEverywhere(marks, (d) => d.identifier === `web_${appName}` && d.kind === 'restart', 'the restart of web');
    await waitFor(async () => (await Promise.all(HOLDERS.map((index) => running(index, 'web')))).every(Boolean), {
      timeout: 120000, interval: 2000, label: 'web runs again on both holders',
    });
    await waitFor(async () => (await Promise.all(HOLDERS.map((index) => startedAt(index, 'db'))))
      .every((at, i) => at !== dbBefore[i]), { timeout: 120000, interval: 2000, label: 'db restarted on both holders' });
  });

  it('stops every component on a force stop everywhere, and the lock records it as forced', async function () {
    this.timeout(240000);
    const marks = env.clients.map((c) => c.getLastEventId());
    const { res } = await instruct(env.clients[A], appOwnerKey(), appName, 'stopped', { force: true });
    expect(res.status, JSON.stringify(res.data)).to.equal(200);
    await carriedOutEverywhere(marks, (d) => d.identifier === `db_${appName}` && d.change === 'stopped', 'the force stop of db');
    await waitFor(async () => (await Promise.all(HOLDERS.flatMap((index) => COMPONENTS.map((name) => running(index, name))))).every((r) => !r), {
      timeout: 120000, interval: 2000, label: 'every component stopped on both holders',
    });
    for (const index of HOLDERS) {
      for (const name of COMPONENTS) {
        // eslint-disable-next-line no-await-in-loop
        expect(await lockOf(index, name), `${name}'s lock on node ${index}`).to.include({ stopped: true, force: true });
      }
    }
  });
});
