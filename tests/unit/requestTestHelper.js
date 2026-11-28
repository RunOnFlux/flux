const { parseText } = require('../../ZelBack/src/services/utils/requestBody');

/**
 * A request whose body the server has read, as a handler receives it.
 *
 * `body` is what the client sent: an object (sent as JSON) is the body as is; a
 * string goes through the server's own parser as a form or text body would, so
 * a JSON string and form fields read as they would on a node.
 *
 * @param {object|string} [body]
 * @param {object} [fields] - other request fields: headers, params, query, ...
 * @returns {object}
 */
function requestWithBody(body, fields = {}) {
  let parsed = {};
  let text = '';
  if (typeof body === 'string') {
    text = body;
    parsed = body === '' ? {} : parseText(body, 'form');
  } else if (body !== undefined && body !== null) {
    text = JSON.stringify(body);
    parsed = body;
  }
  return {
    headers: {}, params: {}, query: {}, ...fields, body: parsed, bodyBytes: Buffer.byteLength(text),
  };
}

module.exports = { requestWithBody };
