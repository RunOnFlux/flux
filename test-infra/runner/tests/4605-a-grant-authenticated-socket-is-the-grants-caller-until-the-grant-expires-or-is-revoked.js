/*
 * A socket.io connection to the logs or terminal namespace presents its grant once,
 * in its handshake, signed for one node and one namespace and good once; it then acts
 * as the grant's Flux ID, each event checked against the app it names, and it is
 * closed when the grant expires or when a revocation that covers it reaches the node,
 * the node it was posted to or any other.
 *
 * The app is installed on node A. Node B holds a connection only to be closed by a
 * revocation posted to A, which reaches B by gossip. A handshake held on B after its grant
 * is verified and before it is listed is refused by a revocation posted to B meanwhile. A shell
 * inside an app is its owner's: the flux team is refused one.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { appId } from '../framework/volume-fixture.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { appOwnerKey, otherOwnerKeys, fluxTeamKey } from '../framework/keys.js';
import {
  openSocket, postRevocation, sessionFor, sessionGrantsConfig, startSessionLog,
} from '../framework/session-grants.js';

// Never index 0 (every backward arc wraps onto it).
const A = 1;
const B = 2;
const EXPIRING_GRANT_MS = 40000;
const BEFORE_LISTED = 'socketGrant:beforeListed';

describe('a grant-authenticated socket', function () {
  let env;
  let owner;
  let stranger;
  let delegate;
  let viewOnly;
  const opened = [];
  const grants = sessionGrantsConfig();
  const appName = `e2esock${Date.now()}`;
  const container = appId(appName);
  dumpLogsOnFailure(() => env);

  const open = async (session, index, namespace, options) => {
    const auth = await session.socketAuth(env.clients[index], namespace, options);
    const handle = openSocket(env.clients[index], namespace, auth);
    opened.push(handle.socket);
    return { ...handle, auth };
  };

  // The first answer a subscribe or exec gets: 'subscribed', or the error emitted.
  const answer = (socket, event, ...args) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer to ${event}`)), 30000);
    socket.once('subscribed', () => { clearTimeout(timer); resolve('subscribed'); });
    socket.once('error', (message) => { clearTimeout(timer); resolve(message); });
    socket.emit(event, ...args);
  });

  const within = (promise, ms, label) => Promise.race([
    promise,
    new Promise((_, reject) => { setTimeout(() => reject(new Error(`${label}: not within ${ms} ms`)), ms); }),
  ]);

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({ hookCtx: this, nodes: 3, configOverrides: grants });
    await bootAndPeer(env);
    const app = await buildSeedableApp({ name: appName, env, instances: 1 });
    await installOnNodes(env, app, [A]);
    await startSessionLog(env.clients, grants);
    owner = sessionFor(appOwnerKey());
    stranger = sessionFor(otherOwnerKeys()[0]);
    delegate = sessionFor(otherOwnerKeys()[1]);
    viewOnly = owner.delegation({ to: delegate.fluxid, app: appName, scopes: ['view'] });
  });

  after(() => opened.forEach((socket) => socket.close()));

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('follows its owner\'s app logs', async function () {
    this.timeout(60000);
    const { socket, connected } = await open(owner, A, '/applogs');
    expect(await connected).to.equal(null);
    expect(await answer(socket, 'subscribe', null, container)).to.equal('subscribed');
  });

  it('is refused another owner\'s app', async function () {
    this.timeout(60000);
    const { socket, connected } = await open(stranger, A, '/applogs');
    expect(await connected).to.equal(null);
    expect(await answer(socket, 'subscribe', null, container)).to.equal('Not authorized.');
  });

  it('is refused a handshake signed for another node', async function () {
    this.timeout(30000);
    const auth = await owner.socketAuth(env.clients[B], '/applogs');
    const handle = openSocket(env.clients[A], '/applogs', auth);
    opened.push(handle.socket);
    const refused = await handle.connected;
    expect(refused?.message).to.match(/^the connection is for .+, this is .+/);
  });

  it('is refused a handshake it has already accepted', async function () {
    this.timeout(30000);
    const first = await open(owner, A, '/applogs');
    expect(await first.connected).to.equal(null);
    const again = openSocket(env.clients[A], '/applogs', first.auth);
    opened.push(again.socket);
    expect((await again.connected)?.message).to.equal('This connection has already been made');
  });

  it('lets a delegate follow the app within view, and refuses it a terminal', async function () {
    this.timeout(60000);
    const logs = await open(delegate, A, '/applogs', { delegation: viewOnly.credential });
    expect(await logs.connected).to.equal(null);
    expect(await answer(logs.socket, 'subscribe', null, container)).to.equal('subscribed');
    const terminal = await open(delegate, A, '/terminal', { delegation: viewOnly.credential });
    expect(await terminal.connected).to.equal(null);
    expect(await answer(terminal.socket, 'exec', null, container, 'sh', '', '')).to.equal('Not authorized.');
  });

  it('refuses the flux team a terminal inside an app', async function () {
    this.timeout(60000);
    const team = sessionFor(fluxTeamKey());
    const terminal = await open(team, A, '/terminal');
    expect(await terminal.connected).to.equal(null);
    expect(await answer(terminal.socket, 'exec', null, container, 'sh', '', '')).to.equal('Not authorized.');
  });

  it('is closed when its grant expires', async function () {
    this.timeout(EXPIRING_GRANT_MS + 60000);
    const brief = sessionFor(appOwnerKey(), { lifetimeMs: EXPIRING_GRANT_MS });
    const { connected, disconnected } = await open(brief, A, '/applogs');
    expect(await connected).to.equal(null);
    await within(disconnected, brief.expires - Date.now() + 15000, 'the expired grant\'s socket closed');
    expect(Date.now(), 'closed before its grant expired').to.be.at.least(brief.expires - 1000);
  });

  it('is closed when its delegation is revoked, and the owner\'s own stays open', async function () {
    this.timeout(60000);
    const delegated = await open(delegate, A, '/applogs', { delegation: viewOnly.credential });
    const own = await open(owner, A, '/applogs');
    expect(await delegated.connected).to.equal(null);
    expect(await own.connected).to.equal(null);
    expect((await postRevocation(env.clients[A], viewOnly.revocation)).status).to.equal(200);
    await within(delegated.disconnected, 15000, 'the delegated socket closed');
    expect(own.socket.connected, 'the owner\'s socket').to.equal(true);
  });

  // Last: it revokes the owner's grants.
  it('is refused when its grant is revoked while its handshake is being accepted', async function () {
    this.timeout(90000);
    const node = env.clients[B];
    const mark = node.getLastEventId();
    await node.holdCheckpoint(BEFORE_LISTED, delegate.fluxid);
    let handle;
    try {
      handle = await open(delegate, B, '/applogs');
      await node.waitForEvent('checkpoint:held', (d) => d.name === BEFORE_LISTED && d.key === delegate.fluxid, 30000, { afterId: mark });
      const posted = await postRevocation(node, delegate.revocation());
      expect(posted.status).to.equal(200);
    } finally {
      await node.releaseCheckpoint(BEFORE_LISTED, delegate.fluxid);
    }
    const refusal = await within(handle.connected, 30000, 'the handshake answered');
    expect(refusal?.message, 'the handshake revoked while it was accepted').to.equal('The session grant has been revoked');
  });

  it('is closed on every node when its grant is revoked, and another Flux ID\'s stays open', async function () {
    this.timeout(60000);
    const onA = await open(owner, A, '/applogs');
    const onB = await open(owner, B, '/applogs');
    const others = await open(stranger, B, '/applogs');
    for (const handle of [onA, onB, others]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await handle.connected).to.equal(null);
    }
    const posted = await postRevocation(env.clients[A], owner.revocation());
    expect(posted.status).to.equal(200);
    await within(onA.disconnected, 15000, 'the socket on the node the revocation was posted to closed');
    await within(onB.disconnected, 30000, 'the socket on a node the revocation reached by gossip closed');
    expect(others.socket.connected, 'another Flux ID\'s socket').to.equal(true);
  });
});
