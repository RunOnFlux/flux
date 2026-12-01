const config = require('config');

const fluxNetworkHelper = require('../fluxNetworkHelper');
const runtimeKey = require('../daemonService/runtimeKey');
const daemonServiceMiscRpcs = require('../daemonService/daemonServiceMiscRpcs');
const fluxCommunicationUtils = require('../fluxCommunicationUtils');
const serviceHelper = require('../serviceHelper');
const verificationHelper = require('../verificationHelper');
const log = require('../../lib/log');
const fluxEventBus = require('./fluxEventBus');

/**
 * Whether this node signs in the version 2 form: from the identity upgrade's
 * activation height, as fluxd reports it, where every fluxd on the chain
 * certifies; and once minimumFluxOSAllowedVersion is at least runtimeKeySignsFrom,
 * the first release that reads it, so every node it speaks to does.
 * @returns {boolean}
 */
// Whether the last version 2 signer asked for could sign: the lapse of a
// certificate is logged once, as it is first met.
let certificateInLife = true;

function signsVersion2() {
  return daemonServiceMiscRpcs.getIdentityUpgrade()?.active === true
    && serviceHelper.semverAtLeast(config.minimumFluxOSAllowedVersion, config.runtimeKeySignsFrom);
}

/**
 * This node's identity, ready to sign - or nothing, when it has none to hand.
 *
 * The one place that asks whether this node can speak as itself. It used to be
 * asked at every call site or, more often, not asked at all: the key accessors
 * answered a failure with a value, so `pubKey` could be an Error object that is
 * truthy, is not a string, and becomes `{}` the moment it is stringified. Nine
 * callers took the public key and two of them checked it. A message carrying
 * `"pubKey":{}` is not refused by this node - it is refused by every node that
 * receives it, which is a long way from where the key went missing.
 *
 * Answers rather than throws, because the callers are spread across paths with
 * very different tolerances - one of them must never throw at all - and a
 * primitive is in no position to know which it is being used from.
 *
 * The signature can still fail on its own after this succeeds, so `sign`
 * answers null and its callers say so; a key that exists is not the same as a
 * signing operation that worked.
 *
 * Two forms. Version 2, where fluxd has certified this FluxOS's runtime key and
 * the network reads the form: the runtime key signs, and the message names the
 * node by its collateral and carries the certificate. Such a node signs with
 * nothing else, so past its certificate's expiry the answer is nothing. Version 1
 * everywhere else: the node key of the daemon config signs, and the message
 * carries its public half.
 *
 * `sender` is what a signed body carries to say who signed it.
 *
 * @param {string} [privatekey] - an explicit node key, otherwise this node's
 * @returns {Promise<
 *   {version: 1, pubKey: string, sender: {pubKey: string}, sign: (message: string) => Promise<string|null>}
 *   |{version: 2, from: string, cert: string, sender: {version: 2, from: string, cert: string}, sign: (message: string) => Promise<string|null>}
 *   |null>}
 */
async function nodeSigner(privatekey) {
  if (!privatekey && runtimeKey.certified() && signsVersion2()) {
    const certified = runtimeKey.signer();
    if (!certified) {
      fluxEventBus.count('signer:version', 'none');
      if (certificateInLife) log.warn('nodeSigner - this node cannot sign as itself until fluxd certifies its key again: its certificate has expired');
      certificateInLife = false;
      return null;
    }
    certificateInLife = true;
    const { from, cert } = certified;
    fluxEventBus.count('signer:version', '2');
    return {
      version: 2,
      from,
      cert,
      sender: { version: 2, from, cert },
      sign: async (message) => {
        const signature = certified.sign(message);
        return typeof signature === 'string' && signature ? signature : null;
      },
    };
  }

  const privKey = await fluxNetworkHelper.getFluxNodePrivateKey(privatekey);
  const pubKey = privKey && typeof privKey === 'string' ? await fluxNetworkHelper.getFluxNodePublicKey(privKey) : null;

  if (!pubKey || typeof pubKey !== 'string') {
    log.warn('nodeSigner - this node cannot sign as itself; its key is unavailable');
    return null;
  }

  fluxEventBus.count('signer:version', '1');
  return {
    version: 1,
    pubKey,
    sender: { pubKey },
    sign: async (message) => {
      const signature = verificationHelper.signMessage(message, privKey);
      return typeof signature === 'string' && signature ? signature : null;
    },
  };
}

/**
 * What a request to the node at `socketAddress` carries to say who signed it.
 * In version 2 that names the recipient too, by its collateral (`to`), so the
 * request is good at no other node.
 * @param {object} signer From nodeSigner.
 * @param {string} socketAddress The node being asked.
 * @returns {Promise<object|null>} Null when the signer is version 2 and the list
 *   shows no node at `socketAddress`.
 */
async function senderTo(signer, socketAddress) {
  if (signer.version !== 2) return signer.sender;
  const to = await fluxCommunicationUtils.collateralAt(socketAddress);
  return to ? { ...signer.sender, to } : null;
}

/**
 * `fields` as a request this node signs for the node at `socketAddress`: the
 * fields, then who signed it and, in version 2, who it is for, then the
 * signature over all of that as JSON. What says who signed comes after the
 * fields, so no field takes its place.
 * @param {object} signer From nodeSigner.
 * @param {string} socketAddress The node being asked.
 * @param {object} fields What the request carries.
 * @returns {Promise<object|null>} Null when the signer is version 2 and the list
 *   shows no node at `socketAddress`, or the signature fails.
 */
async function signedRequestTo(signer, socketAddress, fields) {
  const sender = await senderTo(signer, socketAddress);
  if (!sender) return null;
  const request = { ...fields, ...sender };
  const signature = await signer.sign(JSON.stringify(request));
  return signature ? { ...request, signature } : null;
}

/**
 * What names this node as the signer of what it signs now (fluxBroadcastHelper
 * signerName of its messages): its collateral in version 2, its node key's public
 * half in version 1.
 * @returns {Promise<string|null>} Null where this node can sign nothing.
 */
async function ownSignerName() {
  const signer = await nodeSigner();
  if (!signer) return null;
  return signer.version === 2 ? signer.from : signer.pubKey;
}

module.exports = {
  nodeSigner, ownSignerName, senderTo, signedRequestTo, signsVersion2,
};
