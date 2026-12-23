const idService = require('../services/idService');
const paymentRelayService = require('../services/paymentRelayService');
const { peerManager } = require('../services/utils/peerState');
const ephemeralAdmission = require('../services/ephemeralAdmission');
const { EPHEMERAL_HEADER } = require('../services/utils/FluxPeerSocket');

// these need to be most specific first (on the same route)
const socketHandlers = {
  '/ws/flux/:port': peerManager.validateAndAddInbound.bind(peerManager),
  '/ws/flux': peerManager.validateAndAddInbound.bind(peerManager),
  '/ws/id/:loginphrase': idService.wsRespondLoginPhrase,
  '/ws/sign/:message': idService.wsRespondSignature,
  '/ws/payment/:paymentid': paymentRelayService.wsRespondPayment,
};

const PEER_ROUTES = new Set(['/ws/flux/:port', '/ws/flux']);

/**
 * Whether a websocket upgrade may complete, decided before the handshake does.
 *
 * A node that is not yet accepting peer connections refuses here rather than
 * after the 101. Its HTTP server answers well before its application gate
 * opens, and its capabilities ride in the upgrade response headers, so a
 * completed handshake is enough for the dialling node to construct a peer,
 * count it toward its thresholds and write to it - a boot's state-sync requests
 * go into that socket and are lost when this side closes it. The dial fails
 * cleanly instead - no peer is constructed, so nothing is queued for reconnect
 * and nothing counts it as a lost peer; the next discovery pass dials again.
 *
 * Only the peer routes. Browsers reach /ws/id, /ws/sign and /ws/payment, and
 * those have nothing to do with whether this node has peers yet.
 *
 * A temporary connection is admitted on its opener's proof (ephemeralAdmission).
 * @param {import('node:http').IncomingMessage} request
 * @param {{route: string, params: object}|null} matched The route the upgrade takes.
 * @returns {{status: number, message: string, reason: string}|null
 *   |Promise<{status: number, message: string, reason: string}|null>} null to admit.
 */
function admitUpgrade(request, matched) {
  if (!PEER_ROUTES.has(matched?.route)) return null;
  if (!peerManager.acceptingConnections) return { status: 503, message: 'Service Unavailable', reason: 'node-not-accepting-connections' };
  if (request.headers[EPHEMERAL_HEADER] !== '1') return null;
  return ephemeralAdmission.admit(request, matched.params.port);
}

module.exports = { socketHandlers, admitUpgrade };
