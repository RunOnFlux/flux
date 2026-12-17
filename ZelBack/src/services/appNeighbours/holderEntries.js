// A holder's entry as it travels between an app's holders: a broadcast frame of type
// `fluxappholder`, signed by the holder it is about, naming the app, the holder's address and
// its state. It is checked as any broadcast is (fluxCommunicationUtils.verifyBroadcasts): the
// signer is the node the list shows at that address, and it is not dated ahead. It travels only
// to the app's holders, never over peer connections.

const fluxBroadcastHelper = require('../utils/fluxBroadcastHelper');
const fluxCommunicationUtils = require('../fluxCommunicationUtils');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const { isEntry } = require('./holderTable');
const { MAX_APP_NAME_LENGTH } = require('../utils/appConstants');

const TYPE = 'fluxappholder';
// A frame is a few hundred bytes; a version 2 frame carries a certificate.
const MAX_FRAME_BYTES = 4096;
const APP_NAME = new RegExp(`^[a-zA-Z0-9]{1,${MAX_APP_NAME_LENGTH}}$`);

/**
 * This node's entry about itself for an app, signed.
 * @param {string} appName
 * @param {{state: string, op: (string|null), operation: (string|null)}} entry
 * @returns {Promise<object|null>} The frame, or null when this node cannot sign or does not
 *   know its address.
 */
async function signEntry(appName, { state, op, operation }) {
  const ip = await fluxNetworkHelper.getLocalSocketAddress();
  if (!ip) return null;
  const serialised = await fluxBroadcastHelper.serialiseAndSignFluxBroadcast({
    type: TYPE, app: appName, ip, state, op, operation,
  });
  return serialised ? JSON.parse(serialised) : null;
}

/**
 * What a frame says, once it is shown to be signed by the holder it is about.
 * @param {object} frame
 * @returns {Promise<{appName: string, holder: string, entry: object, signedAt: number}|null>}
 *   `holder` the signer's collateral; null for a frame that is malformed, too large, or not
 *   signed by the node the list shows at its address.
 */
async function checkFrame(frame) {
  const data = frame?.data;
  if (!data || data.type !== TYPE || typeof data.app !== 'string' || !APP_NAME.test(data.app) || typeof data.ip !== 'string') return null;
  if (!Number.isSafeInteger(frame.timestamp)) return null;
  const entry = { state: data.state, op: data.op, operation: data.operation };
  if (!isEntry(entry)) return null;
  if (Buffer.byteLength(JSON.stringify(frame)) > MAX_FRAME_BYTES) return null;
  const [{ result }] = await fluxCommunicationUtils.verifyBroadcasts([frame]);
  if (result !== fluxCommunicationUtils.VerifyResult.OK) return null;
  const holder = frame.version === 2 ? frame.from : await fluxCommunicationUtils.collateralAt(data.ip);
  if (!holder) return null;
  return {
    appName: data.app, holder, entry, signedAt: frame.timestamp,
  };
}

module.exports = {
  TYPE,
  MAX_FRAME_BYTES,
  signEntry,
  checkFrame,
};
