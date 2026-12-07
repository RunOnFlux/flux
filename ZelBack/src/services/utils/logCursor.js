/**
 * The position a log reader has reached, as an opaque token: the last line it was
 * handed, named by its stream and the stamp docker gave it, and the stamp the next
 * read starts from - the earliest of that line's and those of lines still being
 * written, so each of them is read again whole.
 *
 * Docker stamps each line as it reads it from the container, to the nanosecond, and
 * every piece of a line longer than its buffer with the line's stamp. A read
 * `since` a stamp starts at or before every line stamped at or after it, so before
 * the last line handed over and every line written after it, and lines are read
 * back in the order they ended: what follows that line is what the reader does not
 * hold.
 *
 * Opaque on the wire because clients and nodes upgrade independently: a reader
 * hands back what it was given without reading it, so this shape can change
 * without every client changing with it.
 */

// RFC3339Nano as docker writes it: UTC, a fraction of up to nine digits, if any.
const STAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/;
const STREAMS = [1, 2];

/**
 * @param {string} stamp
 * @returns {boolean}
 */
function isStamp(stamp) {
  const parsed = typeof stamp === 'string' && STAMP.exec(stamp);
  return Boolean(parsed) && Number.isFinite(Date.parse(`${parsed[1]}Z`));
}

/**
 * A stamp in nanoseconds, for comparing.
 * @param {string} stamp A stamp isStamp accepts.
 * @returns {bigint}
 */
function nsOf(stamp) {
  const [, seconds, fraction = ''] = STAMP.exec(stamp);
  return BigInt(Date.parse(`${seconds}Z`) / 1000) * 1000000000n + BigInt(fraction.padEnd(9, '0'));
}

/**
 * Docker's `since` for a stamp: Unix seconds and nanoseconds.
 * @param {string} stamp A stamp isStamp accepts.
 * @returns {string}
 */
function sinceOf(stamp) {
  const [, seconds, fraction = ''] = STAMP.exec(stamp);
  return `${Date.parse(`${seconds}Z`) / 1000}.${fraction.padEnd(9, '0')}`;
}

/**
 * @param {{stream: number, stamp: string, from: string}} position
 * @returns {string} the token a reader hands back
 */
function encode(position) {
  return Buffer.from(JSON.stringify({
    v: 2, stream: position.stream, stamp: position.stamp, from: position.from,
  })).toString('base64url');
}

/**
 * A token that is absent, truncated, from another version, or simply not one of
 * ours is not an error - it is a reader with no position, which is answered with
 * the most recent lines the same as a first request.
 *
 * @param {string} token
 * @returns {{stream: number, stamp: string, from: string}|null}
 */
function decode(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (parsed.v !== 2 || !STREAMS.includes(parsed.stream)) return null;
    if (!isStamp(parsed.stamp) || !isStamp(parsed.from)) return null;
    return { stream: parsed.stream, stamp: parsed.stamp, from: parsed.from };
  } catch (error) {
    return null;
  }
}

module.exports = {
  encode, decode, isStamp, nsOf, sinceOf,
};
