const messageHelper = require('../messageHelper');
const daemonServiceUtils = require('./daemonServiceUtils');

let response = messageHelper.createErrorMessage();

// fluxd walks each address's whole index entry to answer, so a request is bounded by the
// addresses it names.
const MAX_ADDRESSES = 10;

// A transaction id query answers every transaction in its range. fluxd reads the whole history
// unless it is given both ends, so both are required and the range is bounded.
const MAX_TXIDS_BLOCKS = 10_000;

/**
 * The addresses a caller asked for, or null when there are none or more than allowed.
 * @param {string|string[]} addresses one address or a list
 * @param {number} max the most addresses one request may name
 * @returns {string[]|null} the addresses
 */
function requestedAddresses(addresses, max) {
  const list = typeof addresses === 'string' ? [addresses] : addresses;
  if (!Array.isArray(list) || list.length < 1 || list.length > max) return null;
  if (!list.every((address) => typeof address === 'string' && address.length > 0)) return null;
  return list;
}

/**
 * The block range a transaction id query names, or null unless both ends are heights above zero,
 * in order, at most MAX_TXIDS_BLOCKS apart.
 * @param {*} start first block height
 * @param {*} end last block height
 * @returns {{start: number, end: number}|null} the range
 */
function txidsRange(start, end) {
  const from = Number(start);
  const to = Number(end);
  if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
  if (from < 1 || to < from || to - from > MAX_TXIDS_BLOCKS) return null;
  return { start: from, end: to };
}

const addressesRefused = messageHelper.createErrorMessage(`Between 1 and ${MAX_ADDRESSES} addresses are required`);
const txidsAddressRefused = messageHelper.createErrorMessage('Exactly one address is required');
const txidsRangeRefused = messageHelper.createErrorMessage(`start and end block heights are required, start at least 1 and end at most ${MAX_TXIDS_BLOCKS} blocks after start`);

/**
 * To get transaction IDs for specified address/es. Addresses, start and end required as parameters for RPC call.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getAddressTxids(req, res) {
  const processedBody = req.body;
  const { addresses, start, end } = processedBody;

  const requested = requestedAddresses(addresses, 1);
  if (!requested) return res.json(txidsAddressRefused);
  const range = txidsRange(start, end);
  if (!range) return res.json(txidsRangeRefused);

  const rpccall = 'getaddresstxids';
  const rpcparameters = [{ addresses: requested, ...range }];

  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To get transaction IDs for single specified address. Address, start and end required as parameters for RPC call.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getSingleAddresssTxids(req, res) {
  let { address } = req.params;
  address = address || req.query.address;
  let { start } = req.params;
  start = start || req.query.start;
  let { end } = req.params;
  end = end || req.query.end;

  const requested = requestedAddresses(address, 1);
  const range = txidsRange(start, end);
  if (!requested) response = txidsAddressRefused;
  else if (!range) response = txidsRangeRefused;
  else response = await daemonServiceUtils.executeCall('getaddresstxids', [{ addresses: requested, ...range }]);

  return res ? res.json(response) : response;
}

/**
 * To get balance of address/es. Addresses required as parameter for RPC call.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getAddressBalance(req, res) {
  const processedBody = req.body;
  const { addresses } = processedBody;

  const requested = requestedAddresses(addresses, MAX_ADDRESSES);
  if (!requested) return res.json(addressesRefused);

  const options = {
    addresses: requested,
  };

  const rpccall = 'getaddressbalance';
  const rpcparameters = [options];

  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To get balance of a single address. Address required as parameter for RPC call.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getSingleAddressBalance(req, res) {
  let { address } = req.params;
  address = address || req.query.address;

  const options = {
    addresses: [address],
  };

  const rpccall = 'getaddressbalance';
  const rpcparameters = [options];

  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res ? res.json(response) : response;
}

/**
 * To get UTXOs for multiple addresses. Addresses and chain info required as parameters for RPC call.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getAddressUtxos(req, res) {
  const processedBody = req.body;
  const {
    addresses, chainInfo,
  } = processedBody;

  const requested = requestedAddresses(addresses, MAX_ADDRESSES);
  if (!requested) return res.json(addressesRefused);

  const options = {
    addresses: requested,
    chainInfo,
  };

  const rpccall = 'getaddressutxos';
  const rpcparameters = [options];

  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To get UTXOs for a single address. Address and chain info required as parameters for RPC call.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getSingleAddressUtxos(req, res) {
  let { address } = req.params;
  address = address || req.query.address;
  let { chaininfo } = req.params;
  chaininfo = chaininfo || req.query.chaininfo;

  const options = {
    addresses: [address],
    chainInfo: chaininfo,
  };

  const rpccall = 'getaddressutxos';
  const rpcparameters = [options];

  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res ? res.json(response) : response;
}

/**
 * To get mempool (memory pool) for multiple addresses. Addresses required as parameter for RPC call.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getAddressMempool(req, res) {
  const processedBody = req.body;
  const {
    addresses,
  } = processedBody;

  const requested = requestedAddresses(addresses, MAX_ADDRESSES);
  if (!requested) return res.json(addressesRefused);

  const options = {
    addresses: requested,
  };

  const rpccall = 'getaddressmempool';
  const rpcparameters = [options];

  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To get mempool (memory pool) for a single address. Address required as parameter for RPC call.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getSingleAddressMempool(req, res) {
  let { address } = req.params;
  address = address || req.query.address;

  const options = {
    addresses: [address],
  };

  const rpccall = 'getaddressmempool';
  const rpcparameters = [options];

  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

module.exports = {
  getAddressTxids, // insight explorer
  getSingleAddresssTxids,
  getAddressBalance, // insight explorer
  getSingleAddressBalance,
  getAddressUtxos, // insight explorer
  getSingleAddressUtxos,
  getAddressMempool, // insight explorer
  getSingleAddressMempool,
};
