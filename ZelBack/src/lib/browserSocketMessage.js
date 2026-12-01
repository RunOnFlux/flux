/**
 * How a node writes a message to a browser waiting on /ws/id, /ws/sign or /ws/payment.
 *
 * A browser that offers the `flux-json` subprotocol is sent JSON. Every other client is
 * sent the form encoding browsers parse with qs: nested fields as `data[name]`, every
 * byte but `A-Z a-z 0-9 - _ . ~` percent-encoded, an undefined field left out, null as an
 * empty value, a Date as its ISO time.
 */

const JSON_SUBPROTOCOL = 'flux-json';

function encodeComponent(text) {
  return encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function appendPairs(pairs, key, value) {
  if (value === undefined) return;
  if (value === null) {
    pairs.push(`${encodeComponent(key)}=`);
  } else if (value instanceof Date) {
    pairs.push(`${encodeComponent(key)}=${encodeComponent(value.toISOString())}`);
  } else if (typeof value === 'object') {
    Object.keys(value).forEach((name) => appendPairs(pairs, `${key}[${name}]`, value[name]));
  } else {
    pairs.push(`${encodeComponent(key)}=${encodeComponent(String(value))}`);
  }
}

/**
 * @param {object} message
 * @returns {string} the message in the form encoding
 */
function formEncoded(message) {
  const pairs = [];
  Object.keys(message).forEach((name) => appendPairs(pairs, name, message[name]));
  return pairs.join('&');
}

/**
 * @param {{protocol: string}} ws - the browser's socket
 * @param {object} message
 * @returns {string} the message as that socket agreed to read it
 */
function browserMessage(ws, message) {
  return ws.protocol === JSON_SUBPROTOCOL ? JSON.stringify(message) : formEncoded(message);
}

/**
 * The subprotocol the server accepts of those a client offers (ws `handleProtocols`):
 * `flux-json` when offered, otherwise the first offered, as ws picks with no hook. A
 * client that offers a subprotocol and is given none refuses the connection.
 * @param {Set<string>} protocols
 * @returns {string|false}
 */
function selectSubprotocol(protocols) {
  if (protocols.has(JSON_SUBPROTOCOL)) return JSON_SUBPROTOCOL;
  return protocols.values().next().value ?? false;
}

module.exports = {
  JSON_SUBPROTOCOL,
  browserMessage,
  formEncoded,
  selectSubprotocol,
};
