// weight: heavy
/*
 * A node keeps its address while FluxBench gives none, as a FluxBench that is
 * starting or whose lookup failed reports: it stays in service and installs an app,
 * and its fresh reads ask FluxBench again. When FluxBench answers again with an
 * address the node has moved to, the node records its move.
 *
 * FluxBench stays silent for longer than the node's own-address cache (60 s), so a
 * node that drops its address on a silent FluxBench has read the silence and dropped
 * it.
 *
 * The move is a guard rather than a proof of the rule: every fresh read of the
 * node's address, and its cache lapsing, asks FluxBench again, so the move is taken
 * whichever of them comes first.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { pushImage } from '../framework/registry-helper.js';
import { moveNodeAddress } from '../framework/container.js';
import {
  setBenchmarkUnresolved, setNodeAddress, clearNodeAddress, getJournal, clearJournal,
} from '../framework/daemon-control.js';
import { REGISTRY_REPO_HOST, getSubnetConfig } from '../framework/subnet-config.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor, waitHolding } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const subnet = getSubnetConfig();
const SUBJECT = 2;
const SILENT_MS = 90000;

const dosOf = async (client) => (await client.getDOSState()).data ?? {};

describe('a node whose FluxBench gives no address', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const subject = () => env.clients[SUBJECT];
  const nodeIp = subnet.nodeIp(SUBJECT + 1);
  const movedIp = nodeIp.replace(/\.\d+$/, '.240');
  const appName = `e2ebenchsilent${Date.now()}`;
  const benchmarkAsks = async () => (await getJournal({ method: 'getbenchmarks', sourceIp: nodeIp })).total;

  before(async function () {
    this.timeout(420000);
    env = await createTestEnv({ hookCtx: this, nodes: 4 });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
  });

  afterTeardown(async function () {
    await setBenchmarkUnresolved(nodeIp, false).catch(() => {});
    await clearNodeAddress(nodeIp).catch(() => {});
    await env?.teardown();
  });

  it('keeps its address and stays in service, asking FluxBench again', async function () {
    this.timeout(SILENT_MS + 60000);
    const { address } = await subject().getTestState('ownAddress');
    await clearJournal();
    await setBenchmarkUnresolved(nodeIp);

    const silentFrom = Date.now();
    await waitHolding(async () => {
      expect((await subject().getTestState('ownAddress')).address, 'the node\'s address').to.equal(address);
      return Date.now() - silentFrom >= SILENT_MS;
    }, { timeout: SILENT_MS + 30000, interval: 2000, label: 'FluxBench silent past the address cache' });

    expect(await benchmarkAsks(), 'canary: FluxBench asked while silent').to.be.above(0);
    expect((await dosOf(subject())).dosMessage, 'held out of service').to.equal(null);
  });

  it('installs an app while FluxBench gives none', async function () {
    this.timeout(300000);
    const app = await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [{
        name: 'web',
        description: 'installed while FluxBench is silent',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [],
        domains: [],
        environmentParameters: [],
        commands: [],
        containerPorts: [],
        containerData: '/data',
        cpu: 0.1,
        ram: 100,
        hdd: 1,
        repoauth: '',
      }],
    });

    await installOnNodes(env, app, [SUBJECT]);

    expect((await dbClient(SUBJECT + 1).localAppNames()), 'apps installed').to.include(appName);
  });

  it('records its move once FluxBench gives the address it moved to', async function () {
    this.timeout(180000);
    const oldSocket = `${nodeIp}:16127`;
    const newSocket = `${movedIp}:16127`;
    const recordedMove = async () => (await dbClient(SUBJECT + 1).getAppStateEvents({ ip: oldSocket, type: 'ipchanged' }))
      .some((event) => event.data?.newIP === newSocket);

    await moveNodeAddress(subject().container, movedIp, nodeIp);
    await subject().followTo(movedIp);
    await setNodeAddress(nodeIp, movedIp, { scope: 'benchmark' });
    await setBenchmarkUnresolved(nodeIp, false);

    // Past the node's own-address cache (60 s), which lapsing alone asks FluxBench again.
    await waitFor(recordedMove, { timeout: 90000, interval: 1000, label: 'the node records its own move' });
  });
});
