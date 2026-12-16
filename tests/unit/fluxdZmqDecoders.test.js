const { expect } = require('chai');

const decoders = require('../../ZelBack/src/services/utils/fluxdZmqDecoders');

describe('fluxdZmqDecoders tests', () => {
  const hash = '00000000ab' + 'cd'.repeat(27);

  it('reads a hashblock as the hash in the order it is sent', () => {
    expect(decoders.decode('hashblock', Buffer.from(hash, 'hex'))).to.deep.equal({ hash });
  });

  it('refuses a hashblock that is not 32 bytes', () => {
    expect(() => decoders.decode('hashblock', Buffer.alloc(31))).to.throw('hashblock must be 32 bytes, got 31');
  });

  it('reads a hashblockheight as the hash and its little-endian height', () => {
    const height = Buffer.alloc(4);
    height.writeUInt32LE(2_101_234, 0);

    expect(decoders.decode('hashblockheight', Buffer.concat([Buffer.from(hash, 'hex'), height])))
      .to.deep.equal({ hash, height: 2_101_234 });
  });

  it('refuses a hashblockheight that is not 36 bytes', () => {
    expect(() => decoders.decode('hashblockheight', Buffer.alloc(32))).to.throw('hashblockheight must be 36 bytes, got 32');
  });

  it('refuses a topic it has no decoder for', () => {
    expect(() => decoders.decode('rawtx', Buffer.alloc(1))).to.throw('No decoder for topic rawtx');
  });
});
