const config = require('config');

const fluxNetworkHelper = require('../fluxNetworkHelper');
const fluxCommunicationUtils = require('../fluxCommunicationUtils');
const { socketAddressesMatch } = require('../utils/socketAddressUtils');
const { NodeCaller } = require('./nodeCaller');
const log = require('../../lib/log');

/**
 * The ways a Flux node signs a request to another node. Each is a body carrying its
 * signer and `signature`, the signature over the body without it. In version 1 the
 * signer is `pubKey`, a key in the deterministic node list, and the caller's address is
 * `from`. In version 2 (`version: 2`) it is `from`, the collateral the node is listed
 * under, with `cert`, fluxd's certificate for the runtime key that signed; the request
 * names the node it is for in `to`, and the caller's address in `asker`.
 *
 * ADDRESSED is the form every node sends: `target` is the address of the node asked
 * and `timestamp` the time in ms, so a request is good at one node for one moment.
 *
 * UNSTAMPED, SECONDS and MILLISECONDS are the forms older nodes send, each to the
 * routes it always went to, in version 1 only. REMOVE THEM, and every route's `nodeForms` other than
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
 * node's own address. A version 2 signature is checked as addressed to this node, and
 * against the node listed at `asker` where the body names one.
 * @param {*} body - the request body
 * @param {string[]} forms - the NodeForms the route accepts
 * @returns {Promise<NodeCaller|null>}
 */
async function nodeCallerOfBody(body, forms) {
  if (!body || typeof body !== 'object' || !body.signature) return null;
  const version2 = body.version === 2 && !body.pubKey;
  if (version2 ? !body.from || !body.cert : !body.pubKey) return null;
  const form = body.target !== undefined
    ? NodeForm.ADDRESSED
    : forms.find((accepted) => accepted !== NodeForm.ADDRESSED);
  if (version2 && form !== NodeForm.ADDRESSED) return null;
  // A route that takes no older form finds none, which no form's freshness admits.
  if (!isFresh(body, form, Date.now())) return null;
  const address = version2 ? body.asker : body.from;
  const options = version2
    ? { addressed: true, ...(typeof address === 'string' ? { socketAddress: address } : {}) }
    : {};
  if (await fluxNetworkHelper.verifySignedFluxnodeMessage(body, options) !== true) return null;
  if (form === NodeForm.ADDRESSED) {
    const own = await fluxNetworkHelper.getLocalSocketAddress();
    if (!own || !socketAddressesMatch(body.target, own)) return null;
  }
  return new NodeCaller({
    pubKey: version2 ? undefined : body.pubKey,
    collateral: version2 ? body.from : undefined,
    address: typeof address === 'string' ? address : undefined,
  });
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
