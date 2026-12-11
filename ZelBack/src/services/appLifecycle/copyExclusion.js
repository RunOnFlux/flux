// Keeping a replaced g: primary's writes from every copy.
//
// A primary that is cut off, or whose host froze, may still be writing when a
// standby takes its place, and whatever it wrote while gone can reach the new
// primary later - directly, or through any other holder that still shares the
// folder with it, since every holder passes on what it receives. So the node that
// takes the app over takes the old one out of the app's g: folders, on itself and
// on every other holder (POST /apps/copyexclusion), before it starts the app.
//
// Making a folder receive-only does not withdraw what it already sent: changes it
// scanned while it was sending are in its index and win once it is back. So an
// excluded holder is let back only after it has dropped its g: folders, sync
// records and all, and taken them back as receive-only: its own writes are then
// local changes, reverted to the new primary's copy. Each holder asks it, on every
// election pass, through the signed held-components answer, and tells it to reset
// when it has not.

const log = require('../../lib/log');
const fluxEventBus = require('../utils/fluxEventBus');
const globalState = require('../utils/globalState');
const messageHelper = require('../messageHelper');
const serviceHelper = require('../serviceHelper');
const peerIdentityService = require('../peerIdentityService');
const syncthingService = require('../syncthingService');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const registryManager = require('../appDatabase/registryManager');
const appReconciler = require('../appMonitoring/appReconciler');
const syncthingFolderWrites = require('../appMonitoring/syncthingFolderWrites');
const { signedPeerRequest } = require('../appMonitoring/peerFolderLiveness');
const { nodeCallerOf } = require('../utils/privileges');
const { normalizeSocketAddress, socketAddressesMatch } = require('../utils/socketAddressUtils');
const primaryRole = require('./primaryRole');

const ASK_TIMEOUT_MS = 10000;

/**
 * Drops this node's g: folders of an app and has them taken back as receive-only:
 * the folder monitor creates a folder it finds missing as a new receiving copy,
 * which takes the holders' data and reverts its own changes.
 * @param {string} appName
 * @param {Array<{identifier: string, appId: string}>} members
 * @returns {Promise<boolean>} Whether every folder was dropped.
 */
async function resetFolders(appName, members) {
  const dropped = await Promise.all(members.map(async ({ appId }) => {
    const response = await syncthingFolderWrites.deleteFolder(appId).catch(() => null);
    const gone = response?.status === 'success' || response?.data?.httpStatus === 404;
    if (gone) globalState.receiveOnlySyncthingAppsCache.set(appId, { restarted: false, numberOfExecutions: 0 });
    return gone;
  }));
  if (!dropped.every(Boolean)) return false;
  await appsRuntimeState.recordFolderReset(appName);
  log.info(`copyExclusion - ${appName}: dropped its g: folders; they come back receiving the holders' copy`);
  fluxEventBus.publish('copy:reset', { appName, folders: members.map(({ appId }) => appId) });
  return true;
}

/**
 * Takes a holder out of this node's g: folders of an app, recorded and at once.
 * @param {string} appName
 * @param {Array<{identifier: string, appId: string}>} members
 * @param {string} peer The holder's socket address.
 * @returns {Promise<void>} Rejects when the exclusion cannot be recorded.
 */
async function excludeHere(appName, members, peer) {
  const address = normalizeSocketAddress(peer);
  await appsRuntimeState.excludeCopy(appName, address);
  const devices = await syncthingService.getConfigDevices().catch(() => null);
  const deviceID = Array.isArray(devices) ? devices.find((device) => device.name === address)?.deviceID : undefined;
  if (deviceID) {
    await Promise.all(members.map(async ({ appId }) => {
      const folder = await syncthingFolderWrites.folderConfig(appId).catch(() => null);
      if (!folder?.devices?.some((device) => device.deviceID === deviceID)) return;
      await syncthingFolderWrites.patchFolder(appId, { devices: folder.devices.filter((device) => device.deviceID !== deviceID) });
    }));
  }
  log.warn(`copyExclusion - ${appName}: ${address} is out of its g: folders until it has reset them`);
  fluxEventBus.publish('copy:excluded', { appName, peer: address });
}

async function askHolder(holder, path, purpose, fields, localSocketAddr) {
  return peerIdentityService.askSigned(
    holder,
    path,
    purpose,
    async (challenge) => (await signedPeerRequest(holder, challenge, (version) => ({
      ...fields, [version === 2 ? 'asker' : 'from']: localSocketAddr,
    }))) ?? {},
    { timeout: ASK_TIMEOUT_MS },
  );
}

/**
 * Takes holders this node counted free by their silence out of the app's g:
 * folders, here and on every other holder, before this node starts the app.
 * @param {string} appName
 * @param {Array<{identifier: string, appId: string}>} members
 * @param {string[]} peers
 * @param {string} localSocketAddr
 * @returns {Promise<boolean>} Whether they are out here: the start waits until they are.
 */
async function excludeEverywhere(appName, members, peers, localSocketAddr) {
  try {
    // eslint-disable-next-line no-restricted-syntax
    for (const peer of peers) await excludeHere(appName, members, peer);
  } catch (error) {
    log.error(`copyExclusion - ${appName}: the exclusion could not be recorded, not starting: ${error.message}`);
    return false;
  }
  const locations = await registryManager.appLocation(appName).catch(() => []);
  const holders = locations.map((location) => location.ip)
    .filter((ip) => !socketAddressesMatch(ip, localSocketAddr) && !peers.some((peer) => socketAddressesMatch(ip, peer)));
  await Promise.all(peers.flatMap((peer) => holders.map(async (holder) => {
    const asked = await askHolder(holder, '/apps/copyexclusion', peerIdentityService.AnswerPurpose.COPY_EXCLUSION, {
      folder: members[0].appId, peer: normalizeSocketAddress(peer),
    }, localSocketAddr).catch((error) => ({ verdict: 'error', reason: error.message }));
    const done = asked.verdict === peerIdentityService.IdentityVerdict.VERIFIED && asked.answer?.excluded === normalizeSocketAddress(peer);
    if (!done) log.warn(`copyExclusion - ${appName}: ${holder} did not confirm taking ${peer} out of its folders (${asked.verdict})`);
  })));
  return true;
}

async function runsHere(identifier) {
  if (primaryRole.isPrimary(identifier)) return true;
  const actual = await appReconciler.dockerActual(identifier).catch(() => null);
  return actual === null || actual.running === true;
}

/**
 * Lets back every holder this node excluded from an app once it has reset its g:
 * folders since; tells one that answers and has not that it was replaced.
 * @param {string} appName
 * @param {Array<{identifier: string, appId: string}>} members
 * @param {string} localSocketAddr
 * @returns {Promise<void>}
 */
async function readmitPass(appName, members, localSocketAddr) {
  const excluded = await appsRuntimeState.excludedCopiesOf(appName);
  // eslint-disable-next-line no-restricted-syntax
  for (const { peer, since } of excluded) {
    // eslint-disable-next-line no-await-in-loop
    const asked = await peerIdentityService.askSigned(peer, '/apps/heldcomponents', peerIdentityService.AnswerPurpose.HELD_COMPONENTS, {}, { timeout: ASK_TIMEOUT_MS })
      .catch(() => null);
    if (asked?.verdict !== peerIdentityService.IdentityVerdict.VERIFIED) continue;
    const resetAt = asked.answer?.reset?.[appName];
    if (resetAt && new Date(resetAt) > new Date(since)) {
      // eslint-disable-next-line no-await-in-loop
      await appsRuntimeState.readmitCopy(appName, peer);
      log.info(`copyExclusion - ${appName}: ${peer} reset its folders; it is let back in`);
      fluxEventBus.publish('copy:readmitted', { appName, peer });
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    await askHolder(peer, '/apps/copyexclusion', peerIdentityService.AnswerPurpose.COPY_EXCLUSION, {
      folder: members[0].appId, peer,
    }, localSocketAddr).catch(() => null);
  }
}

// appName -> members, as the election last read them: the route answers for an
// app by one of its folders.
const knownMembers = new Map();

/**
 * Records the g: components of an app, as the election reads them each pass.
 * @param {string} appName
 * @param {Array<{identifier: string, appId: string}>} members
 */
function noteMembers(appName, members) {
  knownMembers.set(appName, members.map(({ identifier, appId }) => ({ identifier, appId })));
}

function appOfFolder(folder) {
  // eslint-disable-next-line no-restricted-syntax
  for (const [appName, members] of knownMembers) {
    if (members.some(({ appId }) => appId === folder)) return { appName, members };
  }
  return null;
}

/**
 * POST /apps/copyexclusion: another holder of the app asks this node to take a
 * holder out of the app's g: folders, or, when that holder is this node, tells
 * it that it was replaced. Replaced, it resets its g: folders unless it runs one
 * of the app's g: components: the election stands it down first, and the next
 * ask resets it. The answer is signed for the asker's challenge.
 * @param {object} req
 * @param {object} res
 * @returns {Promise<object>}
 */
async function copyExclusion(req, res) {
  try {
    const body = serviceHelper.ensureObject(req?.body) || {};
    const { folder, peer } = body;
    if (typeof folder !== 'string' || typeof peer !== 'string') throw new Error('folder and peer are required');
    const app = appOfFolder(folder);
    if (!app) throw new Error(`no g: app here holds ${folder}`);
    const seal = peerIdentityService.answerSealer(peerIdentityService.AnswerPurpose.COPY_EXCLUSION, body, nodeCallerOf(req)?.collateral);
    // eslint-disable-next-line global-require
    const { getLocalSocketAddress } = require('../fluxNetworkHelper');
    const own = await getLocalSocketAddress();
    let answer;
    if (socketAddressesMatch(peer, own)) {
      const running = (await Promise.all(app.members.map(({ identifier }) => runsHere(identifier)))).some(Boolean);
      answer = { folder, reset: running ? false : await resetFolders(app.appName, app.members) };
    } else {
      await excludeHere(app.appName, app.members, peer);
      answer = { folder, excluded: normalizeSocketAddress(peer) };
    }
    return res.json(messageHelper.createDataMessage(await seal(answer)));
  } catch (error) {
    log.error(error);
    return res.json(messageHelper.createErrorMessage(error.message || error, error.name, error.code));
  }
}

module.exports = {
  resetFolders,
  excludeHere,
  excludeEverywhere,
  readmitPass,
  noteMembers,
  copyExclusion,
};
