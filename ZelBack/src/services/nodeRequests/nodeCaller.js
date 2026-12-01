/**
 * A Flux node whose signed request the router has verified (nodeRequest).
 *
 * Only the router makes one. A route reaches it through `nodeCallerOf(req)` and the
 * router passes it to `verifyPrivilege` for Privilege.FLUX_NODE; holding one says which
 * node is calling, never what it may touch.
 */
class NodeCaller {
  /**
   * @param {object} fields
   * @param {string} fields.pubKey - the key the request was signed with, listed in the
   *   deterministic node list
   */
  constructor({ pubKey }) {
    this.pubKey = pubKey;
    Object.freeze(this);
  }
}

/**
 * @param {*} value
 * @returns {boolean}
 */
function isNodeCaller(value) {
  return value instanceof NodeCaller;
}

module.exports = { NodeCaller, isNodeCaller };
