const serviceHelper = require('../serviceHelper');
const messageHelper = require('../messageHelper');
const daemonServiceUtils = require('./daemonServiceUtils');

let response = messageHelper.createErrorMessage();

/**
 * To get node info. DNS and node required as parameters for RPC call. Only accessible by admins.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getAddedNodeInfo(req, res) {
  let { dns, node } = req.params;
  dns = dns ?? req.query.dns;
  node = node || req.query.node;
  const rpccall = 'getAddedNodeInfo';
  const rpcparameters = [];
  if (dns) {
    dns = serviceHelper.ensureBoolean(dns);
    rpcparameters.push(dns);
    if (node) {
      rpcparameters.push(node);
    }
  }

  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To get connection count.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getConnectionCount(req, res) {
  const rpccall = 'getConnectionCount';

  response = await daemonServiceUtils.executeCall(rpccall);

  return res ? res.json(response) : response;
}

/**
 * To get deprecation info.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getDeprecationInfo(req, res) {
  const rpccall = 'getDeprecationInfo';

  response = await daemonServiceUtils.executeCall(rpccall);

  return res ? res.json(response) : response;
}

/**
 * To get net totals.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getNetTotals(req, res) {
  const rpccall = 'getNetTotals';

  response = await daemonServiceUtils.executeCall(rpccall);

  return res ? res.json(response) : response;
}

/**
 * To get network info.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getNetworkInfo(req, res) {
  const rpccall = 'getNetworkInfo';

  response = await daemonServiceUtils.executeCall(rpccall);

  return res ? res.json(response) : response;
}

/**
 * To get node peer info.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getPeerInfo(req, res) {
  const rpccall = 'getPeerInfo';

  response = await daemonServiceUtils.executeCall(rpccall);

  return res ? res.json(response) : response;
}

/**
 * To list banned IP addresses.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function listBanned(req, res) {
  const rpccall = 'listBanned';

  response = await daemonServiceUtils.executeCall(rpccall);

  return res ? res.json(response) : response;
}

/**
 * To send a ping to peers. Only accessible by admins and flux team members.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function ping(req, res) {
  const rpccall = 'ping';
  response = await daemonServiceUtils.executeCall(rpccall);

  return res ? res.json(response) : response;
}

module.exports = {
  getAddedNodeInfo,
  getConnectionCount,
  getDeprecationInfo,
  getNetTotals,
  getNetworkInfo,
  getPeerInfo,
  listBanned,
  ping,
};
