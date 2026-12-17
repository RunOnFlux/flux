// What an app's other holders are doing for its update, asked of each directly. The rule that
// reads the answers is updateRollout's (see the head of that file).
const config = require('config');
const log = require('../../lib/log');
const dbHelper = require('../dbHelper');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const peerIdentityService = require('../peerIdentityService');
const serviceHelper = require('../serviceHelper');
const messageHelper = require('../messageHelper');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const { socketAddressesMatch } = require('../utils/socketAddressUtils');
const { globalAppsLocations } = require('../utils/appConstants');

const PATH = '/apps/updatestate';
// Every holder is asked at once; one that has not answered in this time is unanswered.
const ASK_TIMEOUT_MS = 10 * 1000;

/**
 * POST /apps/updatestate: what this node is doing for an app's update, signed over the challenge
 * the body carries. `doing` is 'switching', 'shrinking' or null; `down` whether the app's
 * containers are down for it.
 * @param {object} req Request, body `{ appName, challenge }`.
 * @param {object} res Response.
 * @returns {Promise<object>}
 */
async function updateStateAnswer(req, res) {
  try {
    const body = serviceHelper.ensureObject(req?.body) || {};
    if (typeof body.appName !== 'string' || !body.appName) {
      return res.json(messageHelper.createErrorMessage('appName is required'));
    }
    const seal = peerIdentityService.answerSealer(peerIdentityService.AnswerPurpose.UPDATE_STATE, body);
    const { doing, down } = await appsRuntimeState.updateIntent(body.appName);
    return res.json(messageHelper.createDataMessage(await seal({ appName: body.appName, doing, down })));
  } catch (error) {
    log.error(`updateStateAnswer - ${error.message}`);
    return res.json(messageHelper.createErrorMessage(error.message, error.name, error.code));
  }
}

/**
 * Asks every other holder of an app, on this node's location list, what it is doing for the
 * app's update. A holder that does not answer in ASK_TIMEOUT_MS, answers unsigned, or answers
 * about another app is `unanswered`.
 * @param {string} appName
 * @returns {Promise<Array<{ip: string, doing?: (string|null), down?: boolean, unanswered?: boolean}>>}
 */
async function askHolders(appName) {
  const own = fluxNetworkHelper.getKnownLocalSocketAddress();
  const database = dbHelper.databaseConnection().db(config.database.appsglobal.database);
  const rows = await dbHelper.findInDatabase(database, globalAppsLocations, { name: appName }, { projection: { _id: 0, ip: 1 } });
  const peers = [...new Set(rows.map((row) => row.ip).filter((ip) => ip && !(own && socketAddressesMatch(ip, own))))];
  return Promise.all(peers.map(async (ip) => {
    const asked = await peerIdentityService.askSigned(
      ip,
      PATH,
      peerIdentityService.AnswerPurpose.UPDATE_STATE,
      { appName },
      { timeout: ASK_TIMEOUT_MS },
    ).catch((error) => ({ verdict: 'failed', reason: error.message }));
    const answer = asked.verdict === peerIdentityService.IdentityVerdict.VERIFIED ? asked.answer : null;
    if (!answer || answer.appName !== appName) return { ip, unanswered: true };
    return { ip, doing: answer.doing ?? null, down: answer.down === true };
  }));
}

module.exports = {
  PATH,
  askHolders,
  updateStateAnswer,
};
