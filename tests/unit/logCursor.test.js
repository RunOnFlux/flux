process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const logCursor = require('../../ZelBack/src/services/utils/logCursor');

describe('logCursor tests', () => {
  const STAMP = '2027-01-15T08:00:01.123456789Z';

  it('round-trips a position', () => {
    const position = { last: 2, stamps: { 1: '2027-01-15T08:00:00Z', 2: STAMP } };
    expect(logCursor.decode(logCursor.encode(position))).to.deep.equal(position);
  });

  it('is opaque, so the shape can change without every reader changing', () => {
    expect(logCursor.encode({ last: 1, stamps: { 1: STAMP } }), 'a reader that parses this becomes a compatibility constraint').to.not.include('2027');
  });

  it('orders stamps to the nanosecond, however many digits docker wrote', () => {
    expect(logCursor.nsOf('2027-01-15T08:00:01.5Z') > logCursor.nsOf('2027-01-15T08:00:01.45Z')).to.equal(true);
    expect(logCursor.nsOf('2027-01-15T08:00:01Z')).to.equal(logCursor.nsOf('2027-01-15T08:00:01.000000000Z'));
  });

  it('gives docker the stamp to the nanosecond, as Unix seconds and nanoseconds', () => {
    expect(logCursor.sinceOf(STAMP)).to.equal('1800000001.123456789');
    expect(logCursor.sinceOf('2027-01-15T08:00:01.5Z')).to.equal('1800000001.500000000');
    expect(logCursor.sinceOf('2027-01-15T08:00:01Z')).to.equal('1800000001.000000000');
  });

  // A reader with no usable position is a reader at the start, which is answered
  // the same as a first request. Refusing would take a log view down over a
  // cursor a browser kept from another node.
  it('treats anything it did not issue as no position at all', () => {
    const token = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    ['', null, undefined, 'not-base64!!', token({}),
      token({ v: 1, ms: 1, count: 0 }),
      token({ v: 2, last: 3, stamps: { 3: STAMP } }),
      token({ v: 2, last: 1, stamps: { 2: STAMP } }),
      token({ v: 2, last: 1, stamps: { 1: STAMP, 3: STAMP } }),
      token({ v: 2, last: 1, stamps: { 1: '2027-01-15 08:00:01Z' } }),
      token({ v: 2, last: 1, stamps: { 1: '2027-01-15T08:00:01.1234567890Z' } }),
      token({ v: 2, last: 1, stamps: { 1: '2027-13-45T08:00:01Z' } }),
      token({ v: 2, last: 1, stamps: { 1: 1800000001 } }),
      token({ v: 2, last: 1, stamps: null }),
    ].forEach((t) => {
      expect(logCursor.decode(t), `${t} should not decode`).to.equal(null);
    });
  });
});
