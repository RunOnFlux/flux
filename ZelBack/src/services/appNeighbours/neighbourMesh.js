// How an app's holders hear each other's entries: each sends to its app neighbours (neighbourRing,
// over the holders its location list has), and a holder that takes a newer entry passes it on to
// its own, so an entry reaches every holder in a few hops without any holder asking every other.
//
// - A send is a signed request to a neighbour, answered signed: an answer is the neighbour's
//   proof that it took the entries. A neighbour that does not answer is passed over for the next
//   holder along the ring.
// - A holder tells its neighbours "I am your neighbour" (POST /apps/neighbour); each of them then
//   sends to it whatever its own list says, until LINK_MS after it last said so, and answers with
//   the entries it holds for the app, which is how a holder catches up.
// - Both routes answer only a confirmed node, only for an app this node holds, at most
//   REQUESTS_PER_MINUTE from one caller.
// - Nothing here uses peer connections, and nothing is sent unless an entry changes.

const config = require('config');
const log = require('../../lib/log');
const fluxEventBus = require('../utils/fluxEventBus');
const dbHelper = require('../dbHelper');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const fluxCommunicationUtils = require('../fluxCommunicationUtils');
const networkStateService = require('../networkStateService');
const peerIdentityService = require('../peerIdentityService');
const messageHelper = require('../messageHelper');
const serviceHelper = require('../serviceHelper');
const nodeSigner = require('../utils/nodeSigner');
const { nodeCallerOf } = require('../utils/privileges');
const { globalAppsLocations, localAppsInformation } = require('../utils/appConstants');
const neighbourRing = require('./neighbourRing');
const holderEntries = require('./holderEntries');
const { HolderTable } = require('./holderTable');

const ENTRIES_PATH = '/apps/holderentries';
const NEIGHBOUR_PATH = '/apps/neighbour';
const PER_SIDE = 3;
// A location row is kept this long after its last announcement; a link lasts as long.
const LINK_MS = 7500 * 1000;
const ASK_TIMEOUT_MS = 10 * 1000;
const REQUESTS_PER_MINUTE = 120;
// The most frames one request or one catch-up answer carries.
const MAX_FRAMES = 128;

const table = new HolderTable();
// appName -> collateral -> { ip, until }: holders that told this node it is their neighbour.
const links = new Map();
// caller collateral -> { minute, count }
const callers = new Map();

/**
 * The holders of an app this node's location list has, each named by the collateral the node list
 * shows at its address. A row the node list does not show is no holder.
 * @param {string} appName
 * @returns {Promise<Array<{collateral: string, ip: string}>>}
 */
async function holdersOf(appName) {
  const database = dbHelper.databaseConnection().db(config.database.appsglobal.database);
  const rows = await dbHelper.findInDatabase(database, globalAppsLocations, { name: appName }, { projection: { _id: 0, ip: 1 } });
  const ips = [...new Set(rows.map((row) => row.ip).filter(Boolean))];
  const named = await Promise.all(ips.map(async (ip) => ({ ip, collateral: await fluxCommunicationUtils.collateralAt(ip) })));
  return named.filter((holder) => holder.collateral);
}

/**
 * Whether this node holds an app.
 * @param {string} appName
 * @returns {Promise<boolean>}
 */
async function holds(appName) {
  const database = dbHelper.databaseConnection().db(config.database.appslocal.database);
  return Boolean(await dbHelper.findOneInDatabase(database, localAppsInformation, { name: appName }, { projection: { _id: 0, name: 1 } }));
}

/**
 * This node as a holder: its address and the collateral the node list shows there.
 * @returns {Promise<{ip: string, collateral: string}|null>}
 */
async function ownHolder() {
  const ip = await fluxNetworkHelper.getLocalSocketAddress();
  const collateral = ip ? await fluxCommunicationUtils.collateralAt(ip) : null;
  return collateral ? { ip, collateral } : null;
}

/**
 * The holders that told this node it is their neighbour, while their link lasts.
 * @param {string} appName
 * @param {number} now
 * @returns {Array<{collateral: string, ip: string}>}
 */
function linkedTo(appName, now) {
  const linked = links.get(appName);
  if (!linked) return [];
  [...linked].forEach(([collateral, { until }]) => {
    if (until <= now) linked.delete(collateral);
  });
  return [...linked].map(([collateral, { ip }]) => ({ collateral, ip }));
}

/**
 * A signed request to a neighbour, answered signed over its challenge.
 * @param {string} ip
 * @param {string} path
 * @param {string} purpose
 * @param {object} fields
 * @returns {Promise<object|null>} The answer, or null when the neighbour did not answer as itself.
 */
async function ask(ip, path, purpose, fields) {
  const own = await fluxNetworkHelper.getLocalSocketAddress();
  const signer = own ? await nodeSigner.nodeSigner() : null;
  if (!signer) return null;
  // The router reads the caller's address from `asker` in version 2, where `from` is the signer's
  // collateral, and from `from` in version 1.
  const asker = { [signer.version === 2 ? 'asker' : 'from']: own };
  const asked = await peerIdentityService.askSigned(ip, path, purpose, (challenge) => nodeSigner.signedRequestTo(signer, ip, {
    target: ip, timestamp: Date.now(), challenge, ...fields, ...asker,
  }), { timeout: ASK_TIMEOUT_MS }).catch((error) => ({ verdict: 'failed', reason: error.message }));
  return asked.verdict === peerIdentityService.IdentityVerdict.VERIFIED ? asked.answer : null;
}

/**
 * Sends frames about an app to this node's neighbours for it, and to the holders linked to it,
 * passing over any that does not answer for the next along the ring.
 * @param {string} appName
 * @param {object[]} frames
 * @param {Set<string>} [skip] Collaterals not to send to: the sender, the holders the frames are about.
 * @returns {Promise<number>} How many neighbours took them.
 */
async function sendFrames(appName, frames, skip = new Set()) {
  const own = await ownHolder();
  if (!own || !frames.length) return 0;
  const holders = await holdersOf(appName);
  const ipOf = new Map(holders.map((holder) => [holder.collateral, holder.ip]));
  linkedTo(appName, Date.now()).forEach(({ collateral, ip }) => ipOf.set(collateral, ip));
  const collaterals = holders.map((holder) => holder.collateral);
  const passedOver = new Set();
  const tried = new Set([own.collateral, ...skip]);
  let took = 0;
  for (;;) {
    const ring = neighbourRing.neighboursOf(appName, collaterals, own.collateral, PER_SIDE, passedOver);
    const targets = [...new Set([...ring, ...linkedTo(appName, Date.now()).map((link) => link.collateral)])]
      .filter((collateral) => !tried.has(collateral) && ipOf.has(collateral));
    if (!targets.length) return took;
    targets.forEach((collateral) => tried.add(collateral));
    // eslint-disable-next-line no-await-in-loop
    const answers = await Promise.all(targets.map((collateral) => ask(ipOf.get(collateral), ENTRIES_PATH, peerIdentityService.AnswerPurpose.HOLDER_ENTRIES, { appName, frames })));
    answers.forEach((answer, i) => {
      if (answer?.appName === appName) took += 1;
      else passedOver.add(targets[i]);
    });
  }
}

/**
 * Takes the frames about an app that are newer than the ones held, and passes those on.
 * @param {string} appName
 * @param {object[]} frames
 * @param {string|null} from The collateral of the node they came from.
 * @returns {Promise<number>} How many were newer.
 */
async function takeFrames(appName, frames, from) {
  const newer = [];
  const about = new Set(from ? [from] : []);
  for (const frame of frames.slice(0, MAX_FRAMES)) {
    // eslint-disable-next-line no-await-in-loop
    const checked = await holderEntries.checkFrame(frame);
    if (checked && checked.appName === appName
      && table.take(appName, checked.holder, checked.entry, checked.signedAt, Date.now(), frame)) {
      newer.push(frame);
      about.add(checked.holder);
    }
  }
  if (newer.length) {
    sendFrames(appName, newer, about).catch((error) => log.error(`neighbourMesh - ${appName}: entries not passed on: ${error.message}`));
  }
  return newer.length;
}

/**
 * Publishes this node's own entry for an app.
 * @param {string} appName
 * @param {{state: string, op: (string|null), operation: (string|null)}} entry
 * @returns {Promise<number>} How many neighbours took it: 0 when none did, or this node cannot sign.
 */
async function publish(appName, entry) {
  const frame = await holderEntries.signEntry(appName, entry);
  const own = await ownHolder();
  if (!frame || !own) return 0;
  table.take(appName, own.collateral, entry, frame.timestamp, Date.now(), frame);
  return sendFrames(appName, [frame], new Set([own.collateral]));
}

/**
 * Tells this node's neighbours for an app that it is theirs, and takes the entries they answer
 * with.
 * @param {string} appName
 * @returns {Promise<number>} How many neighbours answered.
 */
async function link(appName) {
  const own = await ownHolder();
  if (!own) return 0;
  const holders = await holdersOf(appName);
  const ipOf = new Map(holders.map((holder) => [holder.collateral, holder.ip]));
  const neighbours = neighbourRing.neighboursOf(appName, holders.map((holder) => holder.collateral), own.collateral, PER_SIDE)
    .filter((collateral) => ipOf.has(collateral));
  const answers = await Promise.all(neighbours.map((collateral) => ask(ipOf.get(collateral), NEIGHBOUR_PATH, peerIdentityService.AnswerPurpose.APP_NEIGHBOUR, { appName })));
  let answered = 0;
  for (let i = 0; i < answers.length; i += 1) {
    if (answers[i]?.appName === appName && Array.isArray(answers[i].frames)) {
      answered += 1;
      // eslint-disable-next-line no-await-in-loop
      await takeFrames(appName, answers[i].frames, neighbours[i]);
    }
  }
  return answered;
}

/**
 * The holder a verified node caller is: the collateral the node list shows at the address its
 * request signs. A version 2 caller was checked as listed there by the router; a version 1 caller
 * is that node only when the list holds its key there.
 * @param {object} req
 * @returns {Promise<{collateral: string, address: string}|null>}
 */
async function holderCalling(req) {
  const caller = nodeCallerOf(req);
  if (!caller || typeof caller.address !== 'string') return null;
  if (caller.collateral) return { collateral: caller.collateral, address: caller.address };
  const node = await networkStateService.getFluxnodeBySocketAddress(caller.address);
  if (!node || !caller.pubKey || node.pubkey !== caller.pubKey) return null;
  return { collateral: `${node.txhash}:${Number(node.outidx)}`, address: caller.address };
}

/**
 * Whether a caller may be answered: a listed node, within its rate.
 * @param {object} req
 * @returns {Promise<{caller: {collateral: string, address: string}}|{refused: object}>}
 */
async function admit(req) {
  const caller = await holderCalling(req);
  if (!caller) return { refused: messageHelper.createErrorMessage('A Flux node is required', 'Unauthorized', 401) };
  const minute = Math.floor(Date.now() / 60000);
  const count = callers.get(caller.collateral);
  const now = count?.minute === minute ? count.count + 1 : 1;
  callers.set(caller.collateral, { minute, count: now });
  if (callers.size > 10000) callers.clear();
  if (now > REQUESTS_PER_MINUTE) return { refused: messageHelper.createErrorMessage('Too many requests', 'TooManyRequests', 429) };
  return { caller };
}

/**
 * POST /apps/holderentries: frames about the holders of an app this node holds, from one of its
 * neighbours. Answered signed, naming the app, once they are taken.
 * @param {object} req Body `{ appName, frames, challenge }`.
 * @param {object} res
 * @returns {Promise<object>}
 */
async function holderEntriesAnswer(req, res) {
  try {
    const admitted = await admit(req);
    if (admitted.refused) return res.json(admitted.refused);
    const body = serviceHelper.ensureObject(req?.body) || {};
    const { appName, frames } = body;
    if (typeof appName !== 'string' || !Array.isArray(frames) || frames.length > MAX_FRAMES) {
      return res.json(messageHelper.createErrorMessage('appName and at most 128 frames are required'));
    }
    if (!await holds(appName)) return res.json(messageHelper.createErrorMessage('This node does not hold the app'));
    const newer = await takeFrames(appName, frames, admitted.caller.collateral);
    const seal = peerIdentityService.answerSealer(peerIdentityService.AnswerPurpose.HOLDER_ENTRIES, body, admitted.caller.collateral);
    return res.json(messageHelper.createDataMessage(await seal({ appName, newer })));
  } catch (error) {
    log.error(`holderEntriesAnswer - ${error.message}`);
    return res.json(messageHelper.createErrorMessage(error.message, error.name, error.code));
  }
}

/**
 * POST /apps/neighbour: a holder of an app this node holds says this node is its neighbour. This
 * node sends it every entry it passes on for the app until LINK_MS after it last said so, and
 * answers, signed, with the entries it holds for the app.
 * @param {object} req Body `{ appName, challenge }`.
 * @param {object} res
 * @returns {Promise<object>}
 */
async function neighbourAnswer(req, res) {
  try {
    const admitted = await admit(req);
    if (admitted.refused) return res.json(admitted.refused);
    const body = serviceHelper.ensureObject(req?.body) || {};
    const { appName } = body;
    if (typeof appName !== 'string') return res.json(messageHelper.createErrorMessage('appName is required'));
    if (!await holds(appName)) return res.json(messageHelper.createErrorMessage('This node does not hold the app'));
    const { collateral, address } = admitted.caller;
    if (!links.has(appName)) links.set(appName, new Map());
    links.get(appName).set(collateral, { ip: address, until: Date.now() + LINK_MS });
    const seal = peerIdentityService.answerSealer(peerIdentityService.AnswerPurpose.APP_NEIGHBOUR, body, collateral);
    return res.json(messageHelper.createDataMessage(await seal({ appName, frames: table.framesOf(appName).slice(0, MAX_FRAMES) })));
  } catch (error) {
    log.error(`neighbourAnswer - ${error.message}`);
    return res.json(messageHelper.createErrorMessage(error.message, error.name, error.code));
  }
}

/**
 * The entries this node holds about an app's holders.
 * @param {string} appName
 * @returns {Array<object>} As HolderTable.entriesOf.
 */
function entriesOf(appName) {
  return table.entriesOf(appName);
}

/**
 * Forgets an app this node no longer holds.
 * @param {string} appName
 */
function forget(appName) {
  table.forget(appName);
  links.delete(appName);
}

// What this node's table holds, per app: each holder's state and operation.
fluxEventBus.snapshot('appNeighbours', () => Object.fromEntries([...table.apps.keys()].map((appName) => [appName, table.entriesOf(appName)])));

module.exports = {
  ENTRIES_PATH,
  NEIGHBOUR_PATH,
  LINK_MS,
  MAX_FRAMES,
  publish,
  link,
  ownHolder,
  holdersOf,
  holds,
  entriesOf,
  forget,
  holderEntriesAnswer,
  neighbourAnswer,
  // For tests.
  clearForTests: () => {
    table.apps.clear();
    links.clear();
    callers.clear();
  },
};
