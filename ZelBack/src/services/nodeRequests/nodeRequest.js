const config = require('config');

const fluxNetworkHelper = require('../fluxNetworkHelper');
const fluxCommunicationUtils = require('../fluxCommunicationUtils');
const { socketAddressesMatch } = require('../utils/socketAddressUtils');
const { NodeCaller } = require('./nodeCaller');
const log = require('../../lib/log');

/**
 * The ways a Flux node signs a request to another node. Each is a body carrying
 * `pubKey` and `signature`, the signature over the body without it, by a key in the
 * deterministic node list.
 *
 * ADDRESSED is the form every node sends: `target` is the address of the node asked
 * and `timestamp` the time in ms, so a request is good at one node for one moment.
 *
 * UNSTAMPED, SECONDS and MILLISECONDS are the forms older nodes send, each to the
 * routes it always went to. REMOVE THEM, and every route's `nodeForms` other than
 * ADDRESSED, when the FluxOS version floor is raised to the release that sends
 * ADDRESSED.
 */
const NodeForm = Object.freeze({
  ADDRESSED: 'addressed',
  // checkappavailability: no time and no target.
  UNSTAMPED: 'unstamped',
  // keepupnpportsopen: `timestamp` in seconds, ten minutes old at most.
  SECONDS: 'seconds',
  // portsinuse: `timestamp` in ms, within siblingAskValidityMs either way.
  MILLISECONDS: 'milliseconds',
});

const SECONDS_FORM_MAX_AGE_S = 600;

/**
 * Whether a body's timestamp is fresh in the form it was sent in.
 * @param {object} body
 * @param {string} form - a NodeForm
 * @param {number} now - ms
 * @returns {boolean}
 */
function isFresh(body, form, now) {
  const { timestamp } = body;
  switch (form) {
    case NodeForm.ADDRESSED:
      // Bounded both ways: a request stamped ahead is one a node minted to outlive
      // the window, not clock skew.
      return fluxCommunicationUtils.verifyTimestampInFluxBroadcast(body, now)
        && timestamp <= now + fluxCommunicationUtils.BROADCAST_CLOCK_SKEW_MS;
    case NodeForm.SECONDS:
      return Number.isInteger(timestamp) && timestamp + SECONDS_FORM_MAX_AGE_S >= Math.floor(now / 1000);
    case NodeForm.MILLISECONDS:
      return Number.isFinite(timestamp) && Math.abs(now - timestamp) <= config.fluxapps.siblingAskValidityMs;
    case NodeForm.UNSTAMPED:
      return true;
    default:
      return false;
  }
}

/**
 * The Flux node a request body proves it comes from, or null.
 *
 * A body carrying `target` is the ADDRESSED form; any other is the one legacy form
 * the route accepts, if it accepts one. The checks run in the order they cost: the
 * body's shape and time first, then the signature against the node list, then this
 * node's own address.
 * @param {*} body - the request body
 * @param {string[]} forms - the NodeForms the route accepts
 * @returns {Promise<NodeCaller|null>}
 */
async function nodeCallerOfBody(body, forms) {
  if (!body || typeof body !== 'object' || !body.pubKey || !body.signature) return null;
  const form = body.target !== undefined
    ? NodeForm.ADDRESSED
    : forms.find((accepted) => accepted !== NodeForm.ADDRESSED);
  // A route that takes no older form finds none, which no form's freshness admits.
  if (!isFresh(body, form, Date.now())) return null;
  if (await fluxNetworkHelper.verifySignedFluxnodeMessage(body) !== true) return null;
  if (form === NodeForm.ADDRESSED) {
    const own = await fluxNetworkHelper.getLocalSocketAddress();
    if (!own || !socketAddressesMatch(body.target, own)) return null;
  }
  return new NodeCaller({ pubKey: body.pubKey });
}

/**
 * The router step that identifies a Flux node calling a route that admits one. It
 * refuses nothing: whether the caller may go on is the authorisation step's question.
 * @param {object} route - a route table entry whose `auth.nodeForms` is set
 * @returns {Function} express middleware
 */
function identifyNodeFor(route) {
  return async function identifyFluxNode(req, res, next) {
    try {
      req.nodeCaller = await nodeCallerOfBody(req.body, route.auth.nodeForms);
    } catch (error) {
      log.error(error);
      req.nodeCaller = null;
    }
    next();
  };
}

module.exports = { NodeForm, identifyNodeFor, nodeCallerOfBody };
