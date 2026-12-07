/**
 * The position a log reader has reached, as an opaque token: the stamp docker gave
 * the last line handed over on each stream, and which stream's line was handed
 * over last.
 *
 * Docker stamps each line as it reads it from the container, to the nanosecond,
 * one stream's lines one after another, and every piece of a line longer than its
 * buffer with the line's stamp. So on each stream a line the reader holds, or a
 * piece of one, is stamped at or before that stream's stamp here, and a line it
 * does not hold after it. A read `since` the last line's stamp starts at or before
 * that line, and so before everything written after it.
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
 * @param {{last: number, stamps: Object<number, string>}} position
 * @returns {string} the token a reader hands back
 */
function encode(position) {
  return Buffer.from(JSON.stringify({ v: 2, last: position.last, stamps: position.stamps })).toString('base64url');
}

/**
 * A token that is absent, truncated, from another version, or simply not one of
 * ours is not an error - it is a reader with no position, which is answered with
 * the most recent lines the same as a first request.
 *
 * @param {string} token
 * @returns {{last: number, stamps: Object<number, string>}|null}
 */
function decode(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (parsed.v !== 2 || !STREAMS.includes(parsed.last)) return null;
    if (!parsed.stamps || typeof parsed.stamps !== 'object') return null;
    const entries = Object.entries(parsed.stamps);
    if (!entries.every(([stream, stamp]) => STREAMS.includes(Number(stream)) && isStamp(stamp))) return null;
    const stamps = Object.fromEntries(entries);
    if (!stamps[parsed.last]) return null;
    return { last: parsed.last, stamps };
  } catch (error) {
    return null;
  }
}

module.exports = {
  encode, decode, isStamp, nsOf, sinceOf,
};
