// The copies of an app, other than this node's, that a copy leaving may rely on.
//
// A copy that wants to leave marks itself leaving first (appsRuntimeState.setLeaving),
// then counts here. A copy is counted when, at the time of the count:
//
// - when the count asks for copies in the region, this node's location table places
//   it in the app's region (an address the table cannot place is not counted);
// - it holds the app: for an app with synced data, this node's syncthing has it
//   connected and holding every synced folder in full, and it has not announced its
//   shutdown; for an app with none, it says it holds one of the app's components;
// - it says, signed over a challenge this count carries, that it is not leaving the
//   app. A node that does not answer, cannot be proven to be the node at the
//   address, or does not say, is not counted.
//
// Of two copies that both mark and then count, the second to count sees the
// first's mark and does not count it, so two copies cannot each rely on the other.

const log = require('../../lib/log');
const registryManager = require('../appDatabase/registryManager');
const peerIdentityService = require('../peerIdentityService');
const syncthingService = require('../syncthingService');
const ipLocationStore = require('../appPlacement/ipLocationStore');
const placementFeasibility = require('../appPlacement/placementFeasibility');
const appEvacuationSafety = require('./appEvacuationSafety');
const dockerService = require('../dockerService');
const { extractIp, socketAddressesMatch, normalizeSocketAddress } = require('../utils/socketAddressUtils');

const ASK_TIMEOUT_MS = 10 * 1000;

/**
 * Whether this node's location table places an address in the app's region.
 * @param {string} address A copy's socket address.
 * @param {Array<string>} geolocation The app's geolocation entries.
 * @returns {Promise<boolean>}
 */
async function placedInRegion(address, geolocation) {
  if (!Array.isArray(geolocation) || !geolocation.length) return true;
  const hit = await ipLocationStore.lookup(extractIp(address)).catch(() => null);
  if (!hit?.continentCode || !hit.countryCode) return false;
  return placementFeasibility.nodeLocationMatchesGeolocation(
    { continentCode: hit.continentCode, countryCode: hit.countryCode, region: hit.region ?? null },
    geolocation,
  );
}

/**
 * The syncthing device this node has configured for each copy, by the copy's
 * address (devices are named ip:port).
 * @returns {Promise<Map<string, string>>} deviceID by normalized address
 */
async function devicesByAddress() {
  const config = await syncthingService.getConfig();
  const devices = new Map();
  (config?.devices || []).forEach((device) => {
    const address = normalizeSocketAddress(device.name);
    if (address && device.deviceID) devices.set(address, device.deviceID);
  });
  return devices;
}

/**
 * Whether this node's syncthing has a device connected and holding every folder
 * in full.
 * @param {string} deviceID
 * @param {Array<string>} folderIds
 * @returns {Promise<boolean>}
 */
async function holdsEveryFolder(deviceID, folderIds) {
  // eslint-disable-next-line no-restricted-syntax
  for (const folder of folderIds) {
    // eslint-disable-next-line no-await-in-loop
    const { completion = 0, remoteState = 'unknown' } = await syncthingService.getDbCompletion({ folder, device: deviceID })
      .catch(() => ({}));
    if (remoteState !== 'valid' || completion !== 100) return false;
  }
  return true;
}

/**
 * What a copy says of the app, signed: whether it holds one of its components and
 * whether it is leaving it. Null when it cannot be proven to have said.
 * @param {string} address
 * @param {string} appName
 * @param {Array<string>} containerNames The app's components as docker names them.
 * @returns {Promise<{holds: boolean, leaving: boolean}|null>}
 */
async function askCopy(address, appName, containerNames) {
  const asked = await peerIdentityService.askSigned(
    address,
    '/apps/heldcomponents',
    peerIdentityService.AnswerPurpose.HELD_COMPONENTS,
    {},
    { timeout: ASK_TIMEOUT_MS },
  );
  if (asked.verdict !== peerIdentityService.IdentityVerdict.VERIFIED) return null;
  const { held, leaving } = asked.answer;
  if (!Array.isArray(held) || !Array.isArray(leaving)) return null;
  return {
    holds: containerNames.some((name) => held.includes(name)),
    leaving: leaving.includes(appName),
  };
}

/**
 * The copies of an app, other than this node's, that are staying.
 * @param {object} spec The app's global specification.
 * @param {string} localSocketAddr This node's address.
 * @param {object} deps
 * @param {function(): Promise<Set<string>>} deps.shuttingDownDevices Devices that
 *   have announced their shutdown.
 * @param {boolean} [deps.inRegion] Count only copies placed in the app's region.
 * @returns {Promise<{staying: string[], considered: number, reasons: object}>}
 *   `staying` the addresses counted; `reasons` how many were passed over, by why
 */
async function stayingCopies(spec, localSocketAddr, { shuttingDownDevices, inRegion = true }) {
  const reasons = {
    outsideRegion: 0, noDevice: 0, notHolding: 0, unproven: 0, leaving: 0,
  };
  const locations = (await registryManager.appLocation(spec.name))
    .filter((location) => !socketAddressesMatch(location.ip, localSocketAddr));
  const synced = appEvacuationSafety.syncedComponents(spec);
  const containerNames = (spec.version >= 4 && Array.isArray(spec.compose)
    ? spec.compose.map((component) => `${component.name}_${spec.name}`)
    : [spec.name]).map((identifier) => dockerService.getAppIdentifier(identifier));
  const devices = synced.length ? await devicesByAddress() : new Map();
  const excluded = synced.length ? await shuttingDownDevices() : new Set();

  const staying = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const location of locations) {
    const address = normalizeSocketAddress(location.ip);
    // eslint-disable-next-line no-await-in-loop
    if (inRegion && !(await placedInRegion(address, spec.geolocation))) {
      reasons.outsideRegion += 1;
      // eslint-disable-next-line no-continue
      continue;
    }
    if (synced.length) {
      const deviceID = devices.get(address);
      if (!deviceID || excluded.has(deviceID)) {
        reasons.noDevice += 1;
        // eslint-disable-next-line no-continue
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      if (!(await holdsEveryFolder(deviceID, synced.map((component) => component.folderId)))) {
        reasons.notHolding += 1;
        // eslint-disable-next-line no-continue
        continue;
      }
    }
    // eslint-disable-next-line no-await-in-loop
    const said = await askCopy(address, spec.name, containerNames).catch((error) => {
      log.warn(`stayingCopies - ${spec.name}: ${address} could not be asked: ${error.message}`);
      return null;
    });
    if (!said) {
      reasons.unproven += 1;
    } else if (said.leaving) {
      reasons.leaving += 1;
    } else if (!synced.length && !said.holds) {
      reasons.notHolding += 1;
    } else {
      staying.push(address);
    }
  }
  return { staying, considered: locations.length, reasons };
}

module.exports = {
  stayingCopies,
  placedInRegion,
};
