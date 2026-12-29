const config = require('config');
const daemonServiceUtils = require('../daemonService/daemonServiceUtils');

/**
 * Where a network's session log starts: block `sessionRevocationsFromHeight`.
 *
 * Every node agrees the log was empty there, as every node agrees a chain starts
 * at its genesis block: no revocation is recorded before the chain reaches that
 * height, and no grant or delegation issued before that block's time is valid
 * (flux-spec's `issuedFrom`). A node that has heard every revocation since then,
 * or synced them from one that has, holds the same log as every other.
 */

// The start read for each height, once the chain holds it.
const starts = new Map();

/**
 * The time of the log's first block, ms, once the chain holds it.
 * @param {number|null} [height] the log's first block
 * @returns {Promise<number|null>} null while the height is unset or the chain is below it
 */
async function logStart(height = config.sessionRevocationsFromHeight) {
  if (starts.has(height)) return starts.get(height);
  if (!Number.isSafeInteger(height) || height < 0) return null;
  const hash = await daemonServiceUtils.executeCall('getBlockHash', [height]);
  if (hash.status !== 'success' || typeof hash.data !== 'string') return null;
  const header = await daemonServiceUtils.executeCall('getBlockHeader', [hash.data]);
  if (header.status !== 'success' || !Number.isSafeInteger(header.data?.time)) return null;
  starts.set(height, header.data.time * 1000);
  return starts.get(height);
}

module.exports = { logStart };
