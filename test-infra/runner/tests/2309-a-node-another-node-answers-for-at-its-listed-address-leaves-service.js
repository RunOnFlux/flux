// weight: heavy
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { setNodeAddress } from '../framework/daemon-control.js';
import { moveNodeAddress, restartFluxos } from '../framework/container.js';
import { assertNoEvent, waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// The network reaches a node only at the address the node list holds for it. Two
// nodes behind one router with their forwards crossed are each listed at the
// other's address: the chain, fluxd and benchmark all name it, and everything
// sent to one reaches the other. Each passes every check it makes of itself,
// because it reaches the internet from the address it really has.
//
// The fault is made the way it occurs: the chain lists A at B's address and B at
// A's, and each boots believing the address it is listed at. Nothing on the
// network is redirected; the listing alone is wrong.
//
// What the node does about it is the product under test, end to end: the apps
// port check asking a peer to test it at its listed address with a challenge,
// the peer testing there only because the list holds the signer there, another
// node's signature coming back, the verdict from two peers on distinct
// addresses, the placement hold, and - the node holding no app - the DOS at
// once. Then the node moved to an address and confirmed there, and the hold and
// DOS this check set lifted by a peer finding it at its listed address.
//
// The window before an app is handed back, and the hand-back itself, are the
// staging every unfit node goes through (evacuationStaging); 2311 covers them
// for this reason.

const A = 1;
const B = 2;
const HONEST = [3, 4];

// The availability check's waits, compressed: a pass every few seconds, each
// to a random peer.
const APPS_PORT_CHECK = {
  timeoutsMs: {
    default: 8000, error: 5000, failure: 1000, dos: 300000, appError: 5000,
  },
  thresholds: { dos: 100, portsHighEdge: 3, portsLowEdge: 1 },
};
// A finding counts for two check intervals: long enough for two passes to two
// peers to land inside it.
const LISTED_ADDRESS_CHECK_INTERVAL_MS = 30000;

const DOS_PREFIX = 'Another Flux node answers at the address the node list holds for this node';

describe('a node another node answers for at its listed address', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const addr = (i) => `${env.clients[i].ip}:16127`;
  // fluxd names an address on the default API port without its port.
  const withPort = (address) => (address && !address.includes(':') ? `${address}:16127` : address);
  const statusAddresses = async () => (await Promise.all([A, B].map((i) => env.clients[i].get('/daemon/getfluxnodestatus'))))
    .map((status) => withPort(status.data?.ip));
  const decided = (i, verdict, options) => env.clients[i].waitForEvent(
    'listedAddress:decided',
    (d) => d.verdict === verdict,
    240000,
    options,
  );
  const dos = async (i) => (await env.clients[i].getDOSState()).data;

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 5,
      configOverrides: {
        fluxapps: {
          appsPortCheck: APPS_PORT_CHECK,
          listedAddressCheckIntervalMs: LISTED_ADDRESS_CHECK_INTERVAL_MS,
          // Never served here: this suite holds no app on the nodes it stages out.
          listedAddressSettleMs: 60 * 60 * 1000,
        },
      },
    });
    await bootAndPeer(env);
  });

  afterTeardown(async function () {
    this.timeout(120000);
    await env?.teardown();
  });

  it('finds every node at the address it is listed at', async function () {
    this.timeout(300000);
    // The canary for everything below: the check runs on this fleet, peers test
    // nodes at their listed addresses, and a node recognises its own answer.
    await Promise.all([A, B, ...HONEST].map((i) => decided(i, 'reachesThisNode')));
  });

  describe('two nodes each listed at the other\'s address', () => {
    let anchors;
    let honestAnchors;

    before(async function () {
      this.timeout(300000);
      anchors = [A, B].map((i) => env.clients[i].getLastEventId());
      honestAnchors = HONEST.map((i) => env.clients[i].getLastEventId());
      await setNodeAddress(env.clients[A].ip, addr(B));
      await setNodeAddress(env.clients[B].ip, addr(A));
      // Listed there from the next block; each then starts believing it.
      await waitFor(async () => {
        const [a, b] = await statusAddresses();
        return a === addr(B) && b === addr(A);
      }, { timeout: 120000, interval: 2000, label: 'the chain listing each at the other\'s address' });
      await Promise.all([A, B].map((i) => restartFluxos(env.clients[i].container)));
    });

    it('has two peers on distinct addresses find the other node at the listed address', async function () {
      this.timeout(300000);
      const event = await decided(A, 'answeredByAnother', { afterId: anchors[0] });

      expect(event.data.listed).to.equal(addr(B));
      expect(event.data.answeredAs, 'the node that answered is not the one listed where B lives').to.deep.equal([addr(A)]);
      expect(new Set(event.data.peers).size).to.be.at.least(2);
      expect(event.data.peers, 'a node counted itself').to.not.include(env.clients[A].ip);
    });

    it('stops the node taking new apps', async function () {
      this.timeout(120000);
      const hold = await env.clients[A].waitForEvent('placementHold:set', (d) => d.owner === 'listedAddress', 60000, { afterId: anchors[0] });

      expect(hold.data.reason).to.include('another Flux node answers');
    });

    it('takes a node holding no app out of service at once, saying why', async function () {
      this.timeout(120000);
      await waitFor(async () => (await dos(A)).dosMessage?.includes(DOS_PREFIX), {
        timeout: 90000, interval: 2000, label: 'node A out of service for its listed address',
      });

      expect((await dos(A)).dosState).to.be.at.least(100);
    });

    it('does the same to the node on the other side of the crossed forwards', async function () {
      this.timeout(300000);
      const event = await decided(B, 'answeredByAnother', { afterId: anchors[1] });

      expect(event.data.listed).to.equal(addr(A));
      expect(event.data.answeredAs).to.deep.equal([addr(B)]);
    });

    it('leaves every node found at its listed address alone', async function () {
      this.timeout(300000);
      // Canary: each honest node's own check ran and found itself in this window.
      await Promise.all(HONEST.map((i, k) => decided(i, 'reachesThisNode', { afterId: honestAnchors[k] })));
      await Promise.all(HONEST.map((i, k) => assertNoEvent(
        env.clients[i],
        'placementHold:set',
        (d) => d.owner === 'listedAddress',
        5000,
        { afterId: honestAnchors[k] },
      )));
      const states = await Promise.all(HONEST.map(dos));
      states.forEach((state, k) => expect(state.dosMessage ?? '', `node ${HONEST[k]}`).to.not.include(DOS_PREFIX));
    });

    describe('the node confirmed at an address that reaches it', () => {
      let restored;
      let freshIp;

      before(async function () {
        this.timeout(300000);
        restored = env.clients[A].getLastEventId();
        // A fresh address, not the one the node left: a node takes a report of an
        // address it moved away from as lagging its move. The node moves there and
        // is confirmed there, as an operator putting it right does.
        freshIp = env.clients[A].ip.replace(/\.\d+$/, '.241');
        const listedKey = env.clients[A].ip;
        await moveNodeAddress(env.clients[A].container, freshIp, listedKey);
        await env.clients[A].followTo(freshIp);
        await setNodeAddress(listedKey, `${freshIp}:16127`);
        await waitFor(async () => {
          const status = await env.clients[A].get('/daemon/getfluxnodestatus');
          return withPort(status.data?.ip) === `${freshIp}:16127`;
        }, { timeout: 120000, interval: 2000, label: 'the chain listing node A where it now is' });
      });

      it('lifts the hold once a peer finds the node at its listed address', async function () {
        this.timeout(420000);
        const reached = await decided(A, 'reachesThisNode', { afterId: restored });
        const cleared = await env.clients[A].waitForEvent('placementHold:cleared', (d) => d.owner === 'listedAddress', 60000, { afterId: restored });

        expect(reached.data.listed).to.equal(`${freshIp}:16127`);
        expect(cleared.data.reason).to.include('another Flux node answers');
      });

      it('lifts the DOS it set', async function () {
        this.timeout(120000);
        // The node changed address twice inside the IP-change window, which holds
        // it out of service on its own account; what is asserted is that this
        // check no longer does.
        await waitFor(async () => !(await dos(A)).dosMessage?.includes(DOS_PREFIX), {
          timeout: 60000, interval: 2000, label: 'node A no longer out of service for its listed address',
        });
      });
    });
  });
});
