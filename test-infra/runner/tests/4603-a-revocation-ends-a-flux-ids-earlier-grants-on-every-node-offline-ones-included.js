/*
 * A revocation posted to one node ends every grant its Flux ID issued before its cutoff,
 * on every node: the others hear it by gossip, and a node that was down hears it from
 * its peers' session log before it accepts a grant again. Grants issued after the cutoff
 * stand, and a revocation its Flux ID's wallet did not sign changes nothing. A
 * revocation that can no longer end anything is refused - a cutoff older than the
 * longest a grant lasts, a delegation that has expired - and one address posts only a
 * few a minute to a node.
 *
 * Node C is down while the revocation is gossiped, and comes back cut off from every
 * peer, so for as long as the cut lasts it cannot hold the log and answers grants as not
 * ready; once the cut heals it syncs the log. Its event stream shows it never heard the
 * revocation by gossip, so the refusal it then gives came from the sync.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { waitFor } from '../framework/wait.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import {
  blockPeerAccess, crashFluxos, releaseFluxos, unblockPeerAccess,
} from '../framework/container.js';
import { appOwnerKey, otherOwnerKeys } from '../framework/keys.js';
import {
  holdsRevocationLog, postRevocation, sessionFor, sessionGrantsConfig, startSessionLog,
} from '../framework/session-grants.js';

const ROUTE = '/apps/getpublickey';
const HOUR_MS = 60 * 60 * 1000;
// More posts than two windows of the route's limit admit, so one is refused however
// far into its window the address already is.
const BURST = 11;
const AUTHORISED = 'Input parameters missing.';
const REVOKED = 'the grant was issued before its Flux ID revoked its grants';

// Never index 0 (every backward arc wraps onto it). C is the node that is down.
const A = 1;
const B = 2;
const C = 3;

const messageOf = (res) => res.data?.data?.message;

describe('a revocation ends earlier grants on every node', function () {
  let env;
  let before_;
  let after_;
  let revocation;
  let cut = [];
  const grants = sessionGrantsConfig();
  dumpLogsOnFailure(() => env);

  const ask = (s, index) => s.request(env.clients[index], 'POST', ROUTE, { body: {} });
  const recorded = (line) => (data) => data?.line === line;

  // Cut C from every other node both ways: neither side can open a connection to the other.
  async function cutOff(heal) {
    const others = env.clients.filter((_, index) => index !== C);
    const c = env.clients[C];
    const apply = heal ? unblockPeerAccess : blockPeerAccess;
    await apply(c.container, others.map((o) => o.ip), c.port);
    await Promise.all(others.map((o) => apply(o.container, [c.ip], o.port)));
    cut = heal ? [] : others;
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: 4, configOverrides: grants });
    await bootAndPeer(env);
    await startSessionLog(env.clients, grants);
    before_ = sessionFor(appOwnerKey());
    for (const index of [A, B, C]) {
      // eslint-disable-next-line no-await-in-loop
      expect(messageOf(await ask(before_, index)), `node ${index} before the revocation`).to.equal(AUTHORISED);
    }
  });

  after(async function () {
    this.timeout(60000);
    if (cut.length) await cutOff(true);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('records a revocation posted to one node on every node up, by gossip', async function () {
    this.timeout(120000);
    await crashFluxos(env.clients[C].container, { hold: true });
    revocation = before_.revocation();
    const marks = env.clients.map((c) => c.getLastEventId());
    const res = await postRevocation(env.clients[A], revocation);
    expect(res.status).to.equal(200);
    expect(messageOf(res)).to.equal('Revocation recorded and broadcast');
    await Promise.all([0, B].map((index) => env.clients[index].waitForEvent(
      'session:revocationRecorded', recorded(revocation.line), 30000, { afterId: marks[index] },
    )));
  });

  it('refuses a grant issued before the cutoff on every node up', async function () {
    this.timeout(30000);
    for (const index of [A, B]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await ask(before_, index);
      expect(res.status, `node ${index}`).to.equal(401);
      expect(messageOf(res), `node ${index}`).to.equal(REVOKED);
    }
  });

  it('authorises a grant issued after the cutoff', async function () {
    this.timeout(30000);
    after_ = sessionFor(appOwnerKey());
    for (const index of [A, B]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await ask(after_, index);
      expect(messageOf(res), `node ${index}`).to.equal(AUTHORISED);
    }
  });

  it('answers the same revocation posted again as already held', async function () {
    this.timeout(30000);
    const res = await postRevocation(env.clients[B], revocation);
    expect(res.status).to.equal(200);
    expect(messageOf(res)).to.equal('Revocation already held');
  });

  it('refuses a revocation its Flux ID\'s wallet did not sign, and grants stand', async function () {
    this.timeout(30000);
    const forged = after_.revocation({ signedBy: otherOwnerKeys()[0] });
    const res = await postRevocation(env.clients[A], forged);
    expect(res.status).to.equal(400);
    expect(messageOf(res)).to.equal('not signed by its Flux ID');
    expect(messageOf(await ask(after_, A)), 'a grant issued before the forged cutoff').to.equal(AUTHORISED);
  });

  it('refuses a cutoff older than the longest a grant lasts', async function () {
    this.timeout(30000);
    const ended = after_.revocation({ before: Date.now() - 25 * HOUR_MS });
    const res = await postRevocation(env.clients[A], ended);
    expect(res.status).to.equal(400);
    expect(messageOf(res)).to.equal('Every grant issued before this cutoff has expired');
  });

  it('refuses the revocation of a delegation that has expired', async function () {
    this.timeout(30000);
    const { revocation: ended } = after_.delegation({
      to: otherOwnerKeys()[0].zelid, app: 'revokedapp', scopes: ['control'], lifetimeMs: HOUR_MS, issued: Date.now() - 2 * HOUR_MS,
    });
    const res = await postRevocation(env.clients[A], ended);
    expect(res.status).to.equal(400);
    expect(messageOf(res)).to.equal('The delegation has already expired');
  });

  it('answers 429 once one address has posted as many revocations as a node takes in a minute', async function () {
    this.timeout(60000);
    const answers = [];
    for (let i = 0; i < BURST; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      answers.push(await postRevocation(env.clients[B], revocation));
    }
    const refusedAt = answers.findIndex((res) => res.status === 429);
    expect(refusedAt, 'every post in the burst was taken').to.be.greaterThan(-1);
    expect(answers.slice(0, refusedAt).map((res) => messageOf(res)), 'the posts before the limit')
      .to.satisfy((messages) => messages.every((m) => m === 'Revocation already held'));
    const refused = answers[refusedAt];
    expect(messageOf(refused)).to.equal('This address has posted as many revocations as a node takes in a minute');
    expect(Number(refused.headers['retry-after'])).to.be.within(1, 60);
  });

  it('answers grants as not ready on a node back from down until it holds the log', async function () {
    this.timeout(180000);
    await cutOff(false);
    await releaseFluxos(env.clients[C].container);
    // A node that does not yet know its own address is not ready either; the canary
    // that this answer is about the log is C knowing it.
    await waitFor(async () => Boolean((await env.clients[C].getTestState('peers')).self), {
      timeout: 60000, interval: 1000, label: 'C knows its own address',
    });
    expect(await holdsRevocationLog(env.clients[C]), 'C holds the log while cut off').to.equal(false);
    const res = await ask(after_, C);
    expect(res.status).to.equal(503);
    expect(messageOf(res)).to.equal('Node is not yet ready to accept session grants');
  });

  it('refuses the revoked grant once it has synced the log from its peers', async function () {
    this.timeout(300000);
    const mark = env.clients[C].getLastEventId();
    await cutOff(true);
    await env.clients[C].waitForEvent(
      'ephemeralSync:streamComplete', (data) => data?.syncType === 'sessionrevocations' && !data.held, 240000, { afterId: mark },
    );
    const res = await ask(before_, C);
    expect(res.status).to.equal(401);
    expect(messageOf(res)).to.equal(REVOKED);
    expect(messageOf(await ask(after_, C)), 'a grant issued after the cutoff').to.equal(AUTHORISED);
    const heard = env.clients[C].getEventBuffer()
      .filter((e) => e.event === 'session:revocationRecorded' && recorded(revocation.line)(e.data) && e.data.via === 'gossip');
    expect(heard, 'C heard the revocation by gossip').to.deep.equal([]);
  });
});
