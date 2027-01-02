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
 * fluxd announces a confirmation once, to the peers it holds as it is made, and a node
 * whose address has just changed holds none it can reach. So while a confirmation of this
 * node's waits in fluxd's mempool, FluxOS hands it to fluxd again at each new tip: fluxd
 * announces a transaction it already holds to the peers it holds then, and a tip comes
 * only from a peer fluxd can reach. A confirmation that has left fluxd's mempool unmined
 * is not handed back: another is asked for in its place.
 *
 * The confirmation is held in the store the caller gives, beside the node's own address,
 * and written before it is asked for, so a restart at any point finds it.
 */

const log = require('../lib/log');
const daemonServiceFluxnodeRpcs = require('./daemonService/daemonServiceFluxnodeRpcs');
const daemonServiceMiscRpcs = require('./daemonService/daemonServiceMiscRpcs');
const daemonServiceNetworkRpcs = require('./daemonService/daemonServiceNetworkRpcs');
const daemonServiceUtils = require('./daemonService/daemonServiceUtils');
const fluxEventBus = require('./utils/fluxEventBus');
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
 * @returns {Promise<number|null>} The height of fluxd's own tip; null when fluxd does not
 *   answer.
 */
async function fluxdTip() {
  const response = await daemonServiceUtils.executeCall('getBlockCount', [], { useCache: false });
  return response?.status === 'success' && Number.isInteger(response.data) ? response.data : null;
}

/**
 * Hands a confirmation that waits in fluxd's mempool to fluxd again, once for each tip
 * fluxd reaches. The confirmation as fluxd made it (`offer`) is kept in the record beside
 * the one followed, with the tip it was last handed over at.
 * @param {{txid: string}} confirmation The confirmation followed.
 * @param {{txid: string, raw: string, atTip: number}|null|undefined} offer
 * @param {{write: function(object): Promise<void>}} store
 * @returns {Promise<void>}
 */
async function offerAgain(confirmation, offer, store) {
  if (!offer?.raw || offer.txid !== confirmation.txid) return;
  const tip = await fluxdTip();
  if (!tip || tip <= offer.atTip) return;
  const response = await daemonServiceUtils.executeCall('sendRawTransaction', [offer.raw], { useCache: false });
  fluxEventBus.count('ownListing:offeredAgain', confirmation.txid, response?.status === 'success' ? 'taken' : 'refused');
  await store.write({ offer: { ...offer, atTip: tip } });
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
    if (!result.data.raw) log.warn(`own listing - fluxd gave no transaction with the confirmation of ${held}: it cannot be handed to fluxd again`);
    await store.write({
      confirmation: { ...asking, txid: result.data.txid },
      offer: result.data.raw ? { txid: result.data.txid, raw: result.data.raw, atTip: (await fluxdTip()) ?? 0 } : null,
    });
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
 * The fields of the node's own address record a pass of settling reads and writes.
 * @param {object} record
 * @returns {{confirmation: object|null, minedElsewhere: number, askAfterHeight: number|null}}
 */
function listingFields(record) {
  return {
    confirmation: record.confirmation ?? null,
    minedElsewhere: record.minedElsewhere ?? 0,
    askAfterHeight: record.askAfterHeight ?? null,
  };
}

/**
 * One pass of settling the chain's listing of this node, decided from the node's own
 * address record and what fluxd says, and nothing else. A confirmation of this node's
 * own is followed until it is mined or can no longer be; one mined at an address the
 * node does not hold puts off the next ask, twice as long each time it happens again,
 * until the chain lists the node where it is.
 * @param {string} held The address the node holds.
 * @param {{confirmation?: object|null, minedElsewhere?: number, askAfterHeight?: number|null}} record
 *   The node's own address record.
 * @param {object} chain What fluxd says.
 * @param {string|null} chain.listed Where the chain lists the node.
 * @param {number} chain.lastConfirmed The height of the node's last confirmation.
 * @param {number|null} chain.height The chain's height.
 * @param {boolean|null} [chain.pooled] Whether fluxd's mempool holds the confirmation
 *   followed, while it may still be mined; null when fluxd did not answer.
 * @param {boolean|null} [chain.decidesAddresses] Whether fluxd decides the node's
 *   address, while the chain lists it elsewhere; null when fluxd did not answer.
 * @returns {{record: {confirmation: object|null, minedElsewhere: number, askAfterHeight: number|null},
 *   settled: boolean, ask: boolean}} The record after the pass, whether the chain lists
 *   the node at `held`, and whether to ask for a confirmation of it.
 */
function settleStep(held, record, chain) {
  const {
    listed, lastConfirmed, height, pooled, decidesAddresses,
  } = chain;
  const next = listingFields(record);
  const waiting = { record: next, settled: false, ask: false };
  const isListed = Boolean(listed) && socketAddressesMatch(listed, held);
  const { confirmation } = next;

  if (confirmation) {
    if (lastConfirmed <= confirmation.recordHeightBefore) {
      if (pooled !== false) return waiting;
      if (height && height - confirmation.askedAtHeight >= CONFIRMATION_LIFE_BLOCKS) {
        log.info(`own listing - the confirmation of ${confirmation.address} was not mined in ${CONFIRMATION_LIFE_BLOCKS} blocks and no longer can be`);
        next.confirmation = null;
      } else if (isListed) {
        // Mined, one for this address changes nothing; one for another moves the listing.
        if (!socketAddressesMatch(confirmation.address, held)) return waiting;
        next.confirmation = null;
      }
    } else {
      next.confirmation = null;
      if (listed && !socketAddressesMatch(listed, confirmation.address)) {
        next.minedElsewhere += 1;
        const wait = Math.min(MINED_ELSEWHERE_MAX_BLOCKS, ADDRESS_CHANGE_MIN_BLOCKS * 2 ** (next.minedElsewhere - 1));
        log.warn(`own listing - a confirmation of ${confirmation.address} was mined at ${listed}; asked again in ${wait} blocks`);
        next.askAfterHeight = lastConfirmed + wait;
      }
    }
  }

  if (isListed) {
    next.minedElsewhere = 0;
    next.askAfterHeight = null;
    return { record: next, settled: true, ask: false };
  }
  if (decidesAddresses !== false) return waiting;

  // One not mined yet is asked for again, which takes its place wherever it is still
  // pooled, at the pace fluxd takes a change of address.
  const askFrom = Math.max(
    lastConfirmed + ADDRESS_CHANGE_MIN_BLOCKS,
    next.askAfterHeight ?? 0,
    next.confirmation ? next.confirmation.askedAtHeight + ADDRESS_CHANGE_MIN_BLOCKS : 0,
  );
  return { record: next, settled: false, ask: Boolean(height) && height >= askFrom };
}

/**
 * Brings the chain's listing of this node to `held` as far as it can on this pass, and
 * says whether it is there: the chain lists the node at `held` and no confirmation of this
 * node's own is on its way. Asks for a confirmation only on a node whose fluxd decides no
 * address, only when the chain lists the node elsewhere, and only once fluxd would take it.
 * Reads the record once, decides the pass by settleStep, and writes it once.
 * @param {string} held The address the node holds.
 * @param {{read: function(): Promise<object|null>, write: function(object): Promise<void>}} store
 *   The node's own address record: `confirmation`, `minedElsewhere`, `askAfterHeight` and
 *   `offer` are read and written here.
 * @returns {Promise<boolean>} Whether the chain lists the node at `held`, settled.
 */
async function settleOwnListing(held, store) {
  const record = (await store.read()) ?? {};
  const status = await daemonServiceFluxnodeRpcs.getFluxNodeStatus();
  if (status?.status !== 'success') return false;
  const listed = status.data?.ip ?? null;
  const lastConfirmed = Number(status.data?.last_confirmed_height ?? 0);
  const height = daemonServiceMiscRpcs.chainHeight();

  const { confirmation } = record;
  const mayBePooled = Boolean(confirmation?.txid) && lastConfirmed <= confirmation.recordHeightBefore;
  const pooled = mayBePooled ? await inMempool(confirmation.txid) : false;
  if (pooled === true) await offerAgain(confirmation, record.offer, store);
  const listedHere = Boolean(listed) && socketAddressesMatch(listed, held);
  const decidesAddresses = listedHere || (mayBePooled && pooled !== false) ? null : await fluxdConfirmsOwnAddress();

  const step = settleStep(held, record, {
    listed, lastConfirmed, height, pooled, decidesAddresses,
  });
  if (JSON.stringify(step.record) !== JSON.stringify(listingFields(record))) {
    // the confirmation as fluxd made it is kept only while that confirmation is followed
    await store.write(step.record.confirmation || !record.offer ? step.record : { ...step.record, offer: null });
  }
  if (step.ask) await askForConfirmation(held, height, lastConfirmed, store);
  return step.settled;
}

module.exports = {
  ADDRESS_CHANGE_MIN_BLOCKS,
  CONFIRMATION_LIFE_BLOCKS,
  MINED_ELSEWHERE_MAX_BLOCKS,
  fluxdConfirmsOwnAddress,
  fluxdDecidesAddresses,
  settleOwnListing,
  settleStep,
};
