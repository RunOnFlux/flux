const serviceHelper = require('../serviceHelper');
const messageHelper = require('../messageHelper');
const daemonServiceUtils = require('./daemonServiceUtils');
const verificationHelper = require('../verificationHelper');
const { Privilege, authOf } = require('../utils/privileges');

let response = messageHelper.createErrorMessage();

/**
 * To get block subsidy. Height required as parameter for RPC call.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getBlockSubsidy(req, res) {
  let { height } = req.params;
  height = height || req.query.height;

  const rpccall = 'getBlockSubsidy';
  const rpcparameters = [];
  if (height) {
    height = serviceHelper.ensureNumber(height);
    rpcparameters.push(height);
  }

  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To get mining info.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getMiningInfo(req, res) {
  const rpccall = 'getMiningInfo';

  response = await daemonServiceUtils.executeCall(rpccall);

  return res ? res.json(response) : response;
}

/**
 * To prioritise transaction. Transaction ID, priority delta and fee delta required as parameters for RPC call. Only accessible by the node operator and the flux team: it changes what this node's mempool and block producer do.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function prioritiseTransaction(req, res) {
  let { txid, prioritydelta, feedelta } = req.params;
  txid = txid || req.query.txid;
  prioritydelta = prioritydelta || req.query.prioritydelta;
  feedelta = feedelta || req.query.feedelta;
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    response = messageHelper.errUnauthorizedMessage();
    return res.json(response);
  }
  const rpccall = 'prioritiseTransaction';
  let rpcparameters = [];
  if (txid && prioritydelta && feedelta) {
    prioritydelta = serviceHelper.ensureNumber(prioritydelta);
    feedelta = serviceHelper.ensureNumber(feedelta);
    rpcparameters = [txid, prioritydelta, feedelta];
  }

  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

module.exports = {
  getBlockSubsidy,
  getMiningInfo,
  prioritiseTransaction,
};
