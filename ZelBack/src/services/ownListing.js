/**
 * Where the chain lists this node, and the confirmation that changes it.
 *
 * Who confirms depends on the node's fluxd. A fluxd that decides the node's address
 * confirms a changed address itself, from its decided address and FluxOS's API port, so
 * FluxOS asks for nothing and reads the listing. A fluxd that decides none confirms only
 * on its schedule, so FluxOS asks for the confirmation, and tracks it until the chain has
 * it: a confirmation in fluxd's mempool cannot be withdrawn and will be mined, so the
 * listing is never read as final while one of this node's is on its way.
 *
 * The confirmation is held in the store the caller gives, beside the node's own address,
 * and written before it is asked for, so a restart at any point finds it.
 */

const log = require('../lib/log');
const daemonServiceFluxnodeRpcs = require('./daemonService/daemonServiceFluxnodeRpcs');
const daemonServiceMiscRpcs = require('./daemonService/daemonServiceMiscRpcs');
const daemonServiceNetworkRpcs = require('./daemonService/daemonServiceNetworkRpcs');
const daemonServiceUtils = require('./daemonService/daemonServiceUtils');
const { socketAddressesMatch } = require('./utils/socketAddressUtils');

// fluxd accepts a confirmation to another address this many blocks after the node's last.
const ADDRESS_CHANGE_MIN_BLOCKS = 5;
// A confirmation mined at an address the node does not hold is asked again after
// ADDRESS_CHANGE_MIN_BLOCKS, doubling each time it happens again, up to this.
const MINED_ELSEWHERE_MAX_BLOCKS = 80;

/**
 * Whether the node's fluxd confirms its address itself: one that decides the node's
 * address does, and answers getnetworkinfo with decided_address.
 * @returns {Promise<boolean|null>} null when fluxd does not answer.
 */
async function fluxdConfirmsOwnAddress() {
  const response = await daemonServiceNetworkRpcs.getNetworkInfo();
  if (response?.status !== 'success') return null;
  return response.data?.decided_address !== undefined;
}

/**
 * @param {string} txid
 * @returns {Promise<boolean|null>} Whether fluxd's mempool holds the transaction now; null
 *   when fluxd does not answer.
 */
async function inMempool(txid) {
  const response = await daemonServiceUtils.executeCall('getRawMemPool', [false], { useCache: false });
  if (response?.status !== 'success' || !Array.isArray(response.data)) return null;
  return response.data.includes(txid);
}

/**
 * Asks for a confirmation of `held`: written first, as asking, then sent, then its txid
 * written, or cleared when fluxd refuses it.
 * @param {string} held
 * @param {number} height The chain's height.
 * @param {number} lastConfirmed The height of the node's last confirmation.
 * @param {{write: function(object): Promise<void>}} store
 * @returns {Promise<void>}
 */
async function askForConfirmation(held, height, lastConfirmed, store) {
  const asking = {
    address: held, txid: null, askedAtHeight: height, recordHeightBefore: lastConfirmed,
  };
  await store.write({ confirmation: asking });
  const result = await daemonServiceFluxnodeRpcs.createConfirmationTransaction();
  if (result?.status === 'success' && result.data?.status !== 'Fail to send' && result.data?.txid) {
    log.info(`own listing - confirmation of ${held} sent: ${result.data.txid}`);
    await store.write({ confirmation: { ...asking, txid: result.data.txid } });
    return;
  }
  log.warn(`own listing - the confirmation of ${held} was refused, asked again on a later pass: ${JSON.stringify(result)}`);
  await store.write({ confirmation: null });
}

/**
 * Brings the chain's listing of this node to `held` as far as it can on this pass, and
 * says whether it is there: the chain lists the node at `held` and no confirmation of this
 * node's own is on its way. Asks for a confirmation only on a node whose fluxd decides no
 * address, only when the chain lists the node elsewhere, and only once fluxd would take it.
 * @param {string} held The address the node holds.
 * @param {{read: function(): Promise<object|null>, write: function(object): Promise<void>}} store
 *   The node's own address record: `confirmation`, `minedElsewhere` and `askAfterHeight`
 *   are read and written here.
 * @returns {Promise<boolean>} Whether the chain lists the node at `held`, settled.
 */
async function settleOwnListing(held, store) {
  const record = (await store.read()) ?? {};
  const { confirmation } = record;
  // The mempool is read before the listing. A confirmation leaves it mined or dropped, and
  // fluxd lists a mined one before it leaves, so one gone from the mempool that the listing
  // read after does not show was dropped. Read the other way round, a block between the two
  // makes a mined confirmation look dropped.
  const pooled = confirmation?.txid ? await inMempool(confirmation.txid) : false;
  const status = await daemonServiceFluxnodeRpcs.getFluxNodeStatus();
  if (status?.status !== 'success') return false;
  const listed = status.data?.ip ?? null;
  const lastConfirmed = Number(status.data?.last_confirmed_height ?? 0);

  if (confirmation) {
    if (lastConfirmed <= confirmation.recordHeightBefore) {
      if (pooled !== false) return false;
      log.info(`own listing - the confirmation of ${confirmation.address} is neither mined nor in fluxd's mempool: dropped`);
      await store.write({ confirmation: null });
    } else {
      await store.write({ confirmation: null });
      if (listed && !socketAddressesMatch(listed, confirmation.address)) {
        const minedElsewhere = (record.minedElsewhere ?? 0) + 1;
        const wait = Math.min(MINED_ELSEWHERE_MAX_BLOCKS, ADDRESS_CHANGE_MIN_BLOCKS * 2 ** (minedElsewhere - 1));
        log.warn(`own listing - a confirmation of ${confirmation.address} was mined at ${listed}; asked again in ${wait} blocks`);
        await store.write({ minedElsewhere, askAfterHeight: lastConfirmed + wait });
      }
    }
  }

  if (listed && socketAddressesMatch(listed, held)) {
    if (record.minedElsewhere) await store.write({ minedElsewhere: 0, askAfterHeight: null });
    return true;
  }
  if (await fluxdConfirmsOwnAddress() !== false) return false;

  const height = daemonServiceMiscRpcs.chainHeight();
  const askFrom = Math.max(lastConfirmed + ADDRESS_CHANGE_MIN_BLOCKS, (await store.read())?.askAfterHeight ?? 0);
  if (!height || height < askFrom) return false;
  await askForConfirmation(held, height, lastConfirmed, store);
  return false;
}

module.exports = {
  ADDRESS_CHANGE_MIN_BLOCKS,
  MINED_ELSEWHERE_MAX_BLOCKS,
  fluxdConfirmsOwnAddress,
  settleOwnListing,
};
