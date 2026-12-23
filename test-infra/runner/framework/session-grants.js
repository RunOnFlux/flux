/*
 * Grant-authenticated requests from a suite, made by flux-spec's own SessionClient: the
 * client the frontends send with.
 *
 * `sessionFor(ownerKey)` makes a session key K, has the owner's wallet key sign the grant
 * line naming K, and answers a session whose `request(client, method, path)` sends one
 * signed request to that node. Every request carries a fresh nonce and names its target:
 * the node's current address unless the caller names another. The exact request sent is
 * handed back as `sent`, so a suite can send it again (`resend`) or alter it before sending.
 *
 * `sessionGrantsConfig()` and `startSessionLog(clients, config)` put a fleet where a
 * release that switches grants on puts the network: the switch at the version floor, the
 * session log starting at a height above the chain, every node holding the empty log, then
 * the chain past that height.
 *
 * The owner key is a harness key fixture (`keys.js`). Its wallet signs the grant and any
 * revocation, delegation or approval; K signs only requests.
 */
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { io } from 'socket.io-client';
import { GRANT_LINE, buildLine } from '@runonflux/flux-spec';
import {
  SessionClient, approvalFor, buildApproval, buildDelegation, buildDelegationRevocation, buildGrant,
  buildGrantRevocation, newNonce, rawSessionSigner, signLine, signSessionRequest, walletFromWif,
} from '@runonflux/flux-spec-crypto';
import { controlFetch } from './control-fetch.js';
import { driveUntil, setHeight, stopTicker } from './daemon-control.js';
import { waitFor } from './wait.js';
import { harnessNow } from './harness-clock.js';
import chainStart from './chain-start.cjs';

const require = createRequire(import.meta.url);
const productConfig = require('../../../ZelBack/config/default.js');

// The network harness nodes run as (test-infra/fixtures/userconfig-template.js).
export const HARNESS_NETWORK = 'mainnet';

const HOUR_MS = 60 * 60 * 1000;
const GRANT_LIFETIME_CAP_MS = 24 * HOUR_MS;

// How far above the chain's start the session log starts: past every block the ticker
// makes while a fleet boots and peers, so every node holds the empty log before it.
const SESSION_LOG_OFFSET = 2000;

/**
 * The configuration a release switching grants on gives the fleet: grants accepted and app
 * neighbours in force from the version floor, the session log starting above the chain's start.
 * @param {object} [options]
 * @param {number} [options.initialHeight] - the fleet's chain start
 * @returns {{sessionGrantsFrom: string, appNeighboursFrom: string, sessionRevocationsFromHeight: number}}
 */
export function sessionGrantsConfig({ initialHeight = chainStart.DEFAULT_INITIAL_HEIGHT } = {}) {
  return {
    sessionGrantsFrom: productConfig.minimumFluxOSAllowedVersion,
    appNeighboursFrom: productConfig.minimumFluxOSAllowedVersion,
    sessionRevocationsFromHeight: initialHeight + SESSION_LOG_OFFSET,
  };
}

/**
 * A node's switch set above the version floor: a release that does not yet accept grants.
 * @returns {{sessionGrantsFrom: string}}
 */
export function grantsSwitchedOff() {
  const [major] = productConfig.minimumFluxOSAllowedVersion.split('.');
  return { sessionGrantsFrom: `${Number(major) + 1}.0.0` };
}

/**
 * Whether a node holds the session revocations stream.
 * @param {object} client - a node client
 * @returns {Promise<boolean>}
 */
export async function holdsRevocationLog(client) {
  const { completeStreams = [] } = await client.getTestState('orchestrator');
  return completeStreams.includes('sessionrevocations');
}

/**
 * Whether a node has processed a block at or above a height. Heights past the chain's
 * start are reached once, so the buffer since boot answers it.
 * @param {object} client
 * @param {number} height
 * @returns {boolean}
 */
function processed(client, height) {
  return client.getEventBuffer().some((e) => e.event === 'block:processed' && e.data.height >= height);
}

/**
 * Wait until every node holds the empty session log, stop the ticker, and take the chain
 * to the block before the log's first. A node takes the empty log at a block it
 * processes once it is confirmed and peered, so the ticker runs until every node has.
 * @param {object[]} clients - the nodes that must hold the log
 * @param {{sessionRevocationsFromHeight: number}} config - `sessionGrantsConfig()`
 * @returns {Promise<void>}
 */
export async function approachSessionLog(clients, { sessionRevocationsFromHeight }) {
  await waitFor(async () => (await Promise.all(clients.map(holdsRevocationLog))).every(Boolean), {
    timeout: 120000, interval: 2000, label: 'every node holds the empty session log',
  });
  await stopTicker();
  await setHeight(sessionRevocationsFromHeight - 1);
  await waitFor(() => clients.every((client) => processed(client, sessionRevocationsFromHeight - 1)), {
    timeout: 180000, interval: 1000, label: `every node processed block ${sessionRevocationsFromHeight - 1}`,
  });
}

/**
 * Drive the chain to the session log's first block, on every node named.
 * @param {object[]} clients
 * @param {{sessionRevocationsFromHeight: number}} config - `sessionGrantsConfig()`
 * @returns {Promise<void>}
 */
export async function enterSessionLog(clients, { sessionRevocationsFromHeight }) {
  await driveUntil(clients, () => clients.every((client) => processed(client, sessionRevocationsFromHeight)), {
    blocks: 3, label: `every node processed block ${sessionRevocationsFromHeight}`,
  });
}

/**
 * `approachSessionLog` then `enterSessionLog`: the fleet accepts grants once this resolves.
 * @param {object[]} clients
 * @param {{sessionRevocationsFromHeight: number}} config
 * @returns {Promise<void>}
 */
export async function startSessionLog(clients, config) {
  await approachSessionLog(clients, config);
  await enterSessionLog(clients, config);
}

/**
 * The address a node is listed under, in flux-spec's canonical form, for a client
 * following that node.
 * @param {{ip: string, port: number}} client
 * @returns {string}
 */
export function nodeTarget(client) {
  return `${client.ip}:${client.port}`;
}

async function readResponse(res) {
  const text = await res.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {
    // not JSON - keep the text
  }
  return { status: res.status, headers: Object.fromEntries(res.headers), data };
}

/**
 * Send a request as it was signed, unchanged or altered: a replay, a request sent to
 * another node, a body changed after signing.
 * @param {{url: string, init: object}} sent - a request's `sent`, or a copy of it
 * @returns {Promise<{status: number, headers: object, data: any}>}
 */
export async function resend({ url, init }) {
  return readResponse(await controlFetch(url, init));
}

/**
 * POST a signed revocation line to a node.
 * @param {object} client - the node
 * @param {{line: string, sig: string}} signed
 * @returns {Promise<{status: number, headers: object, data: any}>}
 */
export async function postRevocation(client, signed) {
  return resend({
    url: `${client.url}/session/revoke`,
    init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(signed) },
  });
}

/**
 * A multipart body as a browser sends files: each under its own name, as the upload
 * route reads them. Built through FormData, so its bytes are the ones fetch would send.
 * @param {Record<string, string|Uint8Array>} files - name to contents
 * @returns {Promise<{bytes: Uint8Array, contentType: string}>}
 */
export async function multipartBody(files) {
  const form = new FormData();
  for (const [name, contents] of Object.entries(files)) form.append(name, new Blob([contents]), name);
  const encoded = new Response(form);
  return { bytes: new Uint8Array(await encoded.arrayBuffer()), contentType: encoded.headers.get('content-type') };
}

/**
 * A socket.io connection to a node's namespace with a handshake payload, never
 * reconnecting, so each handshake is sent once.
 * @param {object} node - a node client
 * @param {string} namespace - e.g. '/applogs'
 * @param {object} auth - the handshake payload
 * @returns {{socket: object, connected: Promise<Error|null>, disconnected: Promise<string>}}
 *   `connected` settles with null on connect or the refusal, `disconnected` with the reason
 */
export function openSocket(node, namespace, auth) {
  const socket = io(`${node.url}${namespace}`, { transports: ['websocket'], reconnection: false, auth });
  const connected = new Promise((resolve) => {
    socket.once('connect', () => resolve(null));
    socket.once('connect_error', (error) => resolve(error));
  });
  const disconnected = new Promise((resolve) => { socket.once('disconnect', (reason) => resolve(reason)); });
  return { socket, connected, disconnected };
}

/** @returns {object} a session key no grant names */
export function strayKey() {
  return rawSessionSigner('Ed25519', new Uint8Array(randomBytes(32)));
}

function requestInit(method, body, headers) {
  const init = { method, headers: { ...headers } };
  if (body !== null && typeof body === 'object' && !(body instanceof Uint8Array)) {
    init.headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
    init.body = JSON.stringify(body);
  } else if (body !== null) {
    init.body = body;
  }
  return init;
}

const bodyBytes = (body) => (typeof body === 'string' ? new TextEncoder().encode(body) : body ?? undefined);

/**
 * A session for an owner key: K generated here, the grant signed by the owner's wallet.
 * @param {{wif: string, zelid: string, label?: string}} ownerKey - a keys.js fixture
 * @param {object} [options]
 * @param {string} [options.network]
 * @param {number} [options.lifetimeMs] - past the protocol's cap, the line is built without its builder
 * @param {number} [options.issued] - the grant's `issued`, ms; now by default
 * @param {{wif: string}} [options.signedBy] - the wallet that signs the grant; the owner's by default
 * @returns {object} the session
 */
export function sessionFor(ownerKey, {
  network = HARNESS_NETWORK, lifetimeMs = HOUR_MS, issued = harnessNow(), signedBy = ownerKey,
} = {}) {
  const wallet = walletFromWif(ownerKey.wif);
  if (wallet.address !== ownerKey.zelid) {
    throw new Error(`key fixture ${ownerKey.label}: its wif is ${wallet.address}, its zelid ${ownerKey.zelid}`);
  }
  const signer = strayKey();
  const expires = issued + lifetimeMs;
  const grant = lifetimeMs > GRANT_LIFETIME_CAP_MS
    ? buildLine(GRANT_LINE, {
      network, fluxid: ownerKey.zelid, key: signer.keyid, issued, expires,
    })
    : buildGrant({
      network, fluxid: ownerKey.zelid, keyid: signer.keyid, lifetimeMs, now: issued,
    }).line;
  const sig = signLine(grant, walletFromWif(signedBy.wif));

  return {
    fluxid: ownerKey.zelid,
    keyid: signer.keyid,
    grant,
    sig,
    issued,
    expires,

    /**
     * One signed request to a node.
     * @param {{ip: string, port: number, url: string}} node - a node client
     * @param {string} method
     * @param {string} path - path and query
     * @param {object} [opts]
     * @param {object|string|Uint8Array|null} [opts.body] - an object is sent as JSON
     * @param {object} [opts.headers]
     * @param {string} [opts.target] - the node the request names; the receiving node's own address by default
     * @param {number} [opts.clockOffsetMs] - the request's `created` this far from now
     * @param {object} [opts.forgedBy] - a key other than K signs the request, which presents K as its key
     * @param {object} [opts.delegation] - a delegation credential (`delegation().credential`)
     * @param {object} [opts.approval] - the approval parameters for this node (`approval(...)(node)`)
     * @returns {Promise<{status: number, headers: object, data: any, sent: {url: string, init: object}}>}
     */
    async request(node, method, path, {
      body = null, headers = {}, target = nodeTarget(node), clockOffsetMs = 0, forgedBy = null, delegation, approval,
    } = {}) {
      const init = requestInit(method, body, headers);
      const url = `${node.url}${path}`;
      if (forgedBy) {
        const signed = await signSessionRequest(
          {
            method, target: path, body: bodyBytes(init.body), fluxTarget: target,
          },
          {
            signer: { ...signer, sign: forgedBy.sign },
            created: Math.floor((harnessNow() + clockOffsetMs) / 1000),
            nonce: newNonce(),
            credential: { grant, sig },
          },
        );
        const sent = { url, init: { ...init, headers: new Headers({ ...init.headers, ...signed }) } };
        return { ...(await resend(sent)), sent };
      }
      let sent = null;
      const client = new SessionClient({
        signer,
        grant,
        sig,
        now: () => harnessNow() + clockOffsetMs,
        fetch: async (signedUrl, signedInit) => {
          sent = { url: signedUrl, init: { ...signedInit, headers: new Headers(signedInit.headers) } };
          return controlFetch(signedUrl, signedInit);
        },
      });
      const res = await client.fetch(url, init, { target, delegation, approval });
      return { ...(await readResponse(res)), sent };
    },

    /**
     * A request signed as `request` signs it, and not sent.
     * @param {object} node
     * @param {string} method
     * @param {string} path
     * @param {object} [opts] - as `request`
     * @returns {Promise<{url: string, init: object}>} what `request` would have sent
     */
    async prepare(node, method, path, { body = null, headers = {}, target = nodeTarget(node) } = {}) {
      let sent = null;
      const client = new SessionClient({
        signer,
        grant,
        sig,
        fetch: async (signedUrl, signedInit) => {
          sent = { url: signedUrl, init: { ...signedInit, headers: new Headers(signedInit.headers) } };
          return new Response(null, { status: 204 });
        },
      });
      await client.fetch(`${node.url}${path}`, requestInit(method, body, headers), { target });
      return sent;
    },

    /**
     * The socket.io handshake `auth` payload for a namespace on a node.
     * @param {object} node - a node client
     * @param {string} namespace - e.g. '/applogs'
     * @param {{delegation?: object}} [options] - a delegation credential (`delegation().credential`)
     * @returns {Promise<object>}
     */
    async socketAuth(node, namespace, { delegation } = {}) {
      const client = new SessionClient({ signer, grant, sig });
      return client.socketAuth(namespace, { target: nodeTarget(node), delegation });
    },

    /**
     * A signed download URL for a node.
     * @param {object} node - a node client
     * @param {string} path - path and query
     * @returns {Promise<string>} the full URL
     */
    async signedUrl(node, path) {
      const client = new SessionClient({ signer, grant, sig });
      return `${node.url}${await client.signedUrl(path, { target: nodeTarget(node) })}`;
    },

    /**
     * "Log out everywhere": a revocation of every grant this Flux ID issued before `before`.
     * @param {{before?: number, signedBy?: {wif: string}}} [options] - signed by the owner's wallet by default
     * @returns {{line: string, sig: string}}
     */
    revocation({ before = harnessNow(), signedBy: revoker = ownerKey } = {}) {
      const line = buildGrantRevocation({ network, fluxid: ownerKey.zelid, now: before });
      return { line, sig: signLine(line, walletFromWif(revoker.wif)) };
    },

    /**
     * A delegation by this session's owner, and its revocation.
     * @param {{to: string, app: string, scopes: string[], lifetimeMs?: number, issued?: number}} options -
     *   `issued` (ms) is now by default; an earlier one makes a delegation that has expired, or
     *   one issued before the session log started
     * @returns {{credential: {delegation: string, 'delegation-sig': string}, revocation: {line: string, sig: string}}}
     */
    delegation({
      to, app, scopes, lifetimeMs = HOUR_MS, issued = harnessNow(),
    }) {
      const built = buildDelegation({
        network, fluxid: ownerKey.zelid, to, app, scopes, lifetimeMs, now: issued,
      });
      return {
        credential: { delegation: built.line, 'delegation-sig': signLine(built.line, wallet) },
        // Dated when it is read, as a website signs a revocation when the owner asks.
        get revocation() {
          const line = buildDelegationRevocation({
            network, fluxid: ownerKey.zelid, id: built.id, expires: built.expires, now: harnessNow(),
          });
          return { line, sig: signLine(line, wallet) };
        },
      };
    },

    /**
     * A team approval by this session's owner for one request on a set of nodes.
     * @param {{method: string, path: string, body?: object|string|null, nodes: object[]}} options
     * @returns {(node: object) => {approval: string, 'approval-sig': string, proof: string}}
     *   the Authorization parameters for each node it names
     */
    approval({
      method, path, body = null, nodes,
    }) {
      const init = requestInit(method, body, {});
      const built = buildApproval({
        network,
        fluxid: ownerKey.zelid,
        keyid: signer.keyid,
        method,
        target: path,
        body: bodyBytes(init.body),
        targets: nodes.map(nodeTarget),
      });
      const approvalSig = signLine(built.line, wallet);
      return (node) => approvalFor(built, approvalSig, nodeTarget(node));
    },
  };
}
