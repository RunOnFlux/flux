/*
 * A node whose fluxd decides its address leaves the confirmation of a move to fluxd:
 * it moves with its API port, and the chain lists it there, with FluxOS asking for no
 * confirmation. A fluxd that confirms the node reads a confirmation it did not sign as
 * another daemon holding the node and stands by, so FluxOS sending one would stop it.
 *
 * The daemon stub stands in for fluxd: it decides the node's address, and its
 * confirmation each block carries the port the proxy serves, as fluxd reads it from
 * FluxOS's port file. fluxd's confirmation stays unmined for a minute of blocks, as a
 * confirmation can wait, so FluxOS holds the new port while the chain lists the old one:
 * the state in which a FluxOS that confirmed would ask. A second node, whose fluxd decides
 * none, moves the same way and asks for its confirmation: the canary that a move here is
 * one FluxOS would confirm.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { getJournal, holdConfirmation, setDecidedAddress } from '../framework/daemon-control.js';
import { listedAddressOf, moveProxiedApiPort, ownAddressOf } from '../framework/node-address.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { dbClient } from '../framework/db-client.js';
import { PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS } from '../framework/coupled-knobs.js';

const DECIDED = 1;
const UNDECIDED = 2;
const OBSERVER = 3;
const AWAY_PORT = 16197;
// Blocks fluxd's confirmation of the move stays unmined: a minute of the harness's 5 s blocks.
const UNMINED_BLOCKS = 12;

describe('a node whose fluxd decides its address and moves its port', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const node = (i) => env.clients[i];
  const at = (i, port) => `${node(i).ip}:${port}`;
  const confirmationsAsked = async (i) => (await getJournal({ method: 'createconfirmationtransaction', sourceIp: node(i).ip })).total;

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this, nodes: 4, proxiedNodes: [DECIDED, UNDECIDED], confirmationIntervalBlocks: PRODUCTION_CONFIRMATION_INTERVAL_BLOCKS,
    });
    await setDecidedAddress(node(DECIDED).ip, node(DECIDED).ip);
    await bootAndPeer(env);
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('moves with its port, and the chain lists it there, with FluxOS asking for no confirmation', async function () {
    this.timeout(400000);
    const asked = { decided: await confirmationsAsked(DECIDED), undecided: await confirmationsAsked(UNDECIDED) };

    await holdConfirmation(node(DECIDED).ip, UNMINED_BLOCKS);
    await moveProxiedApiPort(env, DECIDED, AWAY_PORT);
    await moveProxiedApiPort(env, UNDECIDED, AWAY_PORT);

    await waitFor(async () => (await dbClient(DECIDED + 1).ownAddressRecord())?.socketAddress === at(DECIDED, AWAY_PORT), {
      timeout: 60000, interval: 2000, label: 'the node holds the port it moved to',
    });
    expect(await listedAddressOf(node(OBSERVER), node(DECIDED).ip), 'fixture: fluxd\'s confirmation unmined while the node holds the new port')
      .to.not.equal(at(DECIDED, AWAY_PORT));

    await Promise.all([DECIDED, UNDECIDED].map((i) => waitFor(
      async () => (await ownAddressOf(node(i))) === at(i, AWAY_PORT)
        && (await listedAddressOf(node(OBSERVER), node(i).ip)) === at(i, AWAY_PORT),
      { timeout: 240000, interval: 5000, label: `node ${i} holds and is listed at the port it moved to` },
    )));
    expect(await confirmationsAsked(UNDECIDED), 'the canary: FluxOS confirms where fluxd decides no address').to.be.greaterThan(asked.undecided);
    expect(await confirmationsAsked(DECIDED)).to.equal(asked.decided);
  });
});
