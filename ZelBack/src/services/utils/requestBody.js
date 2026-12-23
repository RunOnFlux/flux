const crypto = require('node:crypto');
const contentType = require('content-type');
const { getRawBody } = require('raw-body');
const messageHelper = require('../messageHelper');
const { MAX_FORM_FIELDS, formFields } = require('./formFields');

/**
 * A request's body, read once, by the route that takes it (routeBuilder), after
 * the route has decided from the request's headers whatever it can about the
 * caller.
 *
 * The raw body is read up to the route's limit; its size is kept as `req.bodyBytes`
 * and its SHA-256 as `req.bodyDigest` (a request with no body has 0 bytes and the
 * digest of the empty body).
 * It is then parsed into `req.body` by its content type:
 *
 *   - `application/json` or `application/*+json`: JSON;
 *   - `application/x-www-form-urlencoded`, `text/plain`, or no content type: JSON
 *     when the text is a JSON object or array, as browsers and nodes that
 *     stringify an object send it, otherwise form fields, on a route that takes a
 *     form;
 *   - `multipart/*`, on a route that takes an upload: not read, and `req.body` is
 *     `{}`. The route reads its own stream.
 *
 * Any other content type, a form or a multipart body on a route that takes none,
 * and a compressed body are refused with 415, a body that does not parse with 400,
 * and a form of more than MAX_FORM_FIELDS fields with 413. A body over the limit is
 * refused with 413 and one that stops arriving for BODY_IDLE_MS with 408, each with
 * the connection closed and nothing more of the body read: a declared length over
 * the limit is refused before any of it is read. A route with no body sees `{}`.
 */

/** How long a body may go without any of it arriving (nginx's client_body_timeout default). */
const BODY_IDLE_MS = 60 * 1000;

const EMPTY_DIGEST = crypto.createHash('sha256').digest();

function refuse(res, status, message, name) {
  res.status(status).json(messageHelper.createErrorMessage(message, name, status));
}

// Answers, and closes the connection rather than reading the rest of the body.
function refuseAndClose(res, status, message, name) {
  res.set('Connection', 'close');
  refuse(res, status, message, name);
}

// Whether a body's text is a JSON object or array, whatever its content type calls it.
const isJsonText = (text) => /^\s*[{[]/.test(text);

/**
 * The object a body's text carries.
 * @param {string} text
 * @param {'json'|'form'} kind
 * @returns {object|null} null for a form of more than MAX_FORM_FIELDS fields
 * @throws {SyntaxError} when the text is not a JSON object or array, for JSON
 */
function parseText(text, kind) {
  if (kind === 'form' && !isJsonText(text)) return formFields(text);
  const value = JSON.parse(text.trim());
  if (value === null || typeof value !== 'object') throw new SyntaxError('a body is a JSON object or array');
  return value;
}

/**
 * How a request's body is parsed, by its content type.
 * @param {import('express').Request} req
 * @returns {'json'|'form'|'stream'|null} null for a type no route takes
 */
function kindOf(req) {
  if (!req.headers['content-type']) return 'form';
  if (req.is('multipart/*')) return 'stream';
  if (req.is('application/json') || req.is('application/*+json')) return 'json';
  if (req.is('application/x-www-form-urlencoded') || req.is('text/plain')) return 'form';
  return null;
}

/**
 * The charset a request's content type names, in lower case; undefined when it
 * names none or its parameters do not parse.
 * @param {import('express').Request} req
 * @returns {string|undefined}
 */
function charsetOf(req) {
  try {
    return contentType.parse(req).parameters.charset?.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Parses what readBody read.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {Function} next
 * @param {boolean} form - whether the route takes form fields
 */
function parseWithin(req, res, next, form) {
  const kind = kindOf(req);
  if (kind === 'stream') {
    req.body = {};
    next();
    return;
  }
  const raw = Buffer.isBuffer(req.body) ? req.body : null;
  if (!raw || raw.length === 0) {
    req.bodyBytes = 0;
    req.bodyDigest = EMPTY_DIGEST;
    req.body = {};
    next();
    return;
  }
  if (kind === null) {
    refuse(res, 415, `A request body of type ${req.headers['content-type']} is not accepted`, 'UnsupportedMediaType');
    return;
  }
  const charset = charsetOf(req);
  if (charset && charset !== 'utf-8' && charset !== 'utf8') {
    refuse(res, 415, 'A request body is UTF-8', 'UnsupportedMediaType');
    return;
  }
  const text = raw.toString('utf8');
  if (kind === 'form' && !form && !isJsonText(text)) {
    refuse(res, 415, 'This route takes a JSON object or array, not form fields', 'UnsupportedMediaType');
    return;
  }
  req.bodyBytes = raw.length;
  req.bodyDigest = crypto.createHash('sha256').update(raw).digest();
  try {
    req.body = parseText(text, kind);
  } catch (error) {
    refuse(res, 400, `The request body does not parse: ${error.message}`, 'BadRequest');
    return;
  }
  if (req.body === null) {
    refuse(res, 413, `A form has at most ${MAX_FORM_FIELDS} fields`, 'PayloadTooLarge');
    return;
  }
  next();
}

/**
 * Reads a body whole, up to `limit` bytes, into `req.body` as a Buffer. A
 * multipart body is an upload route's to stream and is not read.
 *
 * Refused, with the connection closed and no more of the body read: a multipart
 * body on any other route, any other body on an upload route, a compressed body, a declared length over the limit
 * (before any of it is read), a body that passes the limit, and one that stops
 * arriving for BODY_IDLE_MS.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {Function} next
 * @param {{limit: number, upload: boolean}} takes - the most bytes the route
 *   takes, and whether it takes an upload
 */
function readWithin(req, res, next, { limit, upload }) {
  if (kindOf(req) === 'stream') {
    if (upload) next();
    else refuseAndClose(res, 415, 'This route takes no multipart body', 'UnsupportedMediaType');
    return;
  }
  if (upload) {
    refuseAndClose(res, 415, 'This route takes a multipart upload', 'UnsupportedMediaType');
    return;
  }
  const encoding = (req.headers['content-encoding'] || 'identity').toLowerCase();
  if (encoding !== 'identity') {
    refuseAndClose(res, 415, 'A request body is not compressed', 'UnsupportedMediaType');
    return;
  }
  // raw-body refuses a declared length over the limit before reading any of it.
  const declared = req.headers['content-length'] === undefined ? null : Number(req.headers['content-length']);
  let answered = false;
  let idle;
  const armIdle = () => {
    clearTimeout(idle);
    idle = setTimeout(() => {
      answered = true;
      refuseAndClose(res, 408, `No part of the request body arrived for ${BODY_IDLE_MS / 1000} s`, 'RequestTimeout');
      req.pause();
    }, BODY_IDLE_MS);
  };
  armIdle();
  req.on('data', armIdle);
  getRawBody(req, { length: declared, limit }).then((raw) => {
    clearTimeout(idle);
    req.removeListener('data', armIdle);
    if (answered) return;
    req.body = raw;
    next();
  }, (error) => {
    clearTimeout(idle);
    req.removeListener('data', armIdle);
    if (answered) return;
    if (error.type === 'entity.too.large') {
      refuseAndClose(res, 413, `A request body is at most ${limit} bytes`, 'PayloadTooLarge');
      return;
    }
    refuseAndClose(res, error.status || 400, error.message, 'BadRequest');
  });
}

/**
 * The steps of a route that takes a body, in order: read, then parse.
 * @param {{limit: number, form?: boolean, upload?: boolean}} takes - the most
 *   bytes the route takes, whether it takes form fields beside JSON, and whether
 *   it takes a multipart upload
 * @returns {Function[]} express middleware
 */
function bodySteps({ limit, form = false, upload = false }) {
  return [
    function readBody(req, res, next) {
      readWithin(req, res, next, { limit, upload });
    },
    function parseBody(req, res, next) {
      parseWithin(req, res, next, form);
    },
  ];
}

/**
 * A route that takes no body: none is read, the route sees `{}`, and a connection
 * that sent one is closed after the answer rather than read to its end.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {Function} next
 */
function noBody(req, res, next) {
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > 0 || req.headers['transfer-encoding'] !== undefined) res.set('Connection', 'close');
  req.bodyBytes = 0;
  req.bodyDigest = EMPTY_DIGEST;
  req.body = {};
  next();
}

/**
 * The SHA-256 of a streamed body (multipart), taken as its route reads it. Called
 * in the same tick as the route starts reading, so no chunk passes before it.
 * @param {import('express').Request} req
 * @returns {() => Buffer} the digest, once the body has ended
 */
function hashStream(req) {
  const hash = crypto.createHash('sha256');
  req.on('data', (chunk) => hash.update(chunk));
  return () => hash.digest();
}

module.exports = {
  BODY_IDLE_MS,
  bodySteps,
  hashStream,
  noBody,
  parseText,
};
