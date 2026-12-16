/**
 * Where the chain lists this node, and the confirmation that changes it.
 *
 * Who confirms depends on the node's fluxd. A fluxd that decides the node's address
 * confirms a changed address itself, from its decided address and FluxOS's API port, so
 * FluxOS asks for nothing and reads the listing. A fluxd that decides none confirms only
 * on its schedule, so FluxOS asks for the confirmation, and tracks it until it is mined or
 * can no longer be: a confirmation sent cannot be withdrawn, so the listing is never read
 * as final while one of this node's may still change it. This node's fluxd not holding it
 * says nothing of that. fluxd's mempool is lost when it restarts and its peers' are not, and
 * a confirmation whose answer never came was sent all the same.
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
// How long after it was asked for a confirmation may still be mined: fluxd takes none into
// its mempool signed over an hour ago (FLUXNODE_MAX_SIG_TIME) and keeps one for half an
// hour. Two hours of blocks.
const CONFIRMATION_LIFE_BLOCKS = 240;

/**
 * Whether a getnetworkinfo answer is from a fluxd that decides the node's address:
 * one that does answers with decided_address, whose address is empty until it has
 * decided; one that does not leaves it out.
 * @param {object} networkInfo getnetworkinfo's result.
 * @returns {boolean}
 */
function fluxdDecidesAddresses(networkInfo) {
  return networkInfo?.decided_address !== undefined;
}

/**
 * Whether the node's fluxd confirms its address itself, which one that decides the
 * node's address does.
 * @returns {Promise<boolean|null>} null when fluxd does not answer.
 */
async function fluxdConfirmsOwnAddress() {
  const response = await daemonServiceNetworkRpcs.getNetworkInfo();
  if (response?.status !== 'success') return null;
  return fluxdDecidesAddresses(response.data);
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
 * Whether fluxd said it sent no confirmation. An answer that never came says nothing.
 * @param {object} result What createConfirmationTransaction answered.
 * @returns {boolean}
 */
function refusedByFluxd(result) {
  if (result?.status === 'success') return result.data?.status === 'Fail to send';
  // fluxd's own errors carry its numeric code; one of the connection names itself
  return Number.isInteger(result?.data?.code);
}

/**
 * Asks for a confirmation of `held`: written first, as asking, then sent, then its txid
 * written. One fluxd refuses leaves what was tracked before it, which may still be mined;
 * one with no answer stays as asked for.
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
  const before = (await store.read())?.confirmation ?? null;
  await store.write({ confirmation: asking });
  const result = await daemonServiceFluxnodeRpcs.createConfirmationTransaction();
  if (result?.status === 'success' && result.data?.status !== 'Fail to send' && result.data?.txid) {
    log.info(`own listing - confirmation of ${held} sent: ${result.data.txid}`);
    await store.write({ confirmation: { ...asking, txid: result.data.txid } });
    return;
  }
  if (!refusedByFluxd(result)) {
    log.warn(`own listing - fluxd did not say whether it sent the confirmation of ${held}: ${JSON.stringify(result)}`);
    return;
  }
  log.warn(`own listing - the confirmation of ${held} was refused, asked again on a later pass: ${JSON.stringify(result)}`);
  await store.write({ confirmation: before });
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
  const status = await daemonServiceFluxnodeRpcs.getFluxNodeStatus();
  if (status?.status !== 'success') return false;
  const listed = status.data?.ip ?? null;
  const lastConfirmed = Number(status.data?.last_confirmed_height ?? 0);

  const isListed = Boolean(listed) && socketAddressesMatch(listed, held);
  const height = daemonServiceMiscRpcs.chainHeight();

  if (confirmation) {
    if (lastConfirmed <= confirmation.recordHeightBefore) {
      const pooled = confirmation.txid ? await inMempool(confirmation.txid) : false;
      if (pooled !== false) return false;
      if (height && height - confirmation.askedAtHeight >= CONFIRMATION_LIFE_BLOCKS) {
        log.info(`own listing - the confirmation of ${confirmation.address} was not mined in ${CONFIRMATION_LIFE_BLOCKS} blocks and no longer can be`);
        await store.write({ confirmation: null });
      } else if (isListed) {
        // Mined, one for this address changes nothing; one for another moves the listing.
        if (!socketAddressesMatch(confirmation.address, held)) return false;
        await store.write({ confirmation: null });
      }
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

  if (isListed) {
    if (record.minedElsewhere) await store.write({ minedElsewhere: 0, askAfterHeight: null });
    return true;
  }
  if (await fluxdConfirmsOwnAddress() !== false) return false;

  // One not mined yet is asked for again, which takes its place wherever it is still
  // pooled, at the pace fluxd takes a change of address.
  const { confirmation: tracked, askAfterHeight } = (await store.read()) ?? {};
  const askFrom = Math.max(
    lastConfirmed + ADDRESS_CHANGE_MIN_BLOCKS,
    askAfterHeight ?? 0,
    tracked ? tracked.askedAtHeight + ADDRESS_CHANGE_MIN_BLOCKS : 0,
  );
  if (!height || height < askFrom) return false;
  await askForConfirmation(held, height, lastConfirmed, store);
  return false;
}

module.exports = {
  ADDRESS_CHANGE_MIN_BLOCKS,
  CONFIRMATION_LIFE_BLOCKS,
  MINED_ELSEWHERE_MAX_BLOCKS,
  fluxdConfirmsOwnAddress,
  fluxdDecidesAddresses,
  settleOwnListing,
};
