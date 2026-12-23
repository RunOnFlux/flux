/*
 * The router and the socket server admit each kind of zelidauth caller to what its
 * declaration allows, before the handler runs: the node operator reads their node and
 * changes nothing, the flux team changes a node by zelidauth, an app's owner follows
 * their app's logs and nobody else does, and /id/checkprivilege reports each caller's
 * privilege from the login in its body or a zelidauth header.
 *
 * One node is the subject, holding one app, so a refusal is about the caller and not
 * about an app the node does not hold. The change is GET /apps/checkhashes, which only
 * queues a hash check; the read is GET /flux/errorlog. Grant callers are 4604's and
 * 4605's.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import {
  appOwnerKey, fluxTeamKey, nodeKey, otherOwnerKeys,
} from '../framework/keys.js';
import { authenticate } from '../auth.js';
import { openSocket } from '../framework/session-grants.js';

const UNAUTHORISED = 'Unauthorized. Access denied.';
const HASH_CHECK = '/apps/checkhashes';
const HASH_CHECK_QUEUED = 'Sync on missing application messages queued';

// Never index 0 (every backward arc wraps onto it).
const SUBJECT = 1;

const messageOf = (res) => res.data?.data?.message;

describe('the router and the socket server admit each caller to what it may do', function () {
  let env;
  let node;
  let operator;
  let team;
  let owner;
  let stranger;
  const appName = `e2ecallers${Date.now()}`;
  const container = `flux${appName}_${appName}`;
  const sockets = [];
  dumpLogsOnFailure(() => env);

  const get = (path, zelidauth) => node.request('GET', path, { headers: zelidauth ? { zelidauth } : {} });

  // The first answer a subscribe gets: 'subscribed', or the error emitted.
  const answer = (socket, ...args) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no answer to subscribe')), 30000);
    socket.once('subscribed', () => { clearTimeout(timer); resolve('subscribed'); });
    socket.once('error', (message) => { clearTimeout(timer); resolve(message); });
    socket.emit('subscribe', ...args);
  });
  const logsSocket = async () => {
    const handle = openSocket(node, '/applogs', {});
    sockets.push(handle.socket);
    expect(await handle.connected, 'the logs namespace refused a connection with no grant').to.equal(null);
    return handle.socket;
  };

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: 3 });
    await bootAndPeer(env);
    node = env.clients[SUBJECT];
    const app = await buildSeedableApp({ name: appName, env, instances: 1 });
    await installOnNodes(env, app, [SUBJECT]);
    operator = await authenticate(node.url, nodeKey(SUBJECT + 1));
    team = await authenticate(node.url, fluxTeamKey());
    owner = await authenticate(node.url, appOwnerKey());
    stranger = await authenticate(node.url, otherOwnerKeys()[0]);
  });

  after(() => sockets.forEach((socket) => socket.close()));

  afterTeardown(async function () {
    await env?.teardown();
  });

  describe('the node operator', function () {
    it('reads their node', async function () {
      this.timeout(60000);
      const res = await get('/flux/errorlog', operator.zelidauth);
      expect(res.status).to.equal(200);
      expect(messageOf(res)).to.not.equal(UNAUTHORISED);
    });

    it('is refused a change to it', async function () {
      this.timeout(60000);
      expect(messageOf(await get(HASH_CHECK, operator.zelidauth))).to.equal(UNAUTHORISED);
    });
  });

  describe('the flux team', function () {
    it('makes a change by zelidauth', async function () {
      this.timeout(60000);
      expect(messageOf(await get(HASH_CHECK, team.zelidauth))).to.equal(HASH_CHECK_QUEUED);
    });
  });

  describe('a logs socket raised by zelidauth', function () {
    it('follows the app for its owner', async function () {
      this.timeout(60000);
      expect(await answer(await logsSocket(), owner.zelidauth, container)).to.equal('subscribed');
    });

    it('refuses another owner, naming the app', async function () {
      this.timeout(60000);
      const socket = await logsSocket();
      const refused = new Promise((resolve) => { socket.once('error', (...args) => resolve(args)); });
      socket.emit('subscribe', stranger.zelidauth, container);
      expect(await refused).to.deep.equal(['Not authorized.', container]);
    });

    it('refuses a subscribe that carries no zelidauth', async function () {
      this.timeout(60000);
      expect(await answer(await logsSocket(), null, container)).to.equal('Not authorized.');
    });
  });

  describe('/id/checkprivilege', function () {
    // The login as games-website sends it, a JSON body; the frontend's form body is
    // read the same way (routeBuilder unit tests).
    const login = ({ zelid, loginPhrase, signature }) => ({ zelid, loginPhrase, signature });
    const ask = (body, headers = {}) => node.request('POST', '/id/checkprivilege', { body, headers });

    [
      ['the node operator', () => operator, 'admin'],
      ['the flux team', () => team, 'fluxteam'],
      ['a signed-in user', () => owner, 'user'],
    ].forEach(([who, caller, privilege]) => {
      it(`reports ${privilege} for ${who} by the login in the body`, async function () {
        this.timeout(60000);
        const res = await ask(login(caller()));
        expect(res.data).to.deep.include({ status: 'success' });
        expect(messageOf(res)).to.equal(privilege);
      });
    });

    it('reports a zelidauth header ahead of the body', async function () {
      this.timeout(60000);
      const res = await ask(login(owner), { zelidauth: operator.zelidauth });
      expect(messageOf(res)).to.equal('admin');
    });

    it('reports none for a login no wallet signed', async function () {
      this.timeout(60000);
      const res = await ask(login({ ...owner, signature: 'not a signature' }));
      expect(res.data?.status).to.equal('error');
      expect(messageOf(res)).to.equal('none');
    });
  });
});
