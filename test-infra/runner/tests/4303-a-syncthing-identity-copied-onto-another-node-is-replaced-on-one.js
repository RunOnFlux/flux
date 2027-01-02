/*
 * A syncthing identity copied from one node onto another is replaced on one of the
 * two, by whichever route reaches it first.
 *
 * Copied with the record of the node it was made for (flux-identity.json), it is
 * replaced on the copy at that node's first sentinel pass: the record names another
 * collateral. Copied without the record, the copy records it as found in place, and it
 * is known for a copy only when the two nodes share an app and each reports the other's
 * device ID as its own. A node that generated its identity itself keeps it. Of two that
 * cannot say so, as neither can for an identity older than the record, each proves the
 * other's in a TLS handshake and the holder whose collateral sorts higher replaces it.
 *
 * A copy whose key cannot be removed keeps its syncthing running, and replaces the identity once
 * it can be, in the same FluxOS process. The key is held by the immutable attribute, which stops
 * root as a disk that takes no writes does.
 *
 * Both holders are legacy nodes running real syncthing, which FluxOS supervises; the
 * copy is made while the receiving node's FluxOS and syncthing are down, as a disk
 * image is copied. A node replaces its identity at most once in six hours of one
 * FluxOS process, and every case restarts the FluxOS of the node that is to replace it.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { execInContainer, crashFluxos, releaseFluxos } from '../framework/container.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp, nodeOutpoint } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { waitFor, assertNoEvent } from '../framework/wait.js';
import {
  SYNCTHING_HOME, isDaemonUp, getConfiguredDevices, getDeviceId, stopDaemon,
} from '../framework/syncthing-real.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const HOLDERS = [1, 2];
const IDENTITY = ['cert.pem', 'key.pem'];
const RECORD = 'flux-identity.json';

describe('a syncthing identity copied onto another node is replaced on one of the two', function () {
  let env;
  dumpLogsOnFailure(() => env);
  // the holder whose collateral sorts higher, and the other
  const [low, high] = [...HOLDERS].sort((a, b) => (nodeOutpoint(a) < nodeOutpoint(b) ? -1 : 1));
  const client = (i) => env.clients[i];

  async function readHomeFile(i, file) {
    const r = await execInContainer(client(i).container, `base64 -w0 "${SYNCTHING_HOME}/${file}"`);
    expect(r.exitCode, `fixture: read ${file} on node ${i}: ${r.output}`).to.equal(0);
    return r.stdout.trim();
  }

  // The record is written before syncthing generates the identity, and completed with its
  // device ID once syncthing runs.
  async function waitForCompleteRecord(i) {
    await waitFor(async () => {
      const id = await getDeviceId(client(i));
      return id && JSON.parse(Buffer.from(await readHomeFile(i, RECORD), 'base64').toString()).deviceId === id;
    }, { timeout: 300000, interval: 3000, label: `node ${i} has recorded the identity it runs` });
  }

  // Copies `files` of one node's syncthing home onto another's, with that node's
  // FluxOS and syncthing down, then brings its FluxOS back.
  // `beforeStart` runs on the receiving node with the copy in place and FluxOS still down.
  async function copyHome(from, to, files, beforeStart = () => {}) {
    const contents = await Promise.all(files.map((file) => readHomeFile(from, file)));
    await crashFluxos(client(to).container, { hold: true });
    await stopDaemon(client(to));
    await Promise.all(files.map(async (file, k) => {
      const r = await execInContainer(client(to).container, `echo ${contents[k]} | base64 -d > "${SYNCTHING_HOME}/${file}"`);
      expect(r.exitCode, `fixture: write ${file} on node ${to}: ${r.output}`).to.equal(0);
    }));
    await beforeStart();
    await releaseFluxos(client(to).container);
    await waitFor(async () => (await getDeviceId(client(to))) === (await getDeviceId(client(from))), {
      timeout: 180000, interval: 3000, label: `node ${to}'s syncthing runs node ${from}'s identity`,
    });
  }

  // A node whose availability is checked while its syncthing is being replaced is out of service,
  // and refuses its API's callers, until the next check.
  async function waitInService(i) {
    await waitFor(async () => (await client(i).getHealth())?.status === 'success', {
      timeout: 300000, interval: 2000, label: `node ${i} is in service`,
    });
  }

  // The node's identity as one older than the record: FluxOS starts with none.
  async function forgetRecord(i) {
    await crashFluxos(client(i).container, { hold: true });
    const r = await execInContainer(client(i).container, `rm -f "${SYNCTHING_HOME}/${RECORD}"`);
    expect(r.exitCode, `fixture: remove the record on node ${i}: ${r.output}`).to.equal(0);
    await releaseFluxos(client(i).container);
  }

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      legacyNodes: HOLDERS,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: { fluxapps: { minOutgoing: 1, minIncoming: 1 } },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(HOLDERS.map((i) => waitFor(() => isDaemonUp(client(i)), {
      timeout: 180000, interval: 3000, label: `syncthing up on node ${i}`,
    })));
    const ids = await Promise.all(HOLDERS.map((i) => getDeviceId(client(i))));
    expect(new Set(ids).size, 'the holders start with identities of their own').to.equal(2);
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('replaces an identity copied with its record on the node it was copied onto', async function () {
    this.timeout(900000);
    await waitForCompleteRecord(high);
    const original = await getDeviceId(client(high));
    const marks = HOLDERS.map((i) => client(i).getLastEventId());
    await copyHome(high, low, [...IDENTITY, RECORD]);

    const regenerated = await client(low).waitForEvent('syncthing:identityRegenerated', () => true, 600000, { afterId: marks[HOLDERS.indexOf(low)] });
    expect(regenerated.data.reason).to.include(nodeOutpoint(high));
    await waitFor(async () => {
      const id = await getDeviceId(client(low));
      return id && id !== original;
    }, { timeout: 180000, interval: 3000, label: `node ${low} runs a new identity` });
    expect(await getDeviceId(client(high)), 'the node it was copied from keeps its identity').to.equal(original);
    await assertNoEvent(client(high), 'syncthing:identityRegenerated', () => true, 1000, { afterId: marks[HOLDERS.indexOf(high)] });
  });

  it('is replaced on the copy, and kept by the node that generated it, when copied without its record', async function () {
    this.timeout(1200000);
    // the last case left the lower holder with an identity it generated
    await waitForCompleteRecord(low);
    const shared = await getDeviceId(client(low));
    const marks = HOLDERS.map((i) => client(i).getLastEventId());
    await copyHome(low, high, IDENTITY);

    const appName = `e2eclone${Date.now()}`;
    await pushImage(appName, 'v1');
    const app = await buildSeedableSyncthingApp({ name: appName, mode: 'g' });
    await Promise.all(HOLDERS.map(waitInService));
    await installOnNodes(env, app, HOLDERS);

    await Promise.all([
      client(low).waitForEvent('syncthing:identityClaimRefused', (d) => d.deviceId === shared, 600000, { afterId: marks[HOLDERS.indexOf(low)] }),
      client(high).waitForEvent('syncthing:identityRegenerated', () => true, 600000, { afterId: marks[HOLDERS.indexOf(high)] }),
    ]);
    await waitFor(async () => {
      const id = await getDeviceId(client(high));
      return id && id !== shared;
    }, { timeout: 180000, interval: 3000, label: `node ${high} runs a new identity` });
    await assertNoEvent(client(low), 'syncthing:identityRegenerated', () => true, 1000, { afterId: marks[HOLDERS.indexOf(low)] });
    expect(await getDeviceId(client(low)), 'the node that generated it keeps it').to.equal(shared);
  });

  it('the other holder pairs with a replaced identity at once, not when what it held of the node runs out', async function () {
    this.timeout(300000);
    // the last case replaced the higher holder's identity, and the two share an app
    const replaced = await getDeviceId(client(high));
    await waitFor(async () => (await getConfiguredDevices(client(low)))
      .find((device) => device.name.startsWith(`${client(high).ip}:`))?.deviceID === replaced, {
      timeout: 180000, interval: 3000, label: `node ${low} knows node ${high} by its new identity`,
    });
  });

  it('is replaced on the higher holder when neither can say it generated it', async function () {
    this.timeout(1200000);
    await forgetRecord(high);
    await waitFor(() => isDaemonUp(client(high)), { timeout: 180000, interval: 3000, label: `syncthing up on node ${high}` });
    const shared = await getDeviceId(client(high));
    const marks = HOLDERS.map((i) => client(i).getLastEventId());
    await copyHome(high, low, IDENTITY);

    await client(high).waitForEvent('syncthing:identityClash', (d) => d.deviceId === shared, 600000, { afterId: marks[HOLDERS.indexOf(high)] });
    await client(high).waitForEvent('syncthing:identityRegenerated', () => true, 300000, { afterId: marks[HOLDERS.indexOf(high)] });
    await waitFor(async () => {
      const id = await getDeviceId(client(high));
      return id && id !== shared;
    }, { timeout: 180000, interval: 3000, label: `node ${high} runs a new identity` });

    // the higher holder's replacement settles it: the lower keeps the identity
    await assertNoEvent(client(low), 'syncthing:identityRegenerated', () => true, 1000, { afterId: marks[HOLDERS.indexOf(low)] });
    expect(await getDeviceId(client(low)), 'the lower holder keeps the identity').to.equal(shared);
  });

  it('keeps syncthing running while a copied key cannot be removed, and replaces it once it can', async function () {
    this.timeout(1200000);
    const { container } = client(low);
    const keyIs = async (flag) => {
      const r = await execInContainer(container, `chattr ${flag}i "${SYNCTHING_HOME}/key.pem"`);
      expect(r.exitCode, `fixture: chattr ${flag}i: ${r.output}`).to.equal(0);
    };
    // Each pass of the sentinel supervises syncthing once, and tries the replacement first.
    const passes = async () => (await client(low).getTestCounters())['syncthing:supervisionPass'] ?? 0;
    const daemon = async () => (await execInContainer(container, 'pgrep -o -x syncthing')).stdout.trim();

    await waitForCompleteRecord(high);
    const original = await getDeviceId(client(high));
    const mark = client(low).getLastEventId();
    await copyHome(high, low, [...IDENTITY, RECORD], () => keyIs('+'));
    try {
      const running = await daemon();
      expect(running, 'syncthing runs').to.not.equal('');
      const from = await passes();
      await waitFor(async () => (await passes()) >= from + 3, { timeout: 600000, interval: 2000, label: 'three passes with the key held' });
      expect(await daemon(), 'the syncthing that ran is running').to.equal(running);
      expect(await getDeviceId(client(low))).to.equal(original);
    } finally {
      await keyIs('-');
    }

    await client(low).waitForEvent('syncthing:identityRegenerated', () => true, 300000, { afterId: mark });
    await waitFor(async () => {
      const id = await getDeviceId(client(low));
      return id && id !== original;
    }, { timeout: 180000, interval: 3000, label: `node ${low} runs a new identity` });
    expect(await getDeviceId(client(high)), 'the node it was copied from keeps its identity').to.equal(original);
    const counters = await client(low).getTestCounters();
    expect(counters['syncthing:identityReplacement']?.failed, 'tries the held key failed').to.be.above(0);
  });
});
