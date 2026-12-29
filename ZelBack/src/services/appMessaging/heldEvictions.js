/**
 * Applies the evictions a peer's state sync tells of. Each is judged against where the chain has
 * moved its node (messageStore.applyEviction), which this node cannot read while its record of the
 * chain is behind its node list. A sync tells of an eviction once, so one that arrives meanwhile is
 * kept, and applied when the explorer records the block the list has reached.
 *
 * An eviction carries no signature, so a peer can name any address, as often as it likes. One is kept
 * only for an address this node holds location rows at, which it has from signed broadcasts, and
 * one for each: what is kept is bounded by the nodes that run apps.
 *
 * Kept in memory: a restarted node syncs again.
 */

const log = require('../../lib/log');
const fluxnodeAddressRecord = require('../fluxnodeAddressRecord');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const networkStateService = require('../networkStateService');
const { socketAddressesMatch } = require('../utils/socketAddressUtils');
const messageStore = require('./messageStore');

// When each kept eviction was made (ms), by the evicted node's socket address.
const held = new Map();
let applying = false;

/**
 * Judges an eviction now, or keeps it for applyHeld. Of two of one node the newer is kept.
 * @param {string} ip The evicted node's socket address.
 * @param {number} at When the eviction was made, ms.
 * @returns {Promise<void>} Rejects when it cannot be applied.
 */
async function judge(ip, at) {
  // no node takes an eviction of the address it holds
  if (socketAddressesMatch(ip, fluxNetworkHelper.getKnownLocalSocketAddress())) return;
  const outcome = await messageStore.applyEviction(ip, at);
  if (outcome !== messageStore.EvictionOutcome.RECORD_BEHIND || !await messageStore.holdsLocationsAt(ip)) return;
  held.set(ip, Math.max(at, held.get(ip) ?? 0));
}

/**
 * Applies the kept evictions once the record has reached the node list, until none is kept. One
 * that cannot be applied is tried again at the next block recorded.
 * @returns {Promise<void>}
 */
async function applyHeld() {
  if (applying) return;
  applying = true;
  let reach = networkStateService.highestConfirmedHeight();
  while (held.size) {
    // eslint-disable-next-line no-await-in-loop
    await fluxnodeAddressRecord.whenRecorded(reach);
    const evictions = [...held];
    held.clear();
    let failed = false;
    // eslint-disable-next-line no-restricted-syntax
    for (const [ip, at] of evictions) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await judge(ip, at);
      } catch (error) {
        log.error(`heldEvictions - the eviction of ${ip} was not applied: ${error.message}`);
        held.set(ip, Math.max(at, held.get(ip) ?? 0));
        failed = true;
      }
    }
    reach = failed ? fluxnodeAddressRecord.highestRecorded() + 1 : networkStateService.highestConfirmedHeight();
  }
  applying = false;
}

/**
 * Takes an eviction a peer's state sync tells of.
 * @param {string} ip The evicted node's socket address.
 * @param {number} evictedAt When the eviction was made, ms.
 * @returns {Promise<void>} Once it is applied, refused or kept. Rejects when it cannot be applied.
 */
async function take(ip, evictedAt) {
  await judge(ip, messageStore.evictionTime(evictedAt));
  if (held.size) applyHeld();
}

module.exports = { take };
