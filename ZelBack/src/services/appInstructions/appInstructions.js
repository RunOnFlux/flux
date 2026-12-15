const config = require('config');
const log = require('../../lib/log');
const messageHelper = require('../messageHelper');
const dbHelper = require('../dbHelper');
const fluxCommunicationMessagesSender = require('../fluxCommunicationMessagesSender');
const { APP_INSTRUCTION_LINE, parseLine } = require('@runonflux/flux-spec');
const { verifyAppInstruction } = require('@runonflux/flux-spec-backend');
const { appNameRegex } = require('../utils/appIdentity');
const globalState = require('../utils/globalState');
const fluxEventBus = require('../utils/fluxEventBus');
const registryManager = require('../appDatabase/registryManager');
const sessionAuth = require('../sessionGrants/sessionAuth');
const sessionLog = require('../sessionGrants/sessionLog');
const sessionStores = require('../sessionGrants/sessionStores');
const appInstructionStore = require('./appInstructionStore');

/**
 * App instructions: a wallet-signed change to an app on every node holding it
 * (@runonflux/flux-spec `flux-app-instruction`).
 *
 * One reaches every node by gossip (`fluxappinstruction`) from the node a website
 * posted it to (POST /apps/instruction), and a node that was away catches up on
 * the app-state sync's `appinstructions` stream. Each node verifies each
 * instruction against the app as its own registry holds it and keeps the newest of
 * each kind (appInstructionStore).
 *
 * Instructions are accepted once the network's version floor admits session grants
 * and the network's session log has started. A delegate's is accepted only while
 * this node holds every session revocation, since its delegation may have been
 * revoked.
 */

const GOSSIP_TYPE = 'fluxappinstruction';

// Called with the app's name each time an instruction new to this node is recorded.
let onRecorded = null;

/**
 * Set what is called with an app's name when an instruction for it is recorded.
 * @param {function(string): void} callback
 * @returns {void}
 */
function setOnRecorded(callback) {
  onRecorded = callback;
}

/**
 * When this network's session log starts, while the network accepts app
 * instructions: a delegation issued before it is refused.
 * @returns {Promise<number|null>} ms; null while instructions are not accepted
 */
async function instructionsFrom() {
  if (!sessionAuth.grantsSwitchedOn()) return null;
  return sessionLog.logStart();
}

/**
 * The app an instruction names, as this node's registry holds it.
 * @param {string} name - as the instruction spells it
 * @returns {Promise<{name: string, owner: string, registration: string}|null>} `name` as
 *   the registry spells it; null when the registry holds no such app
 */
async function registeredApp(name) {
  const database = dbHelper.databaseConnection().db(config.database.appsglobal.database);
  const spec = await dbHelper.findOneInDatabase(
    database,
    config.database.appsglobal.collections.appsInformation,
    { name: appNameRegex(name) },
    { projection: { _id: 0, name: 1, owner: 1 } },
  );
  if (!spec) return null;
  const registration = await registryManager.appRegistration(spec.name);
  return registration ? { name: spec.name, owner: spec.owner, registration } : null;
}

/**
 * The signed instruction's own fields, and nothing else of what came with it: the
 * verifier decides whether they are an instruction.
 * @param {object} given
 * @returns {{line: *, sig: *, delegation?: *, 'delegation-sig'?: *}}
 */
function signedInstruction(given) {
  const { line, sig, delegation } = given ?? {};
  return { line, sig, ...(delegation === undefined ? {} : { delegation, 'delegation-sig': given['delegation-sig'] }) };
}

/**
 * Verify an instruction and record it.
 *
 * One posted to this node is dated within the session window of its clock; one a peer
 * gossips or serves from its log is judged by its own dates, as every node judges it.
 * @param {object} given - `{line, sig[, delegation, delegation-sig]}`
 * @param {{posted?: boolean}} [options] - whether it was posted to this node
 * @returns {Promise<{outcome: 'recorded'|'held'}|{outcome: 'refused'|'unready', message: string}>}
 *   `recorded` when it is new to this node and is to be relayed, `held` when this node
 *   already holds it or a newer one; `unready` when this node cannot decide it yet
 */
async function recordInstruction(given, { posted = false } = {}) {
  const issuedFrom = await instructionsFrom();
  if (issuedFrom === null) return { outcome: 'unready', message: 'This network does not accept app instructions yet' };
  const signed = signedInstruction(given);
  const parsed = parseLine(signed.line, APP_INSTRUCTION_LINE);
  if (!parsed) return { outcome: 'refused', message: 'Not an app instruction line' };
  const app = await registeredApp(parsed.fields.app);
  if (!app) return { outcome: 'refused', message: `This node holds no registered app ${parsed.fields.app}` };
  if (signed.delegation !== undefined && !globalState.isSyncStreamComplete('sessionrevocations')) {
    return { outcome: 'unready', message: 'This node does not yet hold every session revocation' };
  }
  const verified = await verifyAppInstruction(signed, {
    now: Date.now(),
    network: config.network,
    app,
    teamIds: sessionAuth.teamFluxIds(),
    isDelegationRevoked: sessionStores.isDelegationRevoked,
    delegationRevokedAt: sessionStores.delegationRevokedAt,
    catchingUp: !posted,
    issuedFrom,
  });
  if (!verified.ok) return { outcome: 'refused', message: verified.message };
  const outcome = await appInstructionStore.recordInstruction(verified, signed, { name: app.name, owner: app.owner });
  if (outcome === 'recorded') {
    fluxEventBus.publish('apps:instructionRecorded', { app: app.name, line: signed.line });
    if (onRecorded) onRecorded(app.name);
  }
  return { outcome };
}

/**
 * The gossip message carrying an instruction.
 * @param {{line: string, sig: string, delegation?: string, 'delegation-sig'?: string}} signed
 * @returns {object}
 */
function instructionMessage(signed) {
  return {
    type: GOSSIP_TYPE, version: 1, ...signed, broadcastedAt: Date.now(),
  };
}

/**
 * POST /apps/instruction, body `{line, sig[, delegation, delegation-sig]}`: verify,
 * record, and broadcast to every peer.
 *
 * The line carries its own wallet signature, so the route needs no caller and a
 * repeat is harmless.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function postInstruction(req, res) {
  try {
    const result = await recordInstruction(req.body, { posted: true });
    if (result.outcome === 'refused' || result.outcome === 'unready') {
      const status = result.outcome === 'refused' ? 400 : 503;
      if (status === 503) res.setHeader('Retry-After', '30');
      res.status(status).json(messageHelper.createErrorMessage(result.message, status === 400 ? 'BadRequest' : 'ServiceUnavailable', status));
      return;
    }
    if (result.outcome === 'recorded') await fluxCommunicationMessagesSender.broadcastMessageToAll(instructionMessage(signedInstruction(req.body)));
    res.json(messageHelper.createSuccessMessage(result.outcome === 'recorded' ? 'Instruction recorded and broadcast' : 'Instruction already held'));
  } catch (error) {
    log.error(error);
    res.status(503).json(messageHelper.createErrorMessage('Node could not record the instruction', 'ServiceUnavailable', 503));
  }
}

/**
 * GET /apps/instructions/:appname: what a website needs to build and date an
 * instruction, and the app's instructions on every node.
 *
 * `nodeTime` is this node's clock (the date of a new instruction is instructionDate
 * of it and the newest date held); `app` and `components` are the instructions this
 * node holds, each `{date, line, sig}`; `instances` are the nodes holding the app, each
 * with what it reports of the instructions it follows (instructionReport).
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function getInstructions(req, res) {
  try {
    const app = await registeredApp(req.params.appname);
    if (!app) {
      res.status(404).json(messageHelper.createErrorMessage(`This node holds no registered app ${req.params.appname}`, 'NotFound', 404));
      return;
    }
    const record = await appInstructionStore.instructionRecord(app.name);
    const locations = await registryManager.appLocation(app.name);
    res.json(messageHelper.createDataMessage({
      nodeTime: Date.now(),
      name: app.name,
      registration: app.registration,
      app: appInstructionStore.current(record?.app),
      components: Object.fromEntries(Object.entries(record?.components ?? {})
        .map(([component, part]) => [component, appInstructionStore.current(part)])),
      instances: locations.map(({
        ip, instructionsApplied, instructionsOverridden, ownerStopped,
      }) => ({
        ip,
        ...(instructionsApplied === undefined ? {} : { instructionsApplied }),
        ...(instructionsOverridden === undefined ? {} : { instructionsOverridden }),
        ...(ownerStopped === undefined ? {} : { ownerStopped }),
      })),
    }));
  } catch (error) {
    log.error(error);
    res.status(503).json(messageHelper.createErrorMessage('Node could not read the app\'s instructions', 'ServiceUnavailable', 503));
  }
}

module.exports = {
  GOSSIP_TYPE,
  getInstructions,
  instructionMessage,
  instructionsFrom,
  postInstruction,
  recordInstruction,
  registeredApp,
  setOnRecorded,
  signedInstruction,
};
