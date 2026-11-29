const serviceHelper = require('../serviceHelper');
const messageHelper = require('../messageHelper');
const daemonServiceUtils = require('./daemonServiceUtils');
const verificationHelper = require('../verificationHelper');
const { Privilege, authOf } = require('../utils/privileges');

let response = messageHelper.createErrorMessage();

/**
 * To get node status.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getFluxNodeStatus() {
  return daemonServiceUtils.executeCall('getzelnodestatus', [], { useCache: false });
}

async function getFluxNodeStatusApi(req, res) {
  const response = await getFluxNodeStatus();
  return res.json(response);
}

/**
 * To list nodes. Optional filter can be included as a parameter for RPC call. We
 * also allow a `limit` query parameter, so the node list response can be limited
 * in size. The full list is currently 6.9MiB. Sometimes, you might just want the
 * first x ranked nodes etc.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function listFluxNodes(req, res) {
  let { filter } = req.params;
  filter = filter || req.query.filter;
  const { limit = null } = req.query;

  const rpccall = 'listfluxnodes';
  const rpcparameters = [];

  if (filter) {
    rpcparameters.push(filter);
  }

  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  // we allow a 7 digit limit (zero is not allowed)
  const limitResponse = limit
    && response.status === 'success'
    && /^[1-9]\d{0,6}$/.test(limit);

  if (limitResponse) {
    // slice works with string numbers so we don't need to convert
    response.data = response.data.slice(0, limit);
  }

  return res.json(response);
}

/**
 * To list node configuration. Optional filter can be included as a parameter for RPC call. Only accessible by admins.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function listFluxNodeConf(req, res) { // practically useless
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR, authOf(req));
  let { filter } = req.params;
  filter = filter || req.query.filter;
  if (authorized !== true) {
    response = messageHelper.errUnauthorizedMessage();
    return res.json(response);
  }
  const rpccall = 'listzelnodeconf'; // listfluxnodeconf
  const rpcparameters = [];
  if (filter) {
    rpcparameters.push(filter);
  }

  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To create node key. Only accessible by admins.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function createFluxNodeKey(req, res) { // practically useless
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR, authOf(req));
  if (authorized === true) {
    const rpccall = 'createzelnodekey'; // createfluxnodekey

    response = await daemonServiceUtils.executeCall(rpccall);
  } else {
    response = messageHelper.errUnauthorizedMessage();
  }

  return res ? res.json(response) : response;
}

/**
 * To get node count.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getFluxNodeCount(req, res) {
  const rpccall = 'getzelnodecount'; // getfluxnodecount

  response = await daemonServiceUtils.executeCall(rpccall);

  return res ? res.json(response) : response;
}

/**
 * To get DOS list.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getDOSList(req, res) {
  const rpccall = 'getdoslist';

  response = await daemonServiceUtils.executeCall(rpccall);

  return res ? res.json(response) : response;
}

/**
 * To list the delegate keys of a fluxnode collateral.
 * @param {object} req Request, naming the collateral by txid and index.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function listFluxNodeDelegates(req, res) {
  const txid = req.params.txid || req.query.txid;
  const index = req.params.index ?? req.query.index;

  if (!txid || index === undefined || index === '') {
    response = messageHelper.createErrorMessage('The collateral\'s txid and index are required');
  } else {
    response = await daemonServiceUtils.executeCall('listfluxnodedelegates', [txid, String(index)]);
  }

  return res ? res.json(response) : response;
}

/**
 * The collateral and output a request names, the output as a number, or null when either is
 * missing or not one.
 * @param {object} req Request, naming the collateral by txid and index.
 * @returns {{txid: string, index: number}|null} The outpoint.
 */
function requestedOutpoint(req) {
  const txid = req.params.txid || req.query.txid;
  const index = req.params.index ?? req.query.index;
  if (!txid || index === undefined || !/^(0|[1-9][0-9]{0,9})$/.test(String(index))) return null;
  const n = Number(index);
  return n <= 0xffffffff ? { txid, index: n } : null;
}

/**
 * To get the identity key in force for a fluxnode collateral, at the chain's tip or at a height.
 * @param {object} req Request, naming the collateral by txid and index, and optionally a height.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getIdentityKey(req, res) {
  const outpoint = requestedOutpoint(req);
  const height = req.params.height ?? req.query.height;

  if (!outpoint) {
    response = messageHelper.createErrorMessage('The collateral\'s txid and index are required');
  } else if (height !== undefined && height !== '' && !/^[0-9]+$/.test(String(height))) {
    response = messageHelper.createErrorMessage('The height is a block height');
  } else {
    const params = [outpoint.txid, outpoint.index];
    if (height !== undefined && height !== '') params.push(Number(height));
    response = await daemonServiceUtils.executeCall('getidentitykey', params);
  }

  return res ? res.json(response) : response;
}

/**
 * To get a fluxnode collateral's identity state: its keys in force, a pending pair, the changes
 * left, and its collateral key where the chain has it. The only call that shows the pending pair
 * of a collateral never on the list.
 * @param {object} req Request, naming the collateral by txid and index.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getIdentityState(req, res) {
  const outpoint = requestedOutpoint(req);

  if (!outpoint) {
    response = messageHelper.createErrorMessage('The collateral\'s txid and index are required');
  } else {
    response = await daemonServiceUtils.executeCall('getidentitystate', [outpoint.txid, outpoint.index]);
  }

  return res ? res.json(response) : response;
}

/**
 * To get start list.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getStartList(req, res) {
  const rpccall = 'getstartlist';

  response = await daemonServiceUtils.executeCall(rpccall);

  return res ? res.json(response) : response;
}

/**
 * To get node outputs. Only accessible by admins.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getFluxNodeOutputs(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR, authOf(req));
  if (authorized !== true) {
    response = messageHelper.errUnauthorizedMessage();
    return res ? res.json(response) : response;
  }
  const rpccall = 'getzelnodeoutputs'; // getfluxnodeoutputs
  response = await daemonServiceUtils.executeCall(rpccall);

  return res ? res.json(response) : response;
}

/**
 * To start deterministic node. Alias required as a parameter for RPC call if not already specified. Optional lock wallet configuration can be included as a parameter for RPC call. Only accessible by admins.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function startDeterministicFluxNode(req, res) {
  let { alias, lockwallet } = req.params;
  alias = alias || req.query.alias;
  lockwallet = lockwallet ?? req.query.lockwallet ?? false;
  lockwallet = serviceHelper.ensureBoolean(lockwallet);
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR, authOf(req));
  if (authorized === true) {
    const rpccall = 'startdeterministiczelnode'; // startdeterministicfluxnode
    const rpcparameters = [];
    rpcparameters.push(alias);
    rpcparameters.push(lockwallet);

    response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);
  } else {
    response = messageHelper.errUnauthorizedMessage();
  }

  return res.json(response);
}

/**
 * To start node. Set and lock wallet configurations required as parameters for RPC call if not already specified. Optional alias can be included as a parameter for RPC call. Only accessible by admins.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function startFluxNode(req, res) {
  let { set, lockwallet, alias } = req.params;
  set = set || req.query.set;
  lockwallet = lockwallet ?? req.query.lockwallet;
  alias = alias || req.query.alias;
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR, authOf(req));
  if (authorized === true) {
    const rpccall = 'startzelnode'; // startfluxnode
    const rpcparameters = [];
    rpcparameters.push(set);
    rpcparameters.push(lockwallet);
    if (alias) {
      rpcparameters.push(alias);
    }

    response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);
  } else {
    response = messageHelper.errUnauthorizedMessage();
  }

  return res.json(response);
}

/**
 * To view list of deterministic nodes. Optional filter can be included as a parameter for RPC call.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function viewDeterministicFluxNodeList(req, res) {
  let { filter, useCache } = req.params;
  filter = filter || req.query.filter;
  useCache = (useCache || req.query.useCache) ?? false;

  const rpccall = 'viewdeterministiczelnodelist'; // viewdeterministicfluxnodelist
  const rpcparameters = [];
  if (filter) {
    rpcparameters.push(filter);
  }

  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters, { useCache });

  return res ? res.json(response) : response;
}

/**
 * To show current node winner.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function fluxNodeCurrentWinner(req, res) {
  const rpccall = 'zelnodecurrentwinner'; // fluxnodecurrentwinner

  response = await daemonServiceUtils.executeCall(rpccall);

  return res ? res.json(response) : response;
}

/**
 * To create a fluxnode confirmation transaction. The node re-confirms itself on
 * chain with its own node identity; no wallet funds are involved, which is why
 * this lives here and not with the wallet RPCs FluxOS no longer exposes.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function createConfirmationTransaction(req, res) {
  const rpccall = 'createconfirmationtransaction';

  // Never answered from the cache: it takes no parameters, so a cached answer is
  // the last confirmation's and this one is never sent.
  response = await daemonServiceUtils.executeCall(rpccall, [], { useCache: false });

  return res ? res.json(response) : response;
}

module.exports = {
  createConfirmationTransaction,
  createFluxNodeKey,
  getFluxNodeCount,
  getFluxNodeOutputs,
  getFluxNodeStatus,
  getFluxNodeStatusApi,
  listFluxNodeConf,
  listFluxNodeDelegates,
  getIdentityKey,
  getIdentityState,
  listFluxNodes,
  startDeterministicFluxNode,
  startFluxNode,
  viewDeterministicFluxNodeList,
  fluxNodeCurrentWinner,
  getDOSList,
  getStartList,
};
