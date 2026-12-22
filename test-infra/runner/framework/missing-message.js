// A paid app message some nodes of the fleet never received: withheld from them while it gossips,
// and not asked for by their payment block, as a node holding fewer peers than minHashSyncPeers
// asks nobody. The suite sets that floor past its fleet on those nodes (ASK_NO_PEER), so what is
// left to find the message is the hash sync under test.
import { appOwnerKey, nodeKey, fluxTeamKey } from './keys.js';
import {
  buildAppSpec, registerApp, signAppSpec, hashOfSigned,
} from './app-helper.js';
import { advanceBlock, queueAppTx } from './daemon-control.js';
import { relayedToFleet, liveIndices } from './fleet-chain.js';
import { dbClient } from './db-client.js';
import { waitFor } from './wait.js';
import { authenticate } from '../auth.js';

const API_PORT = 16127;

export const ASK_NO_PEER = { fluxapps: { minHashSyncPeers: 99 } };

/**
 * Submits a registration, withheld from `without`, and returns once every other node holds it.
 * @param {object} env
 * @param {{name: string, submitter: number, without: number[]}} options zero-based indices
 * @returns {Promise<string>} the message's hash
 */
export async function submitWithheld(env, { name, submitter, without }) {
  const owner = appOwnerKey();
  const spec = buildAppSpec({ name, ownerKey: owner, instances: 1 });
  const signed = await signAppSpec(spec, 'fluxappregister', owner);
  const hash = hashOfSigned(signed);
  await Promise.all(without.map((i) => env.clients[i].withholdMessage(hash)));
  const result = await registerApp(env.clients[submitter].url, nodeKey(submitter + 1), spec, 'fluxappregister', { ownerKey: owner, signed });
  if (result.status !== 'success') throw new Error(`submitWithheld: ${name} refused: ${JSON.stringify(result.data)}`);
  const holders = liveIndices(env).filter((i) => !without.includes(i));
  await waitFor(() => relayedToFleet(env, hash, { indices: holders }), { timeout: 60000, interval: 1000, label: `${name} relayed to nodes ${holders}` });
  return hash;
}

/**
 * Pays a withheld message in the next block, and returns once every node it was withheld from has
 * recorded the payment without it and every other node has stored it, holding no unpromoted copy.
 */
export async function payWithheld(env, hash, { without }) {
  const holders = liveIndices(env).filter((i) => !without.includes(i));
  const marks = env.clients.map((client) => client?.getLastEventId());
  await queueAppTx(hash);
  await advanceBlock();
  await Promise.all(without.map((i) => env.clients[i].waitForEvent('app:paidMessageNotHeld', (d) => d.hash === hash, 60000, { afterId: marks[i] })));
  await Promise.all(without.map((i) => env.clients[i].releaseMessage(hash)));
  await Promise.all(holders.map(async (i) => {
    await waitFor(() => dbClient(i + 1).holdsPermanentMessage(hash), { timeout: 120000, interval: 500, label: `node ${i} stores the message` });
    await dbClient(i + 1).deleteTemporaryMessages(hash);
  }));
  const wrong = [];
  for (const i of without) {
    // eslint-disable-next-line no-await-in-loop
    if (await dbClient(i + 1).holdsPermanentMessage(hash)) wrong.push(i);
  }
  if (wrong.length) throw new Error(`payWithheld: nodes ${wrong} hold a message withheld from them`);
}

/**
 * Ends every connection between two nodes. With no discovery to bring one back they stay parted.
 */
export async function partNodes(env, a, b) {
  const nodes = [[env.clients[a], env.clients[b]], [env.clients[b], env.clients[a]]];
  const connected = async ([client, other]) => {
    const { outbound, inbound } = await client.getTestState('peers');
    return [...outbound, ...inbound].some((peer) => peer.ip === other.ip);
  };
  await Promise.all(nodes.map(async ([client, other]) => {
    const { zelidauth } = await authenticate(client.url, fluxTeamKey());
    for (const path of ['removepeer', 'removeincomingpeer']) {
      // eslint-disable-next-line no-await-in-loop
      await fetch(`${client.url}/flux/${path}/${other.ip}:${API_PORT}`, { headers: { zelidauth } });
    }
  }));
  await waitFor(async () => !(await Promise.all(nodes.map(connected))).some(Boolean), {
    timeout: 30000, interval: 200, label: `nodes ${a} and ${b} hold no connection`,
  });
}

/**
 * What a node asked for by hash since its mark: one entry per request it was sent.
 * @returns {number} requests from `asker`
 */
export function requestsFrom(client, asker, afterId) {
  return client.getEventBuffer().filter((e) => e.id > afterId && e.event === 'hashRequest:received'
    && e.data.peer.split(':')[0] === asker.ip).length;
}

/** A hash no node holds a message for: paid, it is looked for and never found. */
export function neverHeld() {
  return Array.from({ length: 64 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
}
