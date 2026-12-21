// A temporary connection to a node, dialled by the suite: the upgrade another node makes to ask
// one question, with a proof the suite signs, or none. The suite dials from the fleet's gateway,
// a routable address, as a stranger would.
import net from 'node:net';
import WebSocket from 'ws';
import { signBtcMessage } from '../auth.js';
import { nodeOutpoint } from './seed-helper.js';

const API_PORT = 16127;
export const EPHEMERAL_HEADER = 'x-flux-ephemeral';
export const PROOF_HEADER = 'x-flux-ephemeral-proof';

const encode = (proof) => Buffer.from(JSON.stringify(proof)).toString('base64url');

/**
 * The proof header a node with this key sends the node at `index`, as FluxOS builds it.
 * @param {number} index zero-based index of the node it is for
 * @param {{pubkey: string, privkey: string}} key
 * @param {object} [fields] fields that differ, signed as given
 * @returns {Promise<string>}
 */
export async function proofFor(index, key, fields = {}) {
  const body = {
    purpose: 'fluxnodeTemporaryQuestion', to: nodeOutpoint(index), at: Date.now(), pubKey: key.pubkey, ...fields,
  };
  return encode({ ...body, signature: await signBtcMessage(JSON.stringify(body), key.privkey) });
}

/**
 * The same proof with a signature over something else: a listed key named by one that does not hold it.
 */
export async function forgedProofFor(index, key) {
  const proof = JSON.parse(Buffer.from(await proofFor(index, key), 'base64url').toString());
  return encode({ ...proof, signature: await signBtcMessage('something else', key.privkey) });
}

/**
 * Dials a node's peer route as a temporary connection, and waits for its answer.
 * @param {object} client the node's client
 * @param {{proof?: string, path?: string}} [options]
 * @returns {Promise<{status: number, reason: string|null, ws: WebSocket|null, closed: () => (number|null)}>}
 *   `status` 101 when it opened; `closed` the code it was closed with since, or null
 */
export function dialTemporary(client, { proof, path = `/ws/flux/${API_PORT}` } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${client.ip}:${API_PORT}${path}`, {
      headers: { [EPHEMERAL_HEADER]: '1', ...(proof && { [PROOF_HEADER]: proof }) }, handshakeTimeout: 30000,
    });
    let code = null;
    ws.on('open', () => resolve({ status: 101, reason: null, ws, closed: () => code }));
    ws.on('close', (closedWith) => { code = closedWith; });
    ws.on('unexpected-response', (request, response) => {
      request.destroy();
      resolve({
        status: response.statusCode, reason: response.headers['x-flux-refusal'] ?? null, ws: null, closed: () => null,
      });
    });
    ws.on('error', reject);
  });
}

const upgradeText = (client, headers) => [
  `GET /ws/flux/${API_PORT} HTTP/1.1`, `Host: ${client.ip}`, 'Connection: Upgrade', 'Upgrade: websocket',
  'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
  ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`), '', '',
].join('\r\n');

/**
 * Sends an upgrade and resets the connection, `times` times at once, so the node is left judging
 * openers that are gone.
 */
export async function resetWhileJudged(client, proof, times) {
  await Promise.all(Array.from({ length: times }, () => new Promise((resolve) => {
    const socket = net.connect(API_PORT, client.ip);
    socket.on('error', () => {});
    socket.on('close', resolve);
    socket.on('connect', () => socket.write(
      upgradeText(client, { [EPHEMERAL_HEADER]: '1', [PROOF_HEADER]: proof }),
      () => setTimeout(() => socket.resetAndDestroy(), 1),
    ));
  })));
}

/**
 * Keeps `lanes` strangers dialling a node at once until stopped. Each sends its upgrade and then
 * nothing, and dials again when the node ends its connection.
 * @param {object} client
 * @param {{lanes: number, proof?: string}} options
 * @returns {{answers: Object<string, number>, stop: () => Promise<void>}} `answers`: how many
 *   dials were answered with each HTTP status
 */
export function flood(client, { lanes, proof }) {
  const answers = {};
  let stopped = false;
  const open = new Set();
  const dialOnce = () => new Promise((resolve) => {
    const socket = net.connect(API_PORT, client.ip);
    open.add(socket);
    let status = null;
    socket.on('data', (data) => {
      status ??= /^HTTP\/1\.1 (\d+)/.exec(data.toString('latin1'))?.[1] ?? null;
      if (status) answers[status] = (answers[status] ?? 0) + 1;
    });
    socket.on('error', () => {});
    socket.on('close', () => { open.delete(socket); resolve(); });
    socket.on('connect', () => socket.write(upgradeText(client, { [EPHEMERAL_HEADER]: '1', ...(proof && { [PROOF_HEADER]: proof }) })));
  });
  const running = Array.from({ length: lanes }, async () => {
    while (!stopped) await dialOnce(); // eslint-disable-line no-await-in-loop
  });
  return {
    answers,
    stop: async () => {
      stopped = true;
      open.forEach((socket) => socket.destroy());
      await Promise.all(running);
    },
  };
}
