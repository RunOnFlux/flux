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
 * The owner key is a harness key fixture (`keys.js`). Its wallet signs the grant and any
 * revocation; K signs only requests.
 */
import { randomBytes } from 'node:crypto';
import {
  SessionClient, buildGrant, buildGrantRevocation, rawSessionSigner, signLine, walletFromWif,
} from '@runonflux/flux-spec-crypto';
import { controlFetch } from './control-fetch.js';

// The network harness nodes run as (test-infra/fixtures/userconfig-template.js).
export const HARNESS_NETWORK = 'mainnet';

const HOUR_MS = 60 * 60 * 1000;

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
 * A session for an owner key: K generated here, the grant signed by the owner's wallet.
 * @param {{wif: string, zelid: string}} ownerKey - a keys.js fixture
 * @param {object} [options]
 * @param {string} [options.network]
 * @param {number} [options.lifetimeMs] - at most flux-spec's grant lifetime cap
 * @param {'Ed25519'|'P-256'} [options.crv]
 * @param {number} [options.issued] - the grant's `issued`, ms; now by default
 * @returns {object} the session
 */
export function sessionFor(ownerKey, {
  network = HARNESS_NETWORK, lifetimeMs = HOUR_MS, crv = 'Ed25519', issued = Date.now(),
} = {}) {
  const wallet = walletFromWif(ownerKey.wif);
  if (wallet.address !== ownerKey.zelid) {
    throw new Error(`key fixture ${ownerKey.label}: its wif is ${wallet.address}, its zelid ${ownerKey.zelid}`);
  }
  const signer = rawSessionSigner(crv, new Uint8Array(randomBytes(32)));
  const { line: grant, expires } = buildGrant({
    network, fluxid: ownerKey.zelid, keyid: signer.keyid, lifetimeMs, now: issued,
  });
  const sig = signLine(grant, wallet);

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
     * @returns {Promise<{status: number, headers: object, data: any, sent: {url: string, init: object}}>}
     */
    async request(node, method, path, { body = null, headers = {}, target = nodeTarget(node) } = {}) {
      const init = { method, headers: { ...headers } };
      if (body !== null && typeof body === 'object' && !(body instanceof Uint8Array)) {
        init.headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
        init.body = JSON.stringify(body);
      } else if (body !== null) {
        init.body = body;
      }
      let sent = null;
      const client = new SessionClient({
        signer,
        grant,
        sig,
        fetch: async (url, signedInit) => {
          sent = { url, init: { ...signedInit, headers: new Headers(signedInit.headers) } };
          return controlFetch(url, signedInit);
        },
      });
      const res = await client.fetch(`${node.url}${path}`, init, { target });
      return { ...(await readResponse(res)), sent };
    },

    /**
     * "Log out everywhere": the owner's wallet signs a revocation of every grant this
     * Flux ID issued before `before`.
     * @param {{before?: number}} [options]
     * @returns {{line: string, sig: string}}
     */
    revocation({ before = Date.now() } = {}) {
      const line = buildGrantRevocation({ network, fluxid: ownerKey.zelid, now: before });
      return { line, sig: signLine(line, wallet) };
    },
  };
}
