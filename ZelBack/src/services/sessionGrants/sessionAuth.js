const config = require('config');
const log = require('../../lib/log');
const messageHelper = require('../messageHelper');
const serviceHelper = require('../serviceHelper');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const { normalizeSocketAddress } = require('../utils/socketAddressUtils');
const verificationHelperUtils = require('../verificationHelperUtils');
const {
  GRANT_LINE, SESSION_LIMITS, parseAuthorization, parseLine, splitSignedUrl,
} = require('@runonflux/flux-spec');
const { verifySessionRequest } = require('@runonflux/flux-spec-backend');
const sessionStores = require('./sessionStores');
const sessionLog = require('./sessionLog');
const globalState = require('../utils/globalState');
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
 * repeat is refused. All of it is read from the request's headers, before its body
 * is: the body's signed digest is left as `req.sessionContentDigest`, which
 * checkSignedBody compares with the body once the route has read it, and a
 * streamed body's route compares as it writes it. The verified caller is attached
 * as `req.sessionCaller`; what it may do is the route's authorisation.
 *
 * A request carrying no grant passes through untouched: its zelidauth header,
 * or nothing, is what the route's privilege check reads.
 *
 * Grants are accepted only once the network's version floor reaches
 * `sessionGrantsFrom`, once the network's session log has started (sessionLog),
 * and only while this node holds every revocation in it (the app-state sync's
 * `sessionrevocations` stream).
 * A grant or delegation issued before the log starts is refused.
 */

/** @returns {boolean} whether the network's version floor admits session grants */
function grantsSwitchedOn() {
  return serviceHelper.semverAtLeast(config.minimumFluxOSAllowedVersion, config.sessionGrantsFrom);
}

/** @returns {string[]} the flux team's Flux IDs */
function teamFluxIds() {
  return [config.fluxTeamFluxID, ...verificationHelperUtils.fluxSupportTeamZelids()].filter(Boolean);
}

/**
 * Whether this node accepts a grant now, and what it verifies one against.
 * @returns {Promise<{ready: true, ownTarget: string, issuedFrom: number}
 *   |{ready: false, status: 401|503, message: string}>}
 */
async function grantReadiness() {
  if (!grantsSwitchedOn()) {
    return { ready: false, status: 401, message: `Session grants are accepted from FluxOS ${config.sessionGrantsFrom} as the network's minimum version` };
  }
  const ownTarget = normalizeSocketAddress(fluxNetworkHelper.getKnownLocalSocketAddress());
  const issuedFrom = await sessionLog.logStart().catch(() => null);
  if (!globalState.isSyncStreamComplete('sessionrevocations') || !ownTarget || issuedFrom === null) {
    return { ready: false, status: 503, message: 'Node is not yet ready to accept session grants' };
  }
  return { ready: true, ownTarget, issuedFrom };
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
 * @param {import('express').Request} req
 * @param {'header'|'url'} form
 * @returns {boolean}
 */
function presentsTeamGrant(req, form) {
  const credential = form === 'header'
    ? parseAuthorization(req.headers.authorization)
    : splitSignedUrl(req.originalUrl)?.credential;
  const grant = credential && parseLine(credential.grant, GRANT_LINE);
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
    const readiness = await grantReadiness();
    if (!readiness.ready) {
      if (readiness.status === 503) res.setHeader('Retry-After', '30');
      refuse(res, readiness.status, readiness.message, readiness.status === 503 ? 'ServiceUnavailable' : 'Unauthorized');
      return;
    }
    const { ownTarget, issuedFrom } = readiness;
    try {
      const result = await verifySessionRequest(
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
          requireApproval: route.auth.teamApproval && presentsTeamGrant(req, form),
        },
      );
      if (!result.ok) {
        refuse(res, STATUS_FOR[result.reason] || 401, result.message);
        return;
      }
      if (!await sessionStores.recordNonce(result.replayKey, SESSION_LIMITS.window)) {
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
      req.sessionContentDigest = result.contentDigest;
      next();
    } catch (error) {
      log.error(error);
      refuse(res, 503, 'Node could not verify the session grant', 'ServiceUnavailable');
    }
  };
}

/**
 * Refuses a grant-authenticated request whose body, as its route read it, is not
 * the one its signature covers. A streamed body has no digest here; its route
 * compares it as it writes it.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {Function} next
 */
function checkSignedBody(req, res, next) {
  if (req.sessionCaller && req.bodyDigest
    && !Buffer.from(req.bodyDigest).equals(Buffer.from(req.sessionContentDigest))) {
    refuse(res, 401, 'The request body is not the one its signature covers');
    return;
  }
  next();
}

module.exports = {
  authenticateFor,
  checkSignedBody,
  grantReadiness,
  grantsSwitchedOn,
  teamFluxIds,
};
