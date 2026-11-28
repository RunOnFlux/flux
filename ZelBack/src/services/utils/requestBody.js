const crypto = require('node:crypto');
const express = require('express');
const messageHelper = require('../messageHelper');

/**
 * A request's body, read once, for every route.
 *
 * The raw body is read up to MAX_BODY_BYTES; its size is kept as `req.bodyBytes`
 * (for a route that takes less) and its SHA-256 as `req.bodyDigest` (a request
 * with no body has 0 bytes and the digest of the empty body).
 * It is then parsed into `req.body` by its content type:
 *
 *   - `application/json`, `application/*+json`, or no content type: JSON;
 *   - `application/x-www-form-urlencoded` or `text/plain`: JSON when the text is
 *     a JSON object or array, as browsers and nodes that stringify an object
 *     send it, otherwise form fields;
 *   - `multipart/*`: not read. The route reads its own stream (an upload).
 *
 * Any other content type is refused with 415, a body that does not parse with
 * 400, and one over the limit with 413: at once, unread and with the connection
 * closed, when its declared length is over it. A route with no body sees `{}`.
 */

/** The largest body a route takes whole: an app specification or a raw transaction, with room. */
const MAX_BODY_BYTES = 10 * 1024 * 1024;

const EMPTY_DIGEST = crypto.createHash('sha256').digest();

const readRaw = express.raw({
  limit: MAX_BODY_BYTES,
  type: (req) => !req.is('multipart/*'),
});

function refuse(res, status, message, name) {
  res.status(status).json(messageHelper.createErrorMessage(message, name, status));
}

/**
 * Form fields as an object; a field named twice keeps its last value.
 * @param {string} text
 * @returns {object}
 */
function formFields(text) {
  return Object.fromEntries(new URLSearchParams(text));
}

/**
 * The object a body's text carries.
 * @param {string} text
 * @param {'json'|'form'} kind
 * @returns {object}
 * @throws {SyntaxError} when the text is not a JSON object or array, for JSON
 */
function parseText(text, kind) {
  const trimmed = text.trim();
  if (kind === 'form' && !trimmed.startsWith('{') && !trimmed.startsWith('[')) return formFields(text);
  const value = JSON.parse(trimmed);
  if (value === null || typeof value !== 'object') throw new SyntaxError('a body is a JSON object or array');
  return value;
}

/**
 * How a request's body is parsed, by its content type.
 * @param {import('express').Request} req
 * @returns {'json'|'form'|'stream'|null} null for a type no route takes
 */
function kindOf(req) {
  if (!req.headers['content-type']) return 'json';
  if (req.is('multipart/*')) return 'stream';
  if (req.is('application/json') || req.is('application/*+json')) return 'json';
  if (req.is('application/x-www-form-urlencoded') || req.is('text/plain')) return 'form';
  return null;
}

/**
 * Parses what readRaw read.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {Function} next
 */
function parseBody(req, res, next) {
  const kind = kindOf(req);
  if (kind === 'stream') {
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
  const charset = (req.headers['content-type'] || '').match(/charset=([^;\s]+)/i)?.[1];
  if (charset && !/^utf-?8$/i.test(charset)) {
    refuse(res, 415, 'A request body is UTF-8', 'UnsupportedMediaType');
    return;
  }
  req.bodyBytes = raw.length;
  req.bodyDigest = crypto.createHash('sha256').update(raw).digest();
  try {
    req.body = parseText(raw.toString('utf8'), kind);
  } catch (error) {
    refuse(res, 400, `The request body does not parse: ${error.message}`, 'BadRequest');
    return;
  }
  next();
}

/**
 * Refuses a body whose declared length is over the limit, before any of it is
 * read: 413, and the connection closed rather than the body read to its end. A
 * multipart body is its route's to stream, and passes.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {Function} next
 */
function refuseDeclaredOversize(req, res, next) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES && kindOf(req) !== 'stream') {
    res.set('Connection', 'close');
    refuse(res, 413, `A request body is at most ${MAX_BODY_BYTES} bytes`, 'PayloadTooLarge');
    return;
  }
  next();
}

/**
 * Answers a body readRaw refused: 413 for one over the limit, 400 otherwise.
 * @param {Error} error
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {Function} next
 */
function answerReadError(error, req, res, next) {
  if (error.type === 'entity.too.large') {
    refuse(res, 413, `A request body is at most ${MAX_BODY_BYTES} bytes`, 'PayloadTooLarge');
    return;
  }
  if ((error.type && error.type.startsWith('entity.')) || error.type === 'request.aborted' || error.type === 'encoding.unsupported') {
    refuse(res, error.status || 400, error.message, 'BadRequest');
    return;
  }
  next(error);
}

/**
 * The middleware, in order: refuse a declared length over the limit, read, then
 * parse; a read error is answered.
 */
const requestBody = [refuseDeclaredOversize, readRaw, parseBody, answerReadError];

module.exports = {
  MAX_BODY_BYTES,
  parseText,
  requestBody,
};
