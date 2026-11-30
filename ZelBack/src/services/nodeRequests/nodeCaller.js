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
   * @param {string} [fields.pubKey] - in version 1, the key the request was signed with,
   *   listed in the deterministic node list
   * @param {string} [fields.collateral] - in version 2, the collateral the signer is
   *   listed under: who a signed answer to the request is for
   * @param {string} [fields.address] - the socket address the request says it comes
   *   from, covered by its signature; in version 2 the signer is listed there
   */
  constructor({ pubKey, collateral, address }) {
    this.pubKey = pubKey;
    this.collateral = collateral;
    this.address = address;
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
