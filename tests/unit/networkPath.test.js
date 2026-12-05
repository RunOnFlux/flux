const { expect } = require('chai');
const crypto = require('crypto');
const bitcoinMessage = require('../../ZelBack/src/services/utils/bitcoinMessage');
const hash = require('object-hash');
const networkPath = require('../../ZelBack/src/services/utils/networkPath');

describe('networkPath tests', () => {
  const key = () => crypto.randomBytes(32);
  const signerOf = (privateKey) => (text) => bitcoinMessage.sign(text, privateKey, true).toString('base64');
  const verifies = (privateKey, text, signature) => {
    const ecdh = crypto.createECDH('secp256k1');
    ecdh.setPrivateKey(privateKey);
    const ripe = crypto.createHash('ripemd160').update(crypto.createHash('sha256').update(ecdh.getPublicKey(null, 'compressed')).digest()).digest();
    const address = bitcoinMessage.sign('x', privateKey, true) && require('bs58check').encode(Buffer.concat([Buffer.from([0]), ripe]));
    return bitcoinMessage.verify(text, address, signature);
  };
  const message = () => ({
    version: 1, timestamp: 1000, pubKey: 'k', signature: 's', data: { type: 'fluxapprunning', name: 'app' },
  });

  it('adds a hop signed over the hash, the send time and the receiver, leaving the signed fields alone', async () => {
    const a = key();
    const framed = JSON.parse(await networkPath.framed(message(), signerOf(a), '1.1.1.1:16127', 1250));

    expect(framed.data).to.deep.equal(message().data);
    expect(framed.signature).to.equal('s');
    expect(framed.networkPath).to.have.length(1);
    expect(framed.networkPath[0][0]).to.equal(250);
    const text = networkPath.hopText(hash(message().data), 1250, '1.1.1.1:16127');
    expect(verifies(a, text, framed.networkPath[0][1])).to.equal(true);
  });

  it('signs a text under a label of its own', () => {
    expect(networkPath.hopText('previous', 1250, '1.1.1.1:16127')).to.equal('fluxnetworkpath|previous|1250|1.1.1.1:16127');
  });

  it('chains each hop to the signature before it', async () => {
    const a = key();
    const b = key();
    const first = JSON.parse(await networkPath.framed(message(), signerOf(a), '2.2.2.2:16127', 1100));
    const second = JSON.parse(await networkPath.framed(first, signerOf(b), '3.3.3.3:16127', 1300));

    expect(second.networkPath).to.have.length(2);
    const text = networkPath.hopText(first.networkPath[0][1], 1300, '3.3.3.3:16127');
    expect(verifies(b, text, second.networkPath[1][1])).to.equal(true);
  });

  it('fails verification when a hop names another receiver or another time', async () => {
    const a = key();
    const framed = JSON.parse(await networkPath.framed(message(), signerOf(a), '1.1.1.1:16127', 1250));
    const [, signature] = framed.networkPath[0];
    const h = hash(message().data);

    expect(verifies(a, networkPath.hopText(h, 1250, '9.9.9.9:16127'), signature)).to.equal(false);
    expect(verifies(a, networkPath.hopText(h, 1251, '1.1.1.1:16127'), signature)).to.equal(false);
  });

  describe('reading a path back', () => {
    const nodes = {};
    // A node as the node list holds it: under its key in the form it registered,
    // and at its address in the list's form, which leaves the default API port off.
    const add = (address, { form = 'compressed', listedAt = address } = {}) => {
      const privateKey = key();
      const ecdh = crypto.createECDH('secp256k1');
      ecdh.setPrivateKey(privateKey);
      const pubKey = ecdh.getPublicKey('hex', form);
      nodes[pubKey] = [listedAt];
      return {
        privateKey, pubKey, address, compressed: form === 'compressed',
      };
    };
    const addressesOf = async (pubKey) => nodes[pubKey] ?? [];
    const a = add('1.1.1.1:16127');
    const b = add('2.2.2.2:16127');
    const receivedVia = async (signers) => {
      let current = message();
      for (const { node, to, at } of signers) {
        // A node signs with its key in the form it is listed under.
        const sign = (text) => bitcoinMessage.sign(text, node.privateKey, node.compressed).toString('base64');
        // eslint-disable-next-line no-await-in-loop
        current = JSON.parse(await networkPath.framed(current, sign, to, at));
      }
      return { hash: hash(message().data), timestamp: current.timestamp, networkPath: current.networkPath };
    };
    const chain = () => receivedVia([
      { node: a, to: b.address, at: 1100 }, { node: b, to: '9.9.9.9:16127', at: 1300 },
    ]);

    it('names each hop\'s signer, time and receiver', async () => {
      const read = await networkPath.readPath(await chain(), '9.9.9.9:16127', addressesOf);

      expect(read.verified).to.equal(true);
      expect(read.hops.map((h) => [h.pubKey, h.sentAt, h.to])).to.deep.equal([
        [a.pubKey, 1100, b.address], [b.pubKey, 1300, '9.9.9.9:16127'],
      ]);
    });

    it('does not verify a path with a hop edited', async () => {
      const edited = await chain();
      edited.networkPath[0][0] += 1;

      expect((await networkPath.readPath(edited, '9.9.9.9:16127', addressesOf)).verified).to.equal(false);
    });

    it('does not verify a path with a hop removed', async () => {
      const cut = await chain();
      cut.networkPath.shift();

      expect((await networkPath.readPath(cut, '9.9.9.9:16127', addressesOf)).verified).to.equal(false);
    });

    it('reads a hop whose signer is listed under its uncompressed key', async () => {
      const c = add('3.3.3.3:16137', { form: 'uncompressed' });
      const received = await receivedVia([{ node: c, to: '9.9.9.9:16127', at: 1200 }]);

      const read = await networkPath.readPath(received, '9.9.9.9:16127', addressesOf);

      expect(read.verified).to.equal(true);
      expect(read.hops.map((h) => h.pubKey)).to.deep.equal([c.pubKey]);
    });

    it('reads past a node on the default port that the node list names by its IP alone', async () => {
      const d = add('4.4.4.4:16127', { listedAt: '4.4.4.4' });
      const received = await receivedVia([
        { node: a, to: d.address, at: 1100 }, { node: d, to: '9.9.9.9:16127', at: 1300 },
      ]);

      const read = await networkPath.readPath(received, '9.9.9.9:16127', addressesOf);

      expect(read.verified).to.equal(true);
      expect(read.hops.map((h) => [h.pubKey, h.to])).to.deep.equal([[a.pubKey, d.address], [d.pubKey, '9.9.9.9:16127']]);
    });

    it('does not verify a path that reached another node', async () => {
      expect((await networkPath.readPath(await chain(), '8.8.8.8:16127', addressesOf)).verified).to.equal(false);
    });
  });

  it('stops adding hops at the cap and sends the path as it stands', async () => {
    const path = Array.from({ length: networkPath.MAX_HOPS }, (_, i) => [i, `${'A'.repeat(87)}=`]);
    const framed = JSON.parse(await networkPath.framed({ ...message(), networkPath: path }, signerOf(key()), '1.1.1.1:16127', 1250));

    expect(framed.networkPath).to.deep.equal(path);
  });

  it('starts again from a path that is not one', () => {
    [
      'x', 7, [['a', 'b']], [[1, 'short']], [[1]],
      Array.from({ length: networkPath.MAX_HOPS + 1 }, () => [1, `${'A'.repeat(87)}=`]),
    ].forEach((bad) => {
      expect(networkPath.validPath(bad), JSON.stringify(bad).slice(0, 40)).to.deep.equal([]);
    });
  });

  it('sends the message unextended when the node cannot sign', async () => {
    const framed = JSON.parse(await networkPath.framed(message(), () => null, '1.1.1.1:16127', 1250));

    expect(framed.networkPath).to.deep.equal([]);
  });
});
