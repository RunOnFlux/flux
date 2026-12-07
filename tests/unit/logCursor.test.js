process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const logCursor = require('../../ZelBack/src/services/utils/logCursor');

describe('logCursor tests', () => {
  const FEED = '0123456789abcdef';

  it('round-trips a position', () => {
    expect(logCursor.decode(logCursor.encode({ feed: FEED, seq: 42 }))).to.deep.equal({ feed: FEED, seq: 42 });
  });

  it('is opaque, so the shape can change without every reader changing', () => {
    expect(logCursor.encode({ feed: FEED, seq: 42 }), 'a reader that parses this becomes a compatibility constraint').to.not.include(FEED);
  });

  // A reader with no usable position is a reader at the start, which is answered
  // the same as a first request. Refusing would take a log view down over a
  // cursor a browser kept from another node.
  it('treats anything it did not issue as no position at all', () => {
    const token = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    ['', null, undefined, 'not-base64!!', token({}),
      token({ v: 1, ms: 1, count: 0 }),
      token({ v: 2, stream: 1, stamp: '2027-01-15T08:00:01Z', from: '2027-01-15T08:00:01Z' }),
      token({ v: 3, feed: 'ABCDEF0123456789', seq: 1 }),
      token({ v: 3, feed: '0123', seq: 1 }),
      token({ v: 3, feed: FEED, seq: -1 }),
      token({ v: 3, feed: FEED, seq: 1.5 }),
      token({ v: 3, feed: FEED, seq: 2 ** 60 }),
      token({ v: 3, feed: FEED }),
    ].forEach((t) => {
      expect(logCursor.decode(t), `${t} should not decode`).to.equal(null);
    });
  });
});
