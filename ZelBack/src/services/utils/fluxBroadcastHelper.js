const serviceHelper = require('../serviceHelper');
const { nodeSigner } = require('./nodeSigner');
const { validPath } = require('./networkPath');

/**
 * A signature over a message, as this node - or null when it cannot sign.
 *
 * @param {string} message
 * @param {string} [privatekey] - an explicit key, otherwise the daemon config's
 * @returns {Promise<string|null>}
 */
async function getFluxMessageSignature(message, privatekey) {
  const signer = await nodeSigner(privatekey);
  return signer ? signer.sign(message) : null;
}

/**
 * A broadcast, serialised and signed by `signer` - or null when the signature fails.
 * @param {object} signer From utils/nodeSigner.js.
 * @param {object|string} dataToBroadcast
 * @returns {Promise<string|null>} the message to put on the wire
 */
async function signFluxBroadcast(signer, dataToBroadcast) {
  const { version } = signer;
  const timestamp = Date.now();
  const message = serviceHelper.ensureString(dataToBroadcast);
  const signature = await signer.sign(version === 2 ? version + signer.from + message + timestamp : version + message + timestamp);
  if (!signature) return null;

  return JSON.stringify({
    version,
    timestamp,
    ...(version === 2 ? { from: signer.from, cert: signer.cert } : { pubKey: signer.pubKey }),
    signature,
    data: dataToBroadcast,
  });
}

/**
 * A broadcast, serialised and signed as this node - or null when it cannot sign.
 *
 * Null rather than a message carrying null where the key and signature go.
 * Every peer refuses such a message without a word, so sending it costs each
 * of them a signature check for nothing and tells this node nothing the
 * signer's own warning did not. A caller handed null sends nothing.
 *
 * @param {object|string} dataToBroadcast
 * @param {string} [privatekey] - an explicit node key, otherwise this node's
 * @returns {Promise<string|null>} the message to put on the wire
 */
async function serialiseAndSignFluxBroadcast(dataToBroadcast, privatekey) {
  const signer = await nodeSigner(privatekey);
  return signer ? signFluxBroadcast(signer, dataToBroadcast) : null;
}

/**
 * What signs a broadcast: the sender's collateral and certificate in version 2,
 * its public key in version 1. A frame's other fields are its sender's alone, so
 * nothing a node keeps or passes on carries them.
 * @param {object} frame
 * @returns {{version: number, timestamp: number, pubKey: string, signature: string}
 *   |{version: 2, timestamp: number, from: string, cert: string, signature: string}}
 */
function envelopeOf({
  version, timestamp, pubKey, from, cert, signature,
}) {
  if (version === 2) {
    return {
      version, timestamp, from, cert, signature,
    };
  }
  return {
    version, timestamp, pubKey, signature,
  };
}

/**
 * The name a signed message's sender signs under: its collateral in version 2,
 * its public key in version 1. A signer from utils/nodeSigner.js is named the
 * same way.
 * @param {{version: number, pubKey?: string, from?: string}} signed
 * @returns {string|undefined}
 */
function signerName(signed) {
  return signed.version === 2 ? signed.from : signed.pubKey;
}

/**
 * A broadcast as a node holds and passes it on: what is signed, and the path it took.
 * @param {object} frame
 * @returns {object}
 */
function signedBroadcast(frame) {
  return { ...envelopeOf(frame), data: frame.data, networkPath: validPath(frame.networkPath) };
}

module.exports = {
  envelopeOf,
  signerName,
  signedBroadcast,
  serialiseAndSignFluxBroadcast,
  signFluxBroadcast,
  getFluxMessageSignature,
};
