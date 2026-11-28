const config = require('config');
const { getSpec } = require('../utils/specLibs');
const sessionStores = require('./sessionStores');
const sessionLog = require('./sessionLog');
const { sameIdentity } = require('./sessionCaller');

/**
 * Whether a session caller may act on an app: as its owner, or through a
 * delegation from its owner within the scope of the route the request reached.
 *
 * @param {import('./sessionCaller').SessionCaller} caller
 * @param {string} appName
 * @param {string|null} owner - the app's current owner
 * @returns {Promise<boolean>}
 */
async function actsForOwner(caller, appName, owner) {
  if (!owner) return false;
  if (sameIdentity(caller.fluxid, owner)) return true;
  if (!caller.delegationCredential || !caller.scope) return false;
  const issuedFrom = await sessionLog.logStart();
  if (issuedFrom === null) return false;
  const { verifyDelegation } = await getSpec();
  const result = await verifyDelegation(caller.delegationCredential, caller.fluxid, {
    now: Date.now(),
    network: config.network,
    delegable: { app: appName, scope: caller.scope, owner },
    isDelegationRevoked: sessionStores.isDelegationRevoked,
    issuedFrom,
  });
  return result.ok;
}

module.exports = { actsForOwner };
