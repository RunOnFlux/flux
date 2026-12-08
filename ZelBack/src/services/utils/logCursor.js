/**
 * The position a log reader has reached, as an opaque token: the feed it reads
 * (utils/logFeed) and the number of the last line it was handed there.
 *
 * Opaque on the wire because clients and nodes upgrade independently: a reader
 * hands back what it was given without reading it, so this shape can change
 * without every client changing with it.
 */

const FEED_ID = /^[0-9a-f]{16}$/;

/**
 * @param {{feed: string, seq: number}} position
 * @returns {string} the token a reader hands back
 */
function encode(position) {
  return Buffer.from(JSON.stringify({ v: 3, feed: position.feed, seq: position.seq })).toString('base64url');
}

/**
 * A token that is absent, truncated, from another version, or simply not one of
 * ours is not an error - it is a reader with no position, which is answered with
 * the most recent lines the same as a first request.
 *
 * @param {string} token
 * @returns {{feed: string, seq: number}|null}
 */
function decode(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (parsed.v !== 3 || typeof parsed.feed !== 'string' || !FEED_ID.test(parsed.feed)) return null;
    if (!Number.isSafeInteger(parsed.seq) || parsed.seq < 0) return null;
    return { feed: parsed.feed, seq: parsed.seq };
  } catch (error) {
    return null;
  }
}

module.exports = { encode, decode };
