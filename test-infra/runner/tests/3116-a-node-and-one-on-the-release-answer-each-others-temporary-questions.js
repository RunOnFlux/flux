// upgrades-from: release
/*
 * While a fleet upgrades, a node on this tree and one on the release ask each other for missing
 * messages over temporary connections, and each is answered. The release knows neither the mark a
 * temporary connection carries nor the proof: asked, it holds the connection as a peer's; asking,
 * it opens one as a peer does, which this tree takes as any peer's.
 *
 * Eight nodes: each dials the three after it and is dialled by the three before, so each holds a
 * connection to every node but the one opposite, and that one is all its temporary round has to
 * ask (hashSyncMaxRounds 0: that round alone). NEW and OLD are opposite each other. No link is
 * dialled past the ring's (admissionLinkTarget 0).
 *
 * NEW never receives the message: it is withheld from it, and its payment block asks nobody
 * (ASK_NO_PEER). The release cannot be made to withhold one, so OLD is cut off from the fleet
 * while the message gossips and is paid, as a node offline then would be; no node holds an
 * unpromoted copy when it is joined again, so only its hash sync can bring it. Its own discovery
 * brings its peers back, as an offline node's does.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { nodeKey } from '../framework/keys.js';
import { buildAppSpec, registerAndConfirm } from '../framework/app-helper.js';
import { driveUntil, startTicker, stopTicker } from '../framework/daemon-control.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { ASK_NO_PEER, submitWithheld, payWithheld } from '../framework/missing-message.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));
const OLD = 2;
const NEW = 6;
// Dials the three after it, OLD not among them: its outbound floor is whole with OLD cut off.
const REGISTRAR = 4;
const NODES = 8;

describe('a node on this tree and one on the release', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const keyOf = (i) => `${env.clients[i].ip}:16127`;
  const rest = Array.from({ length: NODES }, (_, i) => i).filter((i) => i !== OLD);
  const connected = async (i, other) => {
    const { outbound, inbound } = await env.clients[i].getTestState('peers');
    return [...outbound, ...inbound].some((peer) => peer.ip === env.clients[other].ip);
  };

  before(async function () {
    this.timeout(1200000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      nodeImageTags: { [OLD]: BASE_TAG },
      tickerAutostart: false,
      nodeConfigOverrides: { [NEW]: ASK_NO_PEER },
      configOverrides: { fluxapps: { admissionLinkTarget: 0, hashSyncMaxRounds: 0 } },
    });
    await bootAndPeer(env);
    await stopTicker();
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('this tree\'s node is answered by the release\'s', async function () {
    this.timeout(600000);
    expect(await connected(NEW, OLD), 'fixture: the two hold no connection').to.equal(false);
    const hash = await submitWithheld(env, { name: `e2easksold${Date.now()}`, submitter: REGISTRAR, without: [NEW] });
    const marks = env.clients.map((client) => client.getLastEventId());
    await payWithheld(env, hash, { without: [NEW] });
    const rounds = () => env.clients[NEW].getEventBuffer().filter((e) => e.id > marks[NEW] && e.event === 'hashSync:ephemeralRound');
    await driveUntil(env.clients[NEW], () => rounds().length > 0, { blocks: 4, label: 'a temporary round' })
      .catch(() => waitFor(() => rounds().length > 0, { timeout: 60000, interval: 500, label: 'a temporary round' }));

    expect(rounds()[0].data.asked).to.deep.equal([keyOf(OLD)]);
    expect(rounds()[0].data).to.include({ requested: 1, unresolved: 0 });
    expect(await dbClient(NEW + 1).holdsPermanentMessage(hash)).to.equal(true);
  });

  it('the release\'s is answered by this tree\'s', async function () {
    this.timeout(900000);
    await env.partitionGroups([OLD], rest);
    await startTicker();
    const spec = buildAppSpec({ name: `e2eoldasks${Date.now()}`, instances: 1 });
    const registered = await registerAndConfirm(env.clients[REGISTRAR].url, nodeKey(REGISTRAR + 1), spec, rest.map((i) => env.clients[i]));
    expect(registered.status, JSON.stringify(registered)).to.equal('success');
    const { appHash: hash } = registered;
    await waitFor(async () => (await dbClient(OLD + 1).appHashRecord(hash))?.message === false, {
      timeout: 120000, interval: 1000, label: 'the release\'s node records the payment without its message',
    });
    await Promise.all(rest.map(async (i) => {
      await waitFor(() => dbClient(i + 1).holdsPermanentMessage(hash), { timeout: 60000, interval: 1000, label: `node ${i} stores the message` });
      await dbClient(i + 1).deleteTemporaryMessages(hash);
    }));
    expect(await dbClient(OLD + 1).pendingMessage(hash), 'fixture: the release\'s node holds no unpromoted copy').to.equal(null);

    const marks = env.clients.map((client) => client.getLastEventId());
    await env.healPartition([OLD], rest);
    await waitFor(() => dbClient(OLD + 1).holdsPermanentMessage(hash), { timeout: 420000, interval: 2000, label: 'the release\'s node stores the message' });

    const round = env.clients[OLD].getEventBuffer().find((e) => e.id > marks[OLD] && e.event === 'hashSync:ephemeralRound');
    expect(round, 'the message came some other way than a temporary round').to.not.equal(undefined);
    const oldIp = env.clients[OLD].ip;
    const answered = rest.filter((i) => round.data.asked.includes(keyOf(i)) && env.clients[i].getEventBuffer()
      .some((e) => e.id > marks[i] && e.event === 'hashRequest:responded' && e.data.peer.split(':')[0] === oldIp && e.data.found === 1));
    expect(answered, `nodes of this tree that answered; it asked ${round.data.asked}`).to.not.be.empty;
  });
});
