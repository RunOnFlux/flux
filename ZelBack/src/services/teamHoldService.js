const net = require('node:net');
const config = require('config');
const log = require('../lib/log');
const policyStore = require('./policyStore');
const nodeDosState = require('./nodeDosState');
const fluxNetworkHelper = require('./fluxNetworkHelper');
const generalService = require('./generalService');
const daemonServiceMiscRpcs = require('./daemonService/daemonServiceMiscRpcs');
const daemonServiceFluxnodeRpcs = require('./daemonService/daemonServiceFluxnodeRpcs');
const handbackTurns = require('./utils/handbackTurns');
const messageHelper = require('./messageHelper');
const { removeRunFile, writeRunFile } = require('./utils/runFile');

// The Flux team holds a node through the signed network policy.
//
// The `teamholds` document names groups of nodes. A group carries what is wrong,
// where the operator reaches the team, the chain height it holds until, whether it
// takes its nodes out of service, and the nodes it names: by collateral
// (`txhash:index`), by IP, or by IPv4 range. A node named by a group whose height
// has not passed is held:
//
//   - it takes no new apps (a placement hold);
//   - the give-up pass hands its apps back, each in its turn and only once
//     appEvacuationSafety finds it safe to remove;
//   - it stays in service, unless a group naming it has `outOfService: true`; then
//     it holds itself out of service at once. Anything else, or no field, is false.
//
// The hold is published as HOLD_FILE in /run/fluxos whenever it changes, and the
// file removed when the node is held by no group, so a service on the node learns
// of it from the file and asks FluxOS nothing.
//
// The node judges itself against the document when a bundle is adopted and at every
// chain height fluxd reports, by what fluxd lists for it. A node fluxd does not list,
// a document that is absent, or no verified policy, holds nothing. A group whose
// shape is wrong is ignored, and the others stand.

const DOCUMENT = 'teamholds';
const HOLD_FILE = 'teamhold.json';

const MATCH_KEYS = Object.freeze(['collateral', 'ip', 'cidr']);
const MAX_MESSAGE_LENGTH = 500;
// The widest IPv4 range a group may name.
const MIN_CIDR_PREFIX = 16;
const COLLATERAL = /^[0-9a-f]{64}:\d+$/;

const TURN_MS = config.fluxapps.handbackTurnMs;

// The groups holding this node, in name order, as last decided.
let holding = [];
// When this node was first held in the run of holds that stands, epoch ms.
let heldSince = null;
let installedAppsFn = null;
let stopListening = [];
// One decision at a time; a cause arriving during one is decided after it.
let deciding = null;
let decideAgain = false;
// The hold file's content as last published: null once removed, undefined before
// the first decision, so a file a previous process left is replaced or removed.
let published;

/**
 * @param {*} value
 * @returns {boolean} Whether `value` is an array of strings, each passing `valid`.
 */
function isListOf(value, valid) {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string' && valid(entry));
}

/**
 * @param {string} address A dotted IPv4 address.
 * @returns {number}
 */
function ipv4ToNumber(address) {
  return address.split('.').reduce((value, octet) => value * 256 + Number(octet), 0);
}

/**
 * @param {string} cidr
 * @returns {{network: number, prefix: number}|null} The range, or null when `cidr`
 *   is not an IPv4 range of prefix MIN_CIDR_PREFIX..32.
 */
function parseCidr(cidr) {
  const [address, prefixText, ...rest] = cidr.split('/');
  if (rest.length || !net.isIPv4(address) || !/^\d{1,2}$/.test(prefixText ?? '')) return null;
  const prefix = Number(prefixText);
  if (prefix < MIN_CIDR_PREFIX || prefix > 32) return null;
  return { network: ipv4ToNumber(address), prefix };
}

/**
 * @param {number} address
 * @param {{network: number, prefix: number}} range
 * @returns {boolean}
 */
function inRange(address, range) {
  const size = 2 ** (32 - range.prefix);
  return Math.floor(address / size) === Math.floor(range.network / size);
}

/**
 * One group of the document, checked, or null when its shape is wrong.
 * @param {string} name
 * @param {*} group
 * @returns {object|null}
 */
function parseGroup(name, group) {
  if (!group || typeof group !== 'object' || Array.isArray(group)) return null;
  const {
    message, contact, untilHeight, match,
  } = group;
  if (typeof message !== 'string' || !message.trim() || message.length > MAX_MESSAGE_LENGTH) return null;
  if (typeof contact !== 'string' || !contact.startsWith('https://')) return null;
  if (!Number.isSafeInteger(untilHeight) || untilHeight <= 0) return null;
  if (!match || typeof match !== 'object' || Array.isArray(match)) return null;
  if (Object.keys(match).some((key) => !MATCH_KEYS.includes(key))) return null;
  const collateral = match.collateral ?? [];
  const ip = match.ip ?? [];
  const cidr = match.cidr ?? [];
  if (!isListOf(collateral, (entry) => COLLATERAL.test(entry))) return null;
  if (!isListOf(ip, (entry) => net.isIPv4(entry))) return null;
  if (!isListOf(cidr, (entry) => parseCidr(entry) !== null)) return null;
  if (!collateral.length && !ip.length && !cidr.length) return null;
  return {
    group: name,
    message: message.trim(),
    contact,
    untilHeight,
    outOfService: group.outOfService === true,
    match: { collateral, ip, cidr: cidr.map(parseCidr) },
  };
}

/**
 * The document's groups that are shaped as a group must be, in name order.
 * @param {*} document The `teamholds` document, or null.
 * @returns {object[]}
 */
function parseDocument(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) return [];
  return Object.keys(document).sort().flatMap((name) => {
    const group = parseGroup(name, document[name]);
    if (!group) log.warn(`teamHold - group '${name}' in ${DOCUMENT} is malformed and holds nothing`);
    return group ? [group] : [];
  });
}

/**
 * @param {object} group A parsed group.
 * @param {{collateral: string|null, ip: string|null}} node This node as fluxd lists it.
 * @returns {boolean} Whether the group names the node.
 */
function namesNode(group, node) {
  if (node.collateral && group.match.collateral.includes(node.collateral)) return true;
  if (!node.ip || !net.isIPv4(node.ip)) return false;
  if (group.match.ip.includes(node.ip)) return true;
  const address = ipv4ToNumber(node.ip);
  return group.match.cidr.some((range) => inRange(address, range));
}

/**
 * The groups that hold a node at a height.
 * @param {object[]} groups Parsed groups.
 * @param {{collateral: string|null, ip: string|null}} node
 * @param {number} height The chain's height; 0 when unknown, when every group stands.
 * @returns {object[]}
 */
function groupsHolding(groups, node, height) {
  return groups.filter((group) => (!height || height < group.untilHeight) && namesNode(group, node));
}

/**
 * This node as fluxd lists it, or null when fluxd does not answer.
 * @returns {Promise<{collateral: string|null, ip: string|null}|null>}
 */
async function listedNode() {
  const status = await daemonServiceFluxnodeRpcs.getFluxNodeStatus();
  if (status?.status !== 'success' || !status.data) return null;
  const { collateral, ip } = status.data;
  let outpoint = null;
  if (typeof collateral === 'string' && collateral.startsWith('COutPoint(')) {
    const { txhash, txindex } = generalService.getCollateralInfo(collateral);
    outpoint = `${txhash}:${txindex}`;
  }
  const host = typeof ip === 'string' && ip ? ip.replace(/:\d+$/, '') : null;
  return { collateral: outpoint, ip: host };
}

/**
 * @param {object[]} groups
 * @returns {string} What the operator reads while the node is out of service.
 */
function outOfServiceMessage(groups) {
  const reasons = groups.map((group) => `${group.message} Contact the team: ${group.contact}`);
  return `Held out of service by the Flux team: ${reasons.join(' ')}`;
}

/**
 * Publish the hold in HOLD_FILE, or remove the file when the node is not held.
 * A write that fails is made again at the next decision.
 * @returns {Promise<void>}
 */
async function publishHold() {
  const status = getStatus();
  const content = status.held ? JSON.stringify(status) : null;
  if (content === published) return;
  if (content === null) {
    removeRunFile(HOLD_FILE);
    published = null;
    return;
  }
  if (await writeRunFile(HOLD_FILE, content)) published = content;
}

/**
 * Hold or release this node by the groups that name it.
 * @param {object[]} groups The groups holding this node.
 * @returns {Promise<void>}
 */
async function apply(groups) {
  const before = holding.map((group) => group.group).join(',');
  holding = groups;
  const after = groups.map((group) => group.group).join(',');
  if (!groups.length) {
    heldSince = null;
    fluxNetworkHelper.clearPlacementHold(fluxNetworkHelper.PlacementHoldOwner.TEAM_HOLD);
    nodeDosState.clearStickyDos(nodeDosState.StickyDosOwner.TEAM_HOLD);
    if (before) log.warn(`teamHold - released (was held by ${before})`);
    await publishHold();
    return;
  }
  heldSince ??= Date.now();
  fluxNetworkHelper.setPlacementHold(fluxNetworkHelper.PlacementHoldOwner.TEAM_HOLD, `held by the Flux team (${after})`);
  if (before !== after) log.warn(`teamHold - held by ${after}: no new apps, and its apps are handed back`);

  const outOfService = groups.filter((group) => group.outOfService);
  if (outOfService.length) {
    nodeDosState.setStickyDos(nodeDosState.StickyDosOwner.TEAM_HOLD, outOfServiceMessage(outOfService));
  } else {
    nodeDosState.clearStickyDos(nodeDosState.StickyDosOwner.TEAM_HOLD);
  }
  await publishHold();
}

/**
 * Decide once, at the chain's height now.
 * @returns {Promise<void>}
 */
async function decideOnce() {
  const groups = parseDocument(policyStore.getDocument(DOCUMENT));
  if (!groups.length) {
    await apply([]);
    return;
  }
  const node = await listedNode().catch((error) => {
    log.warn(`teamHold - could not read this node's listing: ${error.message}`);
    return null;
  });
  // Unanswered says nothing about the node: what stands, stands.
  if (!node) return;
  await apply(groupsHolding(groups, node, daemonServiceMiscRpcs.chainHeight()));
}

/**
 * Decide until no cause has arrived since the last decision began.
 * @returns {Promise<void>}
 */
async function runDecisions() {
  do {
    decideAgain = false;
    try {
      // eslint-disable-next-line no-await-in-loop
      await decideOnce();
    } catch (error) {
      log.error(`teamHold - ${error.message}`);
    }
  } while (decideAgain);
  deciding = null;
}

/**
 * Decide now, or after the decision under way.
 * @returns {Promise<void>} Settles once a decision made after this call has run.
 */
function decide() {
  if (deciding) {
    decideAgain = true;
    return deciding;
  }
  deciding = runDecisions();
  return deciding;
}

/**
 * Follow the policy and the chain. Idempotent.
 * @param {object} deps
 * @param {function(): Promise<object>} deps.installedAppsFn Lists the apps installed here.
 * @returns {Promise<void>} Settles once the first decision has run.
 */
function start(deps) {
  if (stopListening.length) return deciding ?? Promise.resolve();
  ({ installedAppsFn } = deps);
  stopListening = [
    policyStore.onBundleChanged(decide),
    daemonServiceMiscRpcs.onDaemonHeight(decide),
  ];
  return decide();
}

/**
 * Stop following. Test support and shutdown.
 */
function stop() {
  stopListening.forEach((unsubscribe) => unsubscribe());
  stopListening = [];
  installedAppsFn = null;
  holding = [];
  heldSince = null;
  published = undefined;
}

/**
 * @returns {boolean} Whether a group holds this node.
 */
function isHeld() {
  return holding.length > 0;
}

/**
 * May this node hand this app back now? The pacing half: appEvacuationSafety
 * answers whether it is safe.
 * @param {Array<{collateral: string, key: string, expireAt: Date}>} holders The app's
 *   holders by their signed announcements.
 * @param {{collateral: string, key: string}} own This node's collateral and signing key.
 * @param {number} minInstances How many instances the app is meant to have.
 * @param {{timeMs: number, previousTimeMs: number}} pass The give-up pass asking.
 * @returns {{ok: boolean, code: string, reason: string}}
 */
function mayEvacuateApp(holders, own, minInstances, pass) {
  if (!isHeld()) return { ok: false, code: 'NOT_EVACUATING', reason: 'node is not held' };
  return handbackTurns.mayHandBack(holders, own, minInstances, pass, TURN_MS);
}

/**
 * What /flux/info and /flux/teamhold report.
 * @returns {{held: boolean, since: string|null, outOfService: boolean, groups: object[]}}
 */
function getStatus() {
  return {
    held: isHeld(),
    since: heldSince === null ? null : new Date(heldSince).toISOString(),
    outOfService: nodeDosState.isStickyDosHeldBy(nodeDosState.StickyDosOwner.TEAM_HOLD),
    groups: holding.map((group) => ({
      group: group.group,
      message: group.message,
      contact: group.contact,
      untilHeight: group.untilHeight,
      outOfService: group.outOfService,
    })),
  };
}

/**
 * GET /flux/teamhold: the hold, and the apps this node still holds while held.
 * @param {object} req
 * @param {object} res
 */
async function getTeamHoldApi(req, res) {
  const status = getStatus();
  let apps = [];
  if (status.held && installedAppsFn) {
    const response = await installedAppsFn().catch(() => null);
    apps = response?.status === 'success' && Array.isArray(response.data)
      ? response.data.map((app) => app.name)
      : null;
  }
  res.json(messageHelper.createDataMessage({ ...status, apps }));
}

module.exports = {
  DOCUMENT,
  HOLD_FILE,
  decide,
  getStatus,
  getTeamHoldApi,
  groupsHolding,
  isHeld,
  mayEvacuateApp,
  parseDocument,
  start,
  stop,
};
