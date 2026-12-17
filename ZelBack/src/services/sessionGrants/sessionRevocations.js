const config = require('config');
const log = require('../../lib/log');
const messageHelper = require('../messageHelper');
const fluxCommunicationMessagesSender = require('../fluxCommunicationMessagesSender');
const { DELEGATION_REVOKE_LINE, GRANT_REVOKE_LINE, SESSION_LIMITS } = require('@runonflux/flux-spec');
const { verifyDelegationRevocation, verifyGrantRevocation } = require('@runonflux/flux-spec-backend');
const sessionStores = require('./sessionStores');
const sessionLog = require('./sessionLog');
const sessionSockets = require('./sessionSockets');
const fluxEventBus = require('../utils/fluxEventBus');
const globalState = require('../utils/globalState');

/**
 * Session revocations: a wallet-signed line that ends every grant a Flux ID issued
 * before a cutoff ("log out everywhere"), or one delegation an owner signed.
 *
 * A revocation reaches every node by gossip (`fluxsessionrevoke`), from the node a
 * website posted it to (POST /session/revoke). A node records and relays one
 * whether or not its own switch admits grants, so a revocation crosses nodes
 * still running with grants off; only accepting grants waits for the switch.
 * Recording one closes the open connections it covers (sessionSockets). A recorded
 * revocation is relayed as soon as it is stored: what it changes on this node
 * (onDelegationRevoked) runs after, and nothing waits for it.
 */

const GOSSIP_TYPE = 'fluxsessionrevoke';

// Called with a delegation's owner, id and the date it was revoked, ms, each time a
// revocation of it becomes the one this node holds. Not awaited: recording returns, and the
// revocation is relayed, without waiting for it.
let onDelegationRevoked = null;

/**
 * Set what is called when a delegation revocation is recorded.
 * @param {function(string, string, number): (void|Promise<void>)} callback
 * @returns {void}
 */
function setOnDelegationRevoked(callback) {
  onDelegationRevoked = callback;
}

/**
 * Verify a revocation and record it.
 *
 * One that can no longer end anything is refused: a cutoff older than the longest
 * a grant lasts, since every grant issued before it has expired, and a delegation
 * that has expired. A row ends when its revocation stops mattering, so a refused
 * one is never recorded again after its row is gone, nor relayed again.
 * @param {{line: string, sig: string}} signed
 * @param {{via?: 'route'|'gossip'|'sync'}} [options] - how it reached this node: one
 *   posted to it is dated within the session window of its clock; one a peer gossips
 *   or serves from its log is judged by its own dates
 * @returns {Promise<{outcome: 'recorded'|'held'}|{outcome: 'refused', message: string}>}
 *   `recorded` when it is new to this node and is relayed, `held` when this node
 *   already holds it or a later cutoff
 */
async function recordRevocation(signed, { via = 'route' } = {}) {
  const { line, sig } = signed ?? {};
  if (typeof line !== 'string' || typeof sig !== 'string') return { outcome: 'refused', message: 'A revocation is a line and its signature' };
  if (await sessionLog.logStart() === null) return { outcome: 'refused', message: 'The session log has not started on this network' };
  const options = { network: config.network, now: Date.now(), catchingUp: via !== 'route' };
  if (line.startsWith(`${GRANT_REVOKE_LINE} `)) {
    const result = await verifyGrantRevocation(line, sig, options);
    if (!result.ok) return { outcome: 'refused', message: result.message };
    if (result.before <= options.now - SESSION_LIMITS.grantLifetime) {
      return { outcome: 'refused', message: 'Every grant issued before this cutoff has expired' };
    }
    const recorded = await sessionStores.recordGrantRevocation(result.fluxid, result.before, { line, sig });
    if (recorded) {
      sessionSockets.closeRevokedGrants(result.fluxid, result.before);
      fluxEventBus.publish('session:revocationRecorded', { line, via });
    }
    return { outcome: recorded ? 'recorded' : 'held' };
  }
  if (line.startsWith(`${DELEGATION_REVOKE_LINE} `)) {
    const result = await verifyDelegationRevocation(line, sig, options);
    if (!result.ok) return { outcome: 'refused', message: result.message };
    if (result.expires <= options.now) return { outcome: 'refused', message: 'The delegation has already expired' };
    const recorded = await sessionStores.recordDelegationRevocation(result.owner, result.id, result.expires, result.issued, { line, sig });
    if (recorded) {
      sessionSockets.closeRevokedDelegation(result.owner, result.id);
      fluxEventBus.publish('session:revocationRecorded', { line, via });
      if (onDelegationRevoked) {
        Promise.resolve()
          .then(() => onDelegationRevoked(result.owner, result.id, result.issued))
          .catch((error) => log.error(`sessionRevocations - what a revoked delegation changes here failed: ${error.message}`));
      }
    }
    return { outcome: recorded ? 'recorded' : 'held' };
  }
  return { outcome: 'refused', message: 'Not a revocation line' };
}

/**
 * The gossip message carrying a revocation.
 * @param {{line: string, sig: string}} signed
 * @returns {{type: string, version: number, line: string, sig: string, broadcastedAt: number}}
 */
function revocationMessage({ line, sig }) {
  return {
    type: GOSSIP_TYPE, version: 1, line, sig, broadcastedAt: Date.now(),
  };
}

/**
 * POST /session/revoke, body `{line, sig}`: verify, record, and broadcast to every peer.
 *
 * The line carries its own wallet signature, so the route needs no caller and a
 * repeat is harmless.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function postRevocation(req, res) {
  try {
    const signed = { line: req.body?.line, sig: req.body?.sig };
    const result = await recordRevocation(signed);
    if (result.outcome === 'refused') {
      res.status(400).json(messageHelper.createErrorMessage(result.message, 'BadRequest', 400));
      return;
    }
    if (result.outcome === 'recorded') await fluxCommunicationMessagesSender.broadcastMessageToAll(revocationMessage(signed));
    res.json(messageHelper.createSuccessMessage(result.outcome === 'recorded' ? 'Revocation recorded and broadcast' : 'Revocation already held'));
  } catch (error) {
    log.error(error);
    res.status(503).json(messageHelper.createErrorMessage('Node could not record the revocation', 'ServiceUnavailable', 503));
  }
}

/**
 * GET /session/revocation/:fluxid: the latest grant revocation this node holds for a
 * Flux ID, `{line, sig}`, or null.
 *
 * A service that accepts grants reads a Flux ID's cutoff here. The line carries the
 * wallet's own signature, so the service verifies it rather than trusting the node.
 * A node still taking revocations from its peers answers 503, so the caller asks
 * another node.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function getGrantRevocation(req, res) {
  try {
    if (!globalState.isSyncStreamComplete('sessionrevocations')) {
      res.status(503).json(messageHelper.createErrorMessage('This node does not yet hold every session revocation', 'ServiceUnavailable', 503));
      return;
    }
    res.json(messageHelper.createDataMessage(await sessionStores.grantRevocation(req.params.fluxid)));
  } catch (error) {
    log.error(error);
    res.status(503).json(messageHelper.createErrorMessage('Node could not read the revocation', 'ServiceUnavailable', 503));
  }
}

module.exports = {
  setOnDelegationRevoked,
  GOSSIP_TYPE,
  getGrantRevocation,
  postRevocation,
  recordRevocation,
  revocationMessage,
};
