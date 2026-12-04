/*
 * A node whose unit passes the node key as a credential reaches fluxd only through
 * what fluxd publishes: the cookie and the RPC port in /run/fluxd. It has no
 * flux.conf.
 *
 * Node 1 is that node; nodes 0 and 2 read flux.conf. The stub serves fluxd on its
 * default port, 16124, and on the port fluxd publishes, 16125, and accepts from
 * node 1 only its current cookie, so a call that arrives at all says which port
 * and which login the node used.
 *
 * The stub stands in for fluxd: the run files are written as fluxd writes them,
 * not by a fluxd.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { execInContainer, fluxosPid, restartFluxos } from '../framework/container.js';
import { failRpc, getJournal } from '../framework/daemon-control.js';
import {
  FLUXD_PUBLISHED_PORT, stopFluxd, startFluxd, restartFluxd,
  holdFluxdRefusals, heldFluxdRefusals, releaseFluxdRefusals,
} from '../framework/fluxd-control.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const CREDENTIAL = 1;
const FLUX_CONF = 0;
const FLUXD_DEFAULT_PORT = 16124;
// The stub's fluxbenchd, which journals its calls beside fluxd's.
const BENCHD_PORT = 16224;
// createTestEnv's FLUXD_PATH.
const FLUXD_PATH = '/dat/var/lib/fluxd';
// fluxdCredentials.FLUXD_DIRS_FILE.
const FLUXD_DIRS_FILE = '/var/lib/fluxd/dirs.json';

describe('FluxOS reaches fluxd through what fluxd publishes when its unit passes the node key', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const node = () => env.clients[CREDENTIAL];
  const logins = async () => (await node().getTestCounters())?.['fluxd:login'] ?? 0;
  const portsUsed = async (client) => new Set((await getJournal({ sourceIp: client.ip })).entries
    .map((e) => e.port).filter((port) => port !== BENCHD_PORT));

  before(async function () {
    this.timeout(420000);
    env = await createTestEnv({ hookCtx: this, nodes: 3, credentialNodes: [CREDENTIAL] });
    await bootAndPeer(env);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('a node with no flux.conf takes its key from the credential and calls fluxd on the published port with the cookie', async function () {
    this.timeout(60000);
    const noConf = await execInContainer(node().container, 'test ! -e /dat/var/lib/fluxd/flux.conf');
    expect(noConf.exitCode, 'the node has no flux.conf').to.equal(0);

    expect(await node().getTestState('fluxd')).to.include({ selfReporting: true });
    expect([...await portsUsed(node())]).to.eql([FLUXD_PUBLISHED_PORT]);

    // The canary: a node that reads flux.conf calls fluxd on its default port.
    const fluxConf = env.clients[FLUX_CONF];
    expect(await fluxConf.getTestState('fluxd')).to.include({ selfReporting: false });
    expect([...await portsUsed(fluxConf)]).to.eql([FLUXD_DEFAULT_PORT]);
  });

  it('while fluxd has published no port FluxOS waits and says why, and is ready once fluxd publishes one', async function () {
    this.timeout(240000);
    await stopFluxd(node());
    await restartFluxos(node().container);

    await waitFor(async () => {
      const { waitingFor } = await node().getTestState('fluxd');
      return typeof waitingFor === 'string' && waitingFor.includes('has not published its RPC port');
    }, { timeout: 60000, interval: 1000, label: 'FluxOS waiting for fluxd to publish its RPC port' });

    const mark = node().getLastEventId();
    await startFluxd(node());
    await node().waitForEvent('daemon:rpcAvailable', () => true, 60000, { afterId: mark });
    expect((await node().getTestState('fluxd')).waitingFor).to.equal(null);
  });

  it('FluxOS is ready only once fluxd has said which indexes it keeps', async function () {
    this.timeout(240000);
    const FAILURES = 3;
    await failRpc(node().ip, 'getindexinfo', { times: FAILURES });
    const restartedAt = Date.now();
    const mark = node().getLastEventId();
    await restartFluxos(node().container);
    await node().waitForEvent('daemon:rpcAvailable', () => true, 120000, { afterId: mark });

    // The canary: fluxd refused the question before it answered it.
    const asked = (await getJournal({ method: 'getindexinfo', sourceIp: node().ip })).entries
      .filter((e) => e.timestamp >= restartedAt);
    expect(asked.length, 'getindexinfo calls since the restart').to.be.above(FAILURES);
    expect((await node().getTestState('fluxd')).insightIndexes).to.equal(true);
  });

  it('the calls a fluxd restart refuses log in to it once, and FluxOS stays up', async function () {
    this.timeout(180000);
    const pid = await fluxosPid(node().container);
    const loginsBefore = await logins();

    await holdFluxdRefusals(node());
    await restartFluxd(node());
    await waitFor(async () => (await heldFluxdRefusals(node())) >= 2,
      { timeout: 60000, interval: 500, label: 'two calls refused by the restarted fluxd' });

    const mark = node().getLastEventId();
    const refused = await releaseFluxdRefusals(node());
    expect(refused, 'calls refused together').to.be.at.least(2);
    await node().waitForEvent('daemon:rpcAvailable', () => true, 60000, { afterId: mark });

    expect(await logins() - loginsBefore, 'logins').to.equal(1);
    expect(await fluxosPid(node().container), 'FluxOS pid').to.equal(pid);
  });

  it('the fluxd log endpoints read fluxd\'s directory from FLUXD_PATH', async function () {
    this.timeout(60000);
    const marker = `fluxd-log-marker-${Date.now()}`;
    const written = await execInContainer(node().container,
      `mkdir -p ${FLUXD_PATH} && echo ${marker} >> ${FLUXD_PATH}/debug.log`);
    expect(written.exitCode, written.output).to.equal(0);

    const { status, data } = await node().request('GET', '/flux/taildaemondebug', { headers: { zelidauth: node().zelidauth } });
    expect({ status, answer: data?.status }, JSON.stringify(data).slice(0, 300)).to.eql({ status: 200, answer: 'success' });
    expect(data.data.message).to.include(marker);

    const download = await node().request('GET', '/flux/daemondebug', { headers: { zelidauth: node().zelidauth } });
    expect(download.status, String(download.data).slice(0, 300)).to.equal(200);
    expect(download.data).to.be.a('string').and.include(marker);
  });

  it('the fluxd log endpoints and the chain stream serve fluxd\'s own files wherever fluxd publishes them, and nothing that is not fluxd\'s', async function () {
    this.timeout(120000);
    const marker = `fluxd-own-log-${Date.now()}`;
    const secret = `root-secret-${Date.now()}`;
    const elsewhere = '/srv/fluxd-elsewhere';
    const sh = async (command) => {
      const r = await execInContainer(node().container, command);
      expect(r.exitCode, `${command}: ${r.output}`).to.equal(0);
    };
    // dirs.json written as fluxd writes it, by fluxd, naming its log.
    const publish = (debuglog, as = 'fluxd') => sh(`printf '%s' '${JSON.stringify({ debuglog, chain: `${elsewhere}/chain` })}' > /tmp/dirs.json`
      + ` && install -o ${as} -g ${as} -m 644 /tmp/dirs.json ${FLUXD_DIRS_FILE}`);
    const tail = () => node().request('GET', '/flux/taildaemondebug', { headers: { zelidauth: node().zelidauth } });
    const download = () => node().request('GET', '/flux/daemondebug', { headers: { zelidauth: node().zelidauth } });
    const chain = `${elsewhere}/chain`;
    // The chain is streamed only to a private address, and the harness reaches the node from
    // another, so the request is made inside the node from a private address of its own. unsafe:
    // the stub's fluxd answers, and a safe stream waits for fluxd to stop.
    const privateAddress = '10.99.0.1';
    const streamChain = async () => {
      const r = await execInContainer(node().container, `ip addr add ${privateAddress}/32 dev lo 2>/dev/null;`
        + ` curl -s -m 30 -o /tmp/chain.tar -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{"unsafe":true}'`
        + ` --interface ${privateAddress} http://${privateAddress}:16127/flux/streamchain`);
      const listed = await execInContainer(node().container, 'tar -tf /tmp/chain.tar && tar -xOf /tmp/chain.tar blocks/blk00000.dat');
      const leaked = await execInContainer(node().container, `grep -c ${secret} /tmp/chain.tar`);
      return { status: r.output.trim(), listed: listed.output, leaked: leaked.output.trim() };
    };

    await sh(`(id fluxd || useradd -r -M -U fluxd) && install -d -o fluxd -g fluxd -m 755 /var/lib/fluxd ${elsewhere} ${elsewhere}/log ${chain}`
      + ` ${chain}/determ_zelnodes ${chain}/chainstate ${chain}/blocks`
      + ` && echo ${marker} > ${elsewhere}/log/debug.log && chown fluxd:fluxd ${elsewhere}/log/debug.log`
      + ` && echo ${secret} > /root/fluxd-test-secret && chmod 600 /root/fluxd-test-secret`
      + ` && ln -sfn /root/fluxd-test-secret ${elsewhere}/log/linked.log && chown -h fluxd:fluxd ${elsewhere}/log/linked.log`
      + ` && echo ${marker} > ${chain}/blocks/blk00000.dat && chown fluxd:fluxd ${chain}/blocks/blk00000.dat`
      + ` && ln -sfn /root/fluxd-test-secret ${chain}/chainstate/linked && chown -h fluxd:fluxd ${chain}/chainstate/linked`
      + ` && echo ${secret} > ${chain}/determ_zelnodes/roots`);
    try {
      // fluxd's own log, outside FLUXD_PATH.
      await publish(`${elsewhere}/log/debug.log`);
      const own = await tail();
      expect({ status: own.status, answer: own.data?.status }, JSON.stringify(own.data).slice(0, 300)).to.eql({ status: 200, answer: 'success' });
      expect(own.data.data.message).to.include(marker);
      const fetched = await download();
      expect(fetched.status).to.equal(200);
      expect(fetched.data).to.be.a('string').and.include(marker);

      // fluxd's own chain, leaving out a link fluxd made to root's file and a file of root's.
      const streamed = await streamChain();
      expect(streamed.status, streamed.listed).to.equal('200');
      expect(streamed.listed).to.include('blocks/blk00000.dat').and.include(marker);
      expect(streamed.listed).to.not.include('determ_zelnodes/roots').and.not.include('chainstate/linked');
      expect(streamed.leaked, 'the secret in the stream').to.equal('0');

      // A file of root's, named directly and through a link fluxd owns.
      for (const debuglog of ['/root/fluxd-test-secret', `${elsewhere}/log/linked.log`]) {
        // eslint-disable-next-line no-await-in-loop
        await publish(debuglog);
        // eslint-disable-next-line no-await-in-loop
        const refused = await download();
        expect(refused.status, `${debuglog}: ${String(refused.data).slice(0, 200)}`).to.equal(500);
        expect(String(refused.data)).to.not.include(secret);
        // eslint-disable-next-line no-await-in-loop
        const tailed = await tail();
        expect({ status: tailed.status, answer: tailed.data?.status }, `${debuglog}: ${JSON.stringify(tailed.data).slice(0, 200)}`)
          .to.eql({ status: 200, answer: 'error' });
        expect(JSON.stringify(tailed.data)).to.include('is not fluxd\'s').and.not.include(secret);
      }

      // A dirs.json root wrote names no one as fluxd.
      await publish(`${elsewhere}/log/debug.log`, 'root');
      expect((await download()).status).to.equal(500);
    } finally {
      await execInContainer(node().container, `rm -rf ${FLUXD_DIRS_FILE} ${elsewhere} /root/fluxd-test-secret /tmp/dirs.json /tmp/chain.tar`
        + `; ip addr del ${privateAddress}/32 dev lo 2>/dev/null; true`);
    }
  });
});
