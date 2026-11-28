const config = require('config');
const log = require('../../lib/log');
const messageHelper = require('../messageHelper');
const serviceHelper = require('../serviceHelper');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const { normalizeSocketAddress } = require('../utils/socketAddressUtils');
const verificationHelperUtils = require('../verificationHelperUtils');
const { getSpec } = require('../utils/specLibs');
const sessionStores = require('./sessionStores');
const sessionLog = require('./sessionLog');
const { SessionCaller, sameIdentity } = require('./sessionCaller');

/**
 * The route guard for grant-authenticated requests.
 *
 * A request carrying a session grant (`Authorization: FluxGrant …`, or on a
 * route that admits one, a signed URL) is verified here before the route runs:
 * the grant and its wallet signature, the request's signature by the grant's
 * key, its time, its target (this node), the grant's lifetime and the
 * revocation cutoff this node holds, and for a team caller on a route that
 * changes something, a wallet-signed approval for this request on this node.
 * Its nonce, and an approval's id, are recorded before the route runs, so a
 * repeat is refused. The body the server read (requestBody) must be the one the
 * signature covers; a streamed body's signed digest is left as
 * `req.sessionContentDigest` for its route. The verified caller is attached as
 * `req.sessionCaller`; what it may do is the route's own privilege check
 * (`verifyPrivilege`).
 *
 * A request carrying no grant passes through untouched: its zelidauth header,
 * or nothing, is what the route's privilege check reads.
 *
 * Grants are accepted only once the network's version floor reaches
 * `sessionGrantsFrom`, once the network's session log has started (sessionLog),
 * and only once this node holds the revocations in force (`setRevocationsReady`).
 * A grant or delegation issued before the log starts is refused.
 */

let revocationsReady = false;

/**
 * Marks that this node holds every revocation in force, so a grant revoked
 * while it was away is refused. Until then every grant is refused as not ready.
 * @param {boolean} ready
 */
function setRevocationsReady(ready) {
  revocationsReady = Boolean(ready);
}

/** @returns {boolean} whether the network's version floor admits session grants */
function grantsSwitchedOn() {
  return serviceHelper.semverAtLeast(config.minimumFluxOSAllowedVersion, config.sessionGrantsFrom);
}

/** @returns {string[]} the flux team's Flux IDs */
function teamFluxIds() {
  return [config.fluxTeamFluxID, ...verificationHelperUtils.fluxSupportTeamZelids()].filter(Boolean);
}

const AUTH_SCHEME = /^\s*fluxgrant\s/i;

/**
 * Whether a request presents a session grant, and in which form.
 * @param {import('express').Request} req
 * @param {object} route a route table entry
 * @returns {'header'|'url'|null}
 */
function grantForm(req, route) {
  if (AUTH_SCHEME.test(req.headers.authorization || '')) return 'header';
  if (route.auth.signedUrl && /[?&]flux-grant=/.test(req.originalUrl || '')) return 'url';
  return null;
}

const STATUS_FOR = Object.freeze({ 'approval-required': 403 });

function refuse(res, status, message, name = 'Unauthorized') {
  res.status(status).json(messageHelper.createErrorMessage(message, name, status));
}

/**
 * Whether the grant a request carries is a team Flux ID's, read before the
 * request is verified so the verification knows whether to ask for an approval.
 * An unreadable credential answers false; the verification then refuses it.
 * @param {object} spec the flux-spec namespace
 * @param {import('express').Request} req
 * @param {'header'|'url'} form
 * @returns {boolean}
 */
function presentsTeamGrant(spec, req, form) {
  const credential = form === 'header'
    ? spec.parseAuthorization(req.headers.authorization)
    : spec.splitSignedUrl(req.originalUrl)?.credential;
  const grant = credential && spec.parseLine(credential.grant, spec.GRANT_LINE);
  return Boolean(grant) && teamFluxIds().some((id) => sameIdentity(id, grant.fields.fluxid));
}

/**
 * The guard for one route.
 * @param {object} route a route table entry
 * @returns {Function} express middleware
 */
function authenticateFor(route) {
  return async function authenticateSessionGrant(req, res, next) {
    const form = grantForm(req, route);
    if (!form) {
      next();
      return;
    }
    if (!grantsSwitchedOn()) {
      refuse(res, 401, `Session grants are accepted from FluxOS ${config.sessionGrantsFrom} as the network's minimum version`);
      return;
    }
    const ownTarget = normalizeSocketAddress(fluxNetworkHelper.getKnownLocalSocketAddress());
    const issuedFrom = await sessionLog.logStart().catch(() => null);
    if (!revocationsReady || !ownTarget || issuedFrom === null) {
      res.setHeader('Retry-After', '30');
      refuse(res, 503, 'Node is not yet ready to accept session grants', 'ServiceUnavailable');
      return;
    }
    try {
      const spec = await getSpec();
      const result = await spec.verifySessionRequest(
        { method: req.method, target: req.originalUrl, headers: req.headers },
        {
          now: Date.now(),
          network: config.network,
          ownTarget,
          form,
          teamIds: teamFluxIds(),
          revocationCutoff: sessionStores.revocationCutoff,
          issuedFrom,
          deferDelegation: true,
          requireApproval: route.auth.teamApproval && presentsTeamGrant(spec, req, form),
        },
      );
      if (!result.ok) {
        refuse(res, STATUS_FOR[result.reason] || 401, result.message);
        return;
      }
      if (!await sessionStores.recordNonce(result.replayKey, spec.SESSION_LIMITS.window)) {
        refuse(res, 401, 'This request has already been received');
        return;
      }
      if (result.approvalKey && !await sessionStores.recordApproval(result.approvalKey)) {
        refuse(res, 403, 'This approval has already been used on this node');
        return;
      }
      req.sessionCaller = new SessionCaller({
        fluxid: result.fluxid,
        team: result.team,
        scope: route.auth.scope ?? null,
        delegationCredential: result.delegationCredential ?? null,
      });
      if (req.bodyDigest) {
        if (!Buffer.from(req.bodyDigest).equals(Buffer.from(result.contentDigest))) {
          refuse(res, 401, 'The request body is not the one its signature covers');
          return;
        }
      } else {
        // A streamed body (an upload): the route checks it against this as it writes it.
        req.sessionContentDigest = result.contentDigest;
      }
      next();
    } catch (error) {
      log.error(error);
      refuse(res, 503, 'Node could not verify the session grant', 'ServiceUnavailable');
    }
  };
}

module.exports = {
  authenticateFor,
  grantsSwitchedOn,
  setRevocationsReady,
};
