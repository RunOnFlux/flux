/*
 * A node whose API port moves away and back follows it back: it ends at the port its
 * front proxy serves, the chain lists it there, and its availability check passes
 * there, with no DOS.
 *
 * The node runs behind the front proxy, as the node image runs FluxOS, and the proxy
 * moves its API port as configd does when UPnP goes off and on again: 16127 to 16197,
 * and back once the chain lists 16197. The return is to a port the node has held, so
 * a node that judged it a report lagging its own move would stay at 16197, where
 * nothing serves it once the proxy has moved back, and fail every availability check.
 *
 * The daemon stub stands in for fluxd: a confirmation carries the port the proxy
 * serves, as fluxd reads it from FluxOS's port file, and is mined in the next block.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { moveProxiedApiPort } from '../framework/node-address.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const SUBJECT = 1;
const OBSERVER = 2;
const HOME_PORT = 16127;
const AWAY_PORT = 16197;

describe('a node whose api port moves away and back', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const node = (i) => env.clients[i];
  const at = (port) => `${node(SUBJECT).ip}:${port}`;

  // The address the chain lists the subject at, as the observer's node list holds it:
  // a bare IP is at 16127.
  async function listedBy(observer) {
    const nodes = await node(observer).getNodeList();
    const entry = nodes.find((n) => n.ip === node(SUBJECT).ip || n.ip?.startsWith(`${node(SUBJECT).ip}:`));
    if (!entry) return null;
    return entry.ip.includes(':') ? entry.ip : `${entry.ip}:${HOME_PORT}`;
  }

  // The node's own address, as /flux/info reports it. The route caches for 60 s, so a
  // wait for it outlasts that.
  async function waitHoldsAt(port, label) {
    await waitFor(async () => (await node(SUBJECT).get('/flux/info')).data?.flux?.ip === at(port), { timeout: 150000, interval: 5000, label });
  }

  async function waitListedAt(port, label) {
    await waitFor(async () => (await listedBy(OBSERVER)) === at(port), { timeout: 120000, interval: 2000, label });
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: 4, proxiedNodes: [SUBJECT] });
    await bootAndPeer(env);
    await node(SUBJECT).waitForEvent('ownAddress:known', (d) => d.address === at(HOME_PORT), 120000);
    await waitListedAt(HOME_PORT, 'the chain lists the subject at its first port');
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('moves with its port, and the chain lists it at the new one', async function () {
    this.timeout(360000);

    await moveProxiedApiPort(env, SUBJECT, AWAY_PORT);

    await waitHoldsAt(AWAY_PORT, 'the subject holds the port it moved to');
    await waitListedAt(AWAY_PORT, 'the chain lists the subject at the port it moved to');
  });

  it('follows its port back to the one it left', async function () {
    this.timeout(360000);

    await moveProxiedApiPort(env, SUBJECT, HOME_PORT);

    await waitHoldsAt(HOME_PORT, 'the subject holds the port it returned to');
    await waitListedAt(HOME_PORT, 'the chain lists the subject back at the port it returned to');
  });

  it('passes its availability check at that port, with no DOS', async function () {
    this.timeout(300000);
    const mark = node(SUBJECT).getLastEventId();

    await node(SUBJECT).waitForEvent('availability:checked', (d) => d.available === true, 240000, { afterId: mark });

    // Points the checks gave while the port moved decay; a node in DOS has a message.
    const { data: dos } = await node(SUBJECT).getDOSState();
    expect(dos.dosMessage, `DOS state ${dos.dosState}`).to.equal(null);
  });
});
