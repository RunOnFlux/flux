const config = require('config');
const { DELEGATION_LINE, SESSION_LIMITS, parseLine } = require('@runonflux/flux-spec');
const { verifySocketConnect } = require('@runonflux/flux-spec-backend');
const log = require('../../lib/log');
const fluxEventBus = require('../utils/fluxEventBus');
const sessionStores = require('./sessionStores');
const { grantReadiness, teamFluxIds } = require('./sessionAuth');
const { SessionCaller, sameIdentity } = require('./sessionCaller');

/**
 * Grant-authenticated socket.io connections.
 *
 * A socket presents its grant once, in the handshake's `auth` payload: the grant,
 * its wallet signature, the session key, a delegation if one is used, and the key's
 * signature over a connect line naming this node and the namespace. The handshake
 * is verified and its nonce recorded before the connection exists, so a refused
 * credential never becomes one, and the connection then belongs to the grant's
 * Flux ID (`socket.data.sessionCaller`). Each event still checks that caller's
 * right to the app it names.
 *
 * A connection ends when its grant or delegation expires, and when this node
 * records a revocation that covers it: a grant revocation closes the Flux ID's
 * connections opened under grants issued before its cutoff, a delegation
 * revocation the connections using that delegation. A handshake is listed among
 * the open connections before the revocations are read for it, so a revocation
 * recorded at any point refuses it or closes it.
 *
 * A handshake carrying no grant connects as before, its events carrying zelidauth.
 */

// The grant-authenticated connections open on this node.
const open = new Set();

/**
 * @param {import('socket.io').Socket} socket
 * @param {{fluxid: string, issued: number, ends: number, delegation: object|null}} held
 * @returns {object} The entry, for untrack.
 */
function track(socket, held) {
  const entry = { socket, ...held };
  entry.timer = setTimeout(() => socket.disconnect(true), Math.max(0, held.ends - Date.now()));
  open.add(entry);
  socket.on('disconnect', () => untrack(entry));
  return entry;
}

/**
 * @param {object} entry From track.
 */
function untrack(entry) {
  clearTimeout(entry.timer);
  open.delete(entry);
}

/**
 * Whether this node holds a revocation that covers a connection: a grant cutoff after its
 * grant was issued, or a revocation of its delegation.
 * @param {{fluxid: string, issued: number, delegation: object|null}} held
 * @returns {Promise<boolean>}
 */
async function revoked({ fluxid, issued, delegation }) {
  const cutoff = await sessionStores.revocationCutoff(fluxid);
  if (cutoff !== null && issued < cutoff) return true;
  return Boolean(delegation) && sessionStores.isDelegationRevoked(delegation.fluxid, delegation.id);
}

/**
 * socket.io middleware for one namespace.
 * @param {'view'|'console'} scope - the delegation scope the namespace's events act within
 * @returns {Function} `(socket, next)`
 */
function authenticateSocket(scope) {
  return async function authenticateSocketGrant(socket, next) {
    const { auth } = socket.handshake;
    if (!auth || auth.grant === undefined) {
      next();
      return;
    }
    try {
      const readiness = await grantReadiness();
      if (!readiness.ready) {
        next(new Error(readiness.message));
        return;
      }
      const result = await verifySocketConnect(auth, socket.nsp.name, {
        now: Date.now(),
        network: config.network,
        ownTarget: readiness.ownTarget,
        teamIds: teamFluxIds(),
        revocationCutoff: sessionStores.revocationCutoff,
        issuedFrom: readiness.issuedFrom,
        deferDelegation: true,
      });
      if (!result.ok) {
        next(new Error(result.message));
        return;
      }
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.SOCKET_GRANT_BEFORE_LISTED, result.fluxid);
      if (!await sessionStores.recordNonce(result.replayKey, SESSION_LIMITS.window)) {
        next(new Error('This connection has already been made'));
        return;
      }
      const delegationCredential = result.delegationCredential ?? null;
      const delegation = delegationCredential ? parseLine(delegationCredential.delegation, DELEGATION_LINE)?.fields ?? null : null;
      const held = {
        fluxid: result.fluxid,
        issued: result.grant.issued,
        ends: Math.min(result.grant.expires, delegation?.expires ?? Infinity),
        delegation,
      };
      const entry = track(socket, held);
      if (await revoked(held).catch(() => true)) {
        untrack(entry);
        next(new Error('The session grant has been revoked'));
        return;
      }
      socket.data.sessionCaller = new SessionCaller({
        fluxid: result.fluxid, team: result.team, scope, delegationCredential,
      });
      next();
    } catch (error) {
      log.error(error);
      next(new Error('Node could not verify the session grant'));
    }
  };
}

/**
 * Close a Flux ID's connections opened under grants issued before a cutoff.
 * @param {string} fluxid
 * @param {number} before - ms
 */
function closeRevokedGrants(fluxid, before) {
  [...open].filter((entry) => sameIdentity(entry.fluxid, fluxid) && entry.issued < before)
    .forEach((entry) => entry.socket.disconnect(true));
}

/**
 * Close the connections using a delegation.
 * @param {string} owner - the delegation's owner
 * @param {string} id - the delegation's id
 */
function closeRevokedDelegation(owner, id) {
  [...open].filter((entry) => entry.delegation && sameIdentity(entry.delegation.fluxid, owner) && entry.delegation.id === id)
    .forEach((entry) => entry.socket.disconnect(true));
}

module.exports = {
  authenticateSocket,
  closeRevokedDelegation,
  closeRevokedGrants,
};
