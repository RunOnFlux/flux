// weight: medium
/*
 * One clock moves the chain, the nodes and the runner's signer together.
 *
 * A fleet created with harnessClock runs every node and the daemon stub on one
 * offset (framework/harness-clock.js). Moved forward an hour, each node answers
 * with the hour on its own clock, the block made by the move carries it, and the
 * runner signs an app at the suite's time, which the node installs. A node given a
 * skew of its own runs that far from the rest, and nothing else moves.
 *
 * Docker inside a node stays on the real clock; nothing here reads it.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { pushImage } from '../framework/registry-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { getAppContainerId } from '../framework/container.js';
import { getState } from '../framework/daemon-control.js';
import { advanceHarnessClock, harnessNow, setNodeClockSkew } from '../framework/harness-clock.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODES = 3;
const AN_HOUR_S = 3600;
// a clock read over HTTP is good to the second it was stamped in, plus the request
const READ_SLACK_MS = 5000;

describe('3204: one clock moves the chain, the nodes and the signer together', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2eclock${Date.now()}`;

  // a node's own clock, as the Date header of its answer
  const nodeNow = async (index) => Date.parse((await env.clients[index].request('GET', '/flux/version')).headers.date);
  const expectNear = (actual, expected, what) => {
    expect(Math.abs(actual - expected), `${what}: ${new Date(actual).toISOString()} against ${new Date(expected).toISOString()}`)
      .to.be.at.most(READ_SLACK_MS);
  };

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: NODES, harnessClock: true });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('runs every node on the suite\'s clock, before and after it moves', async function () {
    this.timeout(120000);
    // eslint-disable-next-line no-restricted-syntax
    for (const index of [0, 1, 2]) expectNear(await nodeNow(index), harnessNow(), `node ${index} before the move`);

    await advanceHarnessClock(AN_HOUR_S, { nodes: env.clients });

    expect(harnessNow() - Date.now(), 'the suite\'s clock').to.be.at.least(AN_HOUR_S * 1000);
    // eslint-disable-next-line no-restricted-syntax
    for (const index of [0, 1, 2]) expectNear(await nodeNow(index), harnessNow(), `node ${index} after the move`);
  });

  it('stamps the block the move makes with the suite\'s time', async function () {
    this.timeout(120000);
    const { currentHeight } = await getState();
    let block;
    await waitFor(async () => {
      const answer = await env.clients[1].get(`/daemon/getblock/${currentHeight}/1`);
      block = answer?.status === 'success' ? answer.data : null;
      return block !== null;
    }, { timeout: 60000, interval: 2000, label: `node 1 reads block ${currentHeight}` });
    expect(block.time, `node 1's answer for block ${currentHeight}: ${JSON.stringify(block)}`).to.be.a('number');
    expectNear(block.time * 1000, harnessNow(), `block ${currentHeight}`);
  });

  it('signs an app at the suite\'s time, and the node installs it', async function () {
    this.timeout(300000);
    const app = await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [{
        name: appName,
        description: 'signed on the suite\'s clock',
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
    expect(app.permanentMessage.timestamp, 'the runner signed on the wall clock').to.be.at.least(Date.now() + (AN_HOUR_S * 1000) - READ_SLACK_MS);
    await installOnNodes(env, app, [1]);
    await waitFor(async () => Boolean(await getAppContainerId(env.clients[1].container, appName, appName)), {
      timeout: 240000, interval: 3000, label: `${appName} runs on node 1`,
    });
  });

  it('runs a node given a skew of its own that far from the rest, and moves nothing else', async function () {
    this.timeout(120000);
    await setNodeClockSkew(2, -AN_HOUR_S);

    expectNear(await nodeNow(2), harnessNow() - (AN_HOUR_S * 1000), 'the skewed node');
    expectNear(await nodeNow(0), harnessNow(), 'node 0');
    expectNear(await nodeNow(1), harnessNow(), 'node 1');

    await setNodeClockSkew(2, 0);
    expectNear(await nodeNow(2), harnessNow(), 'the skewed node put back');
  });
});
