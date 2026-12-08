'use strict';

/**
 * Binary decoders for the fluxd ZMQ topics FluxOS subscribes to.
 *
 * Every 32-byte hash on the wire is already in display byte order: fluxd reverses
 * before publishing. Reading a hash is therefore a plain hex conversion, and adding
 * a reverse here produces a hash no RPC answer matches.
 *
 * Integers are little-endian uint32.
 */

const HASH_BYTES = 32;
const HASH_BLOCK_HEIGHT_BYTES = 36;

/**
 * Decodes a `hashblock` payload.
 * @param {Buffer} payload 32 bytes.
 * @returns {{hash: string}} Block hash in display order.
 */
function decodeHashBlock(payload) {
  if (payload.length !== HASH_BYTES) {
    throw new Error(`hashblock must be ${HASH_BYTES} bytes, got ${payload.length}`);
  }

  return { hash: payload.toString('hex') };
}

/**
 * Decodes a `hashblockheight` payload.
 * @param {Buffer} payload 36 bytes.
 * @returns {{hash: string, height: number}} Block hash in display order and its height.
 */
function decodeHashBlockHeight(payload) {
  if (payload.length !== HASH_BLOCK_HEIGHT_BYTES) {
    throw new Error(`hashblockheight must be ${HASH_BLOCK_HEIGHT_BYTES} bytes, got ${payload.length}`);
  }

  return {
    hash: payload.subarray(0, HASH_BYTES).toString('hex'),
    height: payload.readUInt32LE(HASH_BYTES),
  };
}

const DECODERS = {
  hashblock: decodeHashBlock,
  hashblockheight: decodeHashBlockHeight,
};

/**
 * Decodes a payload for the named topic.
 * @param {string} topic Topic name.
 * @param {Buffer} payload Raw payload frame.
 * @returns {object} The decoded message.
 */
function decode(topic, payload) {
  const decoder = DECODERS[topic];
  if (!decoder) throw new Error(`No decoder for topic ${topic}`);
  return decoder(payload);
}

module.exports = {
  decode,
  decodeHashBlock,
  decodeHashBlockHeight,
};
