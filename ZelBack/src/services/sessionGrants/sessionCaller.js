const serviceHelper = require('../serviceHelper');

/**
 * A caller whose grant-authenticated request the route guard has verified.
 *
 * Only the guard makes one, after verifying the request (sessionAuth). A handler
 * reaches it through `authOf(req)` and passes it to `verifyPrivilege`, which
 * decides what the caller may do with it; holding one says who the caller is,
 * never what they may touch.
 */
class SessionCaller {
  /**
   * @param {object} fields
   * @param {string} fields.fluxid - the Flux ID the grant is for
   * @param {boolean} fields.team - whether that Flux ID is a flux team Flux ID
   * @param {string|null} fields.scope - the delegation scope of the route the request reached, or null
   * @param {{delegation: string, 'delegation-sig': string}|null} fields.delegationCredential -
   *   a delegation the request carried, checked when a handler names the app
   */
  constructor({
    fluxid, team, scope = null, delegationCredential = null,
  }) {
    this.fluxid = fluxid;
    this.team = team;
    this.scope = scope;
    this.delegationCredential = delegationCredential;
    Object.freeze(this);
  }
}

/**
 * @param {*} value
 * @returns {boolean}
 */
function isSessionCaller(value) {
  return value instanceof SessionCaller;
}

/**
 * Whether two Flux IDs are one identity: an Ethereum address compared without
 * case, any other exactly.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function sameIdentity(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return a.startsWith('0x') && b.startsWith('0x') ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * The Flux ID a caller is: a session caller's, or the zelid its zelidauth header names.
 * The header's zelid is only claimed until a privilege check verifies it, so read this
 * after one has passed.
 * @param {SessionCaller|string|null} auth - `authOf(req)`
 * @returns {string|null}
 */
function callerFluxId(auth) {
  if (isSessionCaller(auth)) return auth.fluxid;
  return serviceHelper.ensureObject(auth)?.zelid || null;
}

module.exports = {
  SessionCaller, isSessionCaller, sameIdentity, callerFluxId,
};
