/*
 * A node that moved while it was down, whose benchmark ends after boot's deadline,
 * is confirmed at its new address.
 *
 * Until its confirmation from the new address is mined, the chain lists the node
 * where it was: it is heard by no peer, so it builds no app database. fluxbench
 * signs that confirmation only once its benchmark has finished and the node's
 * FluxOS gives it a login phrase, which a node out of service does not. The
 * benchmark is held running until boot's deadline is decided, as a real one runs
 * for minutes after a machine starts, so the confirmation can be signed only if
 * boot did not hold the node out of service for the database it could not build.
 */
import {
  describe, it, before, after,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { clearBenchmarksRunning, clearNodeAddress, setBenchmarkRunning } from '../framework/daemon-control.js';
import { moveNodeWhileDown } from '../framework/node-address.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const BOOT_DEADLINE_MS = 60000;
const LISTED_MS = 8 * 60 * 1000;

describe('a moved node whose benchmark ends after boot\'s deadline', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const subject = 1;
  const bystander = 2;
  let from = null;
  const client = (i) => env.clients[i];
  const socketOf = (ip) => (String(ip).includes(':') ? String(ip) : `${ip}:16127`);
  const nodeList = () => client(bystander).getNodeList();
  const listedAt = async (pubkey) => {
    const own = (await nodeList()).find((node) => node.pubkey === pubkey);
    return own ? socketOf(own.ip) : null;
  };

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: { system: { bootDeadlineMs: BOOT_DEADLINE_MS } },
    });
    await bootAndPeer(env);
  });

  after(async function () {
    this.timeout(60000);
    await clearBenchmarksRunning().catch(() => {});
    if (from) await clearNodeAddress(from).catch(() => {});
    await env?.teardown();
  });

  it('is listed at its new address once its benchmark ends', async function () {
    this.timeout(BOOT_DEADLINE_MS + LISTED_MS + 300000);
    const to = client(subject).ip.replace(/\.\d+$/, '.243');
    const pubkey = (await nodeList()).find((node) => socketOf(node.ip) === socketOf(client(subject).ip)).pubkey;
    const mark = client(subject).getLastEventId();
    await setBenchmarkRunning(client(subject).ip, true);
    ({ from } = await moveNodeWhileDown(env, subject, to, { forgetOwnAddress: true }));

    await client(subject).waitForEvent('boot:deadline', () => true, BOOT_DEADLINE_MS + 120000, { afterId: mark });
    expect(await listedAt(pubkey), 'where the chain lists it while its benchmark runs').to.equal(socketOf(from));

    await setBenchmarkRunning(from, false);
    await waitFor(async () => (await listedAt(pubkey)) === socketOf(to), {
      timeout: LISTED_MS, interval: 5000, label: 'the node listed at its new address',
    });
  });
});
