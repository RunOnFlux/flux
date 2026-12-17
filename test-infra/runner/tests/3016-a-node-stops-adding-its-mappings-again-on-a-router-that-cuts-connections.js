// weight: heavy
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { crashFluxos, releaseFluxos, setNodeApiPort } from '../framework/container.js';
import { bootAndPeer, seedAndInstall } from '../framework/reconciler-suite.js';
import { enableUpnpGateway, forgetUpnpMapping, upnpGatewayState } from '../framework/external-http-control.js';
import { PARTITION_PEERS, cutWatchFor } from '../framework/coupled-knobs.js';
import { hold, releaseAll } from '../framework/packet-hold.js';
import { followRouterCuts } from '../framework/router-cuts.js';
import { REGISTRY_REPO_HOST, getSubnetConfig } from '../framework/subnet-config.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const subnet = getSubnetConfig();

// Some routers cut a TCP port's open inbound connections whenever a mapping they hold for it
// is added again, and tell neither end. A node learns that its router does from its own peers:
// at three refreshes of its api port the inbound ones fall silent while the outbound ones do
// not. From then on its long-lived mappings are permanent and it looks each one up at a
// refresh, adding only what the router does not hold. A router that cuts nothing is refreshed
// as ever, and a fault that silences every peer says nothing of the router.
//
// The fleet has no NAT: the connections are cut on the node (framework/router-cuts.js), at the
// moment the router takes the add. An app's own connections are not followed; what would cut
// them, an add over its port's mapping, is.

const API_PORT = 16127;
const APP_PORT = 31016;
const LONG_LEASE_S = 35 * 60;
const REFRESH_MS = 30000;
const STRIKES = 3;
const BOOT_DEADLINE_MS = 300000;
// A refresh counts only once the inbound peers cut at the last one are back and have been
// heard for long enough, so a verdict may take more refreshes than it has strikes.
const VERDICT_MS = 12 * REFRESH_MS;

describe('a router that cuts connections when a mapping is added again', function () {
  let env;
  dumpLogsOnFailure(() => env);
  let idx;
  let client;
  let nodeIp;
  let router = null;
  const appName = `e2ecuts${Date.now()}`;

  const requests = async (action, port, since = 0) => (await upnpGatewayState(nodeIp)).requests
    .filter((r) => r.action === action && r.port === port && Date.parse(r.at) >= since);
  const readds = async (port, since) => (await requests('AddPortMapping', port, since)).filter((r) => r.readd);
  const judgedOnce = (pred, afterId, timeout = VERDICT_MS) => client.waitForEvent('upnp:refreshJudged', pred, timeout, { afterId });

  // A clean table behind the router `gateway` describes, and FluxOS started again on it.
  const restartBehind = async (gateway, cut) => {
    await crashFluxos(client.container, { hold: true });
    await enableUpnpGateway(nodeIp, gateway);
    if (gateway.cutsOnReadd) router = followRouterCuts(client.container, nodeIp, cut);
    const mark = client.getLastEventId();
    await releaseFluxos(client.container);
    return mark;
  };

  // Resolves once the app's port has been looked up at two refreshes after `since`.
  const twoRefreshes = (since) => waitFor(
    async () => (await requests('GetSpecificPortMappingEntry', APP_PORT, since)).filter((r) => r.protocol === 'TCP').length >= 2,
    { timeout: 5 * REFRESH_MS, interval: 1000, label: 'the app\'s port looked up at two refreshes' },
  );

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 6,
      configOverrides: {
        system: { bootDeadlineMs: BOOT_DEADLINE_MS },
        peers: PARTITION_PEERS,
        upnp: { renewalTestLeaseS: 30, cutWatch: cutWatchFor(PARTITION_PEERS) },
      },
    });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      name: appName,
      instances: 1,
      compose: [{
        name: 'alpha',
        description: 'a router that cuts connections',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [APP_PORT],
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
    idx = await seedAndInstall(env, app);
    client = env.clients[idx];
    nodeIp = subnet.nodeIp(idx + 1);
    await enableUpnpGateway(nodeIp);
    await setNodeApiPort(client.container, API_PORT);
  });

  afterEach(async function () {
    const stopping = router;
    router = null;
    // an outage left in place cuts the node off in every test after it
    if (client) await releaseAll(client);
    await stopping?.stop();
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('is not what a node takes a healthy router for, and its mappings go on being leased and refreshed', async function () {
    this.timeout(VERDICT_MS + 120000);
    const mark = await restartBehind({});

    const { data } = await judgedOnce((d) => d.cuts !== null, mark);

    expect(data).to.include({ cuts: false, strikes: 0, inboundSilent: 0 });
    const since = Date.now();
    await waitFor(async () => (await readds(APP_PORT, since)).some((r) => r.lease === LONG_LEASE_S), {
      timeout: 4 * REFRESH_MS, interval: 1000, label: 'the app\'s port refreshed with its lease',
    });
  });

  it('is not what a node takes an outage for, which silences its outbound peers too', async function () {
    this.timeout(VERDICT_MS + 120000);
    const others = env.clients.map((_client, i) => subnet.nodeIp(i + 1)).filter((ip) => ip !== nodeIp);
    // Every peer's packets stop as the router takes the api port's add, until the refresh is judged.
    const outage = async (_container, port) => {
      if (port !== API_PORT) return 0;
      await Promise.all(others.map((from) => hold(client, { from })));
      return others.length;
    };
    let mark = await restartBehind({ cutsOnReadd: true }, outage);

    let judged;
    do {
      // eslint-disable-next-line no-await-in-loop, no-loop-func
      ({ id: mark, data: judged } = await judgedOnce(() => true, mark));
      // eslint-disable-next-line no-await-in-loop
      await releaseAll(client);
    } while (!judged.inboundSilent);

    expect(judged.outboundSilent, 'canary: the outbound peers fell silent too').to.equal(judged.outbound);
    expect(judged).to.include({ seen: 'nothing', strikes: 0, cuts: null });
  });

  it('is found out after three refreshes, and its mappings are made permanent and added no more', async function () {
    this.timeout(2 * VERDICT_MS + 120000);
    const mark = await restartBehind({ cutsOnReadd: true });

    const { data } = await judgedOnce((d) => d.cuts !== null, mark);

    expect(data).to.include({ cuts: true, strikes: STRIKES, seen: 'cut' });
    expect(router.cuts.filter((c) => c.port === API_PORT && c.connections > 0).length, 'canary: refreshes that cut peers').to.be.at.least(STRIKES);
    await waitFor(async () => {
      const { mappings } = await upnpGatewayState(nodeIp);
      const app = mappings.filter((m) => m.externalPort === APP_PORT);
      return app.length === 2 && app.every((m) => m.leaseDuration === 0);
    }, { timeout: 4 * REFRESH_MS, interval: 1000, label: 'the app\'s port held for good, in both protocols' });
    const since = Date.now();
    await twoRefreshes(since);
    expect(await readds(APP_PORT, since), 'adds over the app\'s mapping').to.deep.equal([]);
    expect(await readds(API_PORT, since), 'adds over the api port\'s mapping').to.deep.equal([]);
  });

  it('has a mapping it lost put back, and the others left alone', async function () {
    this.timeout(6 * REFRESH_MS + 60000);
    router = followRouterCuts(client.container, nodeIp);
    const since = Date.now();

    await forgetUpnpMapping(nodeIp, APP_PORT);

    await waitFor(async () => {
      const { mappings } = await upnpGatewayState(nodeIp);
      return mappings.filter((m) => m.externalPort === APP_PORT && m.leaseDuration === 0).length === 2;
    }, { timeout: 4 * REFRESH_MS, interval: 1000, label: 'the app\'s port mapped again, for good' });
    expect(await readds(API_PORT, since), 'adds over the api port\'s mapping').to.deep.equal([]);
  });

  it('is remembered when FluxOS starts again, which leaves the app\'s mapping alone', async function () {
    this.timeout(BOOT_DEADLINE_MS + 6 * REFRESH_MS);
    router = followRouterCuts(client.container, nodeIp);
    await crashFluxos(client.container, { hold: true });
    const since = Date.now();
    const mark = client.getLastEventId();
    await releaseFluxos(client.container);

    await waitFor(async () => (await requests('GetSpecificPortMappingEntry', APP_PORT, since)).length > 0, {
      timeout: BOOT_DEADLINE_MS, interval: 1000, label: 'the app\'s port looked up after the start',
    });
    await twoRefreshes(Date.now());

    expect(await readds(APP_PORT, since), 'adds over the app\'s mapping').to.deep.equal([]);
    expect(client.getEventBuffer().filter((e) => e.event === 'upnp:refreshJudged' && e.id > mark), 'refreshes listened to again').to.deep.equal([]);
  });

  it('is forgotten when the node is behind another router', async function () {
    this.timeout(VERDICT_MS + 120000);
    const mark = await restartBehind({ udn: 'uuid:flux-e2e-another-router' });

    // a refresh is listened to only while it is not known whether the router cuts; by now some
    // peers have seen this node go too often to dial it again, so too few may be left to say
    const { data } = await judgedOnce(() => true, mark);
    expect(data).to.include({ strikes: 0 });
    expect(data.cuts).to.not.equal(true);
    const since = Date.now();
    await waitFor(async () => (await readds(APP_PORT, since)).some((r) => r.lease === LONG_LEASE_S), {
      timeout: 4 * REFRESH_MS, interval: 1000, label: 'the app\'s port leased and refreshed again',
    });
  });
});
