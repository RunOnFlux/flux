const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { expect } = require('chai');
const sinon = require('sinon');
const createHash = require('create-hash');
const secp256k1 = require('secp256k1');

const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const runtimeKey = require('../../ZelBack/src/services/daemonService/runtimeKey');
const runtimeCertificate = require('../../ZelBack/src/services/utils/runtimeCertificate');
const bitcoinMessage = require('../../ZelBack/src/services/utils/bitcoinMessage');
const { pubKeyToAddr } = require('../../ZelBack/src/services/utils/fluxCryptoUtils');

describe('runtimeKey', () => {
  const COLLATERAL = `${'c1'.repeat(32)}:0`;
  const NOW = 1_800_000_000_000;
  const WEEK_S = 7 * 24 * 60 * 60;
  const sha256 = (buffer) => createHash('sha256').update(buffer).digest();
  const nodeKeyA = Buffer.alloc(32, 0x11);
  const nodeKeyB = Buffer.alloc(32, 0x22);
  const publicOf = (secret) => Buffer.from(secp256k1.publicKeyCreate(secret, true)).toString('hex');

  // fluxd: certifies the key it is handed with the node key it holds, for a week.
  const fluxd = { secret: nodeKeyA, calls: [], certifies: true, lifeS: WEEK_S };
  const certifyAs = (secret, runtimePublicKey, notAfter) => {
    const expiry = Buffer.alloc(4);
    expiry.writeUInt32LE(notAfter);
    const [txid, index] = COLLATERAL.split(':');
    const n = Buffer.alloc(4);
    n.writeUInt32LE(Number(index));
    const covered = sha256(Buffer.concat([Buffer.from(txid, 'hex').reverse(), n, Buffer.from(runtimePublicKey, 'hex'), expiry]));
    const { signature, recid } = secp256k1.ecdsaSign(sha256(sha256(Buffer.concat([Buffer.from('FLUXRTK1'), covered]))), secret);
    return Buffer.concat([expiry, Buffer.from([27 + recid + 4]), Buffer.from(signature)]).toString('base64');
  };
  let clock;

  // FluxOS's run directory: memory on a node, a directory of this test's here.
  let runDir;
  let envRunDir;

  beforeEach(() => {
    runtimeKey.stop();
    envRunDir = process.env.RUNTIME_DIRECTORY;
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxos-run-'));
    process.env.RUNTIME_DIRECTORY = runDir;
    Object.assign(fluxd, {
      secret: nodeKeyA, calls: [], certifies: true, answer: null, statusKey: undefined, pending: null, height: 1000, lifeS: WEEK_S,
    });
    clock = { now: NOW };
    sinon.stub(daemonServiceUtils, 'followFluxd').resolves();
    sinon.stub(daemonServiceUtils, 'socketsShut').returns(null);
    sinon.stub(daemonServiceUtils, 'executeCall').callsFake(async (method, params) => {
      fluxd.calls.push(method);
      if (method === 'getfluxnodestatus') {
        return {
          status: 'success',
          data: {
            node_pubkey: fluxd.statusKey ?? publicOf(fluxd.secret),
            ...(fluxd.pending && { identity_pending_node_pubkey: publicOf(fluxd.pending.secret) }),
          },
        };
      }
      if (method === 'getblockcount') return { status: 'success', data: fluxd.height };
      if (fluxd.answer) return fluxd.answer(params[0]);
      if (!fluxd.certifies) return { status: 'error', data: { code: -32601, message: 'Method not found' } };
      const notAfter = Math.floor(clock.now / 1000) + fluxd.lifeS;
      return {
        status: 'success',
        data: {
          collateral: COLLATERAL,
          node_pubkey: publicOf(fluxd.secret),
          not_after: notAfter,
          certificate: certifyAs(fluxd.secret, params[0], notAfter),
          // A change of the node's keys this machine holds: a certificate of the pending node key too.
          ...(fluxd.pending?.held && {
            pending_node_pubkey: publicOf(fluxd.pending.secret),
            pending_certificate: certifyAs(fluxd.pending.secret, params[0], notAfter),
            pending_since: fluxd.pending.since,
          }),
        },
      };
    });
  });

  afterEach(() => {
    sinon.restore();
    runtimeKey.stop();
    fs.rmSync(runDir, { recursive: true, force: true });
    if (envRunDir === undefined) delete process.env.RUNTIME_DIRECTORY;
    else process.env.RUNTIME_DIRECTORY = envRunDir;
  });

  const certifications = () => fluxd.calls.filter((method) => method === 'certifyruntimekey').length;

  describe('the key', () => {
    it('is made once, and its public half is a compressed key', () => {
      const { publicKey } = runtimeKey.runtimeKey();
      expect(publicKey).to.match(/^0[23][0-9a-f]{64}$/);
      expect(runtimeKey.runtimeKey().publicKey).to.equal(publicKey);
    });

    it('is the same after a restart of FluxOS: the run directory keeps it, for FluxOS alone', () => {
      const { publicKey } = runtimeKey.runtimeKey();
      const file = path.join(runDir, 'runtime.key');
      expect(fs.readFileSync(file)).to.have.length(32);
      expect(fs.statSync(file).mode & 0o777).to.equal(0o600);

      runtimeKey.stop();

      expect(runtimeKey.runtimeKey().publicKey).to.equal(publicKey);
      expect(fs.readdirSync(runDir)).to.deep.equal(['runtime.key']);
    });

    it('is another after a reboot, which empties the run directory', () => {
      const { publicKey } = runtimeKey.runtimeKey();
      runtimeKey.stop();
      fs.rmSync(path.join(runDir, 'runtime.key'));

      expect(runtimeKey.runtimeKey().publicKey).to.not.equal(publicKey);
    });

    it('is another where the file holds what is no key', () => {
      fs.writeFileSync(path.join(runDir, 'runtime.key'), Buffer.alloc(32));
      expect(runtimeKey.runtimeKey().publicKey).to.match(/^0[23][0-9a-f]{64}$/);
      fs.writeFileSync(path.join(runDir, 'runtime.key'), 'short');
      runtimeKey.stop();
      expect(runtimeKey.runtimeKey().publicKey).to.match(/^0[23][0-9a-f]{64}$/);
    });

    // A node just set up: its run directory is made after FluxOS has started.
    it('is kept once the run directory exists, and is the key the node has signed with since it started', async () => {
      fs.rmSync(runDir, { recursive: true });
      const { publicKey } = runtimeKey.runtimeKey();
      await runtimeKey.refresh(NOW);
      expect(fs.existsSync(runDir)).to.equal(false);

      fs.mkdirSync(runDir);
      await runtimeKey.refresh(NOW + runtimeKey.CHECK_MS);
      runtimeKey.stop();

      expect(runtimeKey.runtimeKey().publicKey).to.equal(publicKey);
    });
  });

  describe('certify', () => {
    it('goes where fluxd serves FluxOS before it asks', async () => {
      await runtimeKey.certify(NOW);
      sinon.assert.callOrder(daemonServiceUtils.followFluxd, daemonServiceUtils.executeCall);
      sinon.assert.calledWithExactly(daemonServiceUtils.executeCall, 'certifyruntimekey', [runtimeKey.runtimeKey().publicKey], { useCache: false });
    });

    it('takes a certificate the node key signed for this key, and signs under it', async () => {
      expect(runtimeKey.certified()).to.equal(false);
      expect(await runtimeKey.certify(NOW)).to.equal(true);
      expect(runtimeKey.certified()).to.equal(true);

      const signer = runtimeKey.signer(NOW);
      expect(signer.from).to.equal(COLLATERAL);
      const { publicKey } = runtimeKey.runtimeKey();
      expect(runtimeCertificate.signer(signer.cert, signer.from, publicKey).nodeKey).to.equal(publicOf(nodeKeyA));
      // The message's signature is the runtime key's, in the form a node signs in.
      expect(bitcoinMessage.verify('a message', pubKeyToAddr(publicKey, '00'), signer.sign('a message'))).to.equal(true);
    });

    it('answers null beside a fluxd that does not certify, and signs nothing', async () => {
      fluxd.certifies = false;
      expect(await runtimeKey.certify(NOW)).to.equal(null);
      expect(runtimeKey.signer(NOW)).to.equal(null);
      expect(runtimeKey.certified()).to.equal(false);
    });

    it('answers false, not null, when fluxd certifies on a socket FluxOS cannot open', async () => {
      fluxd.certifies = false;
      daemonServiceUtils.socketsShut.returns('/run/fluxd');
      expect(await runtimeKey.certify(NOW)).to.equal(false);
      expect(runtimeKey.signer(NOW)).to.equal(null);
    });

    it('takes none when fluxd fails', async () => {
      fluxd.answer = async () => ({ status: 'error', data: { code: -1, message: 'the key store did not sign' } });
      expect(await runtimeKey.certify(NOW)).to.equal(false);
      expect(runtimeKey.signer(NOW)).to.equal(null);
    });

    const notAfter = Math.floor(NOW / 1000) + WEEK_S;
    const refused = {
      'for another runtime key': () => ({ collateral: COLLATERAL, node_pubkey: publicOf(nodeKeyA), not_after: notAfter, certificate: certifyAs(nodeKeyA, publicOf(nodeKeyB), notAfter) }),
      'by another key than the one fluxd names': (key) => ({ collateral: COLLATERAL, node_pubkey: publicOf(nodeKeyA), not_after: notAfter, certificate: certifyAs(nodeKeyB, key, notAfter) }),
      'for another time than the one fluxd names': (key) => ({ collateral: COLLATERAL, node_pubkey: publicOf(nodeKeyA), not_after: notAfter + 1, certificate: certifyAs(nodeKeyA, key, notAfter) }),
      'for another collateral than the one fluxd names': (key) => ({ collateral: `${'c2'.repeat(32)}:0`, node_pubkey: publicOf(nodeKeyA), not_after: notAfter, certificate: certifyAs(nodeKeyA, key, notAfter) }),
      'that is no certificate': () => ({ collateral: COLLATERAL, node_pubkey: publicOf(nodeKeyA), not_after: notAfter, certificate: 'bm9uZQ==' }),
    };
    for (const [what, data] of Object.entries(refused)) {
      it(`takes none ${what}`, async () => {
        fluxd.answer = async (key) => ({ status: 'success', data: data(key) });
        expect(await runtimeKey.certify(NOW)).to.equal(false);
        expect(runtimeKey.signer(NOW)).to.equal(null);
      });
    }
  });

  describe('signer', () => {
    it('is nothing before there is a certificate', () => {
      expect(runtimeKey.signer(NOW)).to.equal(null);
    });

    it('signs through the certificate\'s last second and not after it', async () => {
      await runtimeKey.certify(NOW);
      const last = (Math.floor(NOW / 1000) + WEEK_S) * 1000;
      expect(runtimeKey.signer(last + 999)).to.not.equal(null);
      expect(runtimeKey.signer(last + 1000)).to.equal(null);
    });
  });

  describe('refresh', () => {
    it('takes a certificate when there is none', async () => {
      await runtimeKey.refresh(NOW);
      expect(certifications()).to.equal(1);
      expect(runtimeKey.signer(NOW)).to.not.equal(null);
    });

    it('asks again a day after one was taken, and not before', async () => {
      await runtimeKey.refresh(NOW);
      await runtimeKey.refresh(NOW + runtimeKey.RENEW_MS - 1);
      expect(certifications()).to.equal(1);

      clock.now = NOW + runtimeKey.RENEW_MS;
      await runtimeKey.refresh(clock.now);
      expect(certifications()).to.equal(2);
      expect(runtimeKey.signer(clock.now)).to.not.equal(null);
    });

    it('asks again once the certificate it holds ends within a day, however lately it was taken', async () => {
      fluxd.lifeS = 2 * 60 * 60;
      await runtimeKey.refresh(NOW);
      clock.now = NOW + runtimeKey.CHECK_MS;
      await runtimeKey.refresh(clock.now);
      expect(certifications()).to.equal(2);
    });

    it('keeps the certificate it has, and asks again, when a renewal fails', async () => {
      await runtimeKey.refresh(NOW);
      const { cert } = runtimeKey.signer(NOW);

      fluxd.answer = async () => ({ status: 'error', data: { code: -1, message: 'the key store did not sign' } });
      const later = NOW + runtimeKey.RENEW_MS;
      await runtimeKey.refresh(later);
      await runtimeKey.refresh(later + runtimeKey.CHECK_MS);
      expect(certifications()).to.equal(3);
      expect(runtimeKey.signer(later + runtimeKey.CHECK_MS).cert).to.equal(cert);
    });

    it('takes a new certificate when fluxd\'s status shows another node key, and signs under it at once', async () => {
      await runtimeKey.refresh(NOW);
      const { cert } = runtimeKey.signer(NOW);

      fluxd.secret = nodeKeyB;
      const changed = NOW + runtimeKey.CHECK_MS;
      await runtimeKey.refresh(changed);

      expect(certifications()).to.equal(2);
      const signer = runtimeKey.signer(changed);
      expect(signer.cert).to.not.equal(cert);
      expect(runtimeCertificate.signer(signer.cert, COLLATERAL, runtimeKey.runtimeKey().publicKey).nodeKey).to.equal(publicOf(nodeKeyB));
    });

    // The owner changes the keys of a node that is running. The chain holds the new
    // set pending, and fluxd certifies with each node key.
    describe('while a change of the node\'s keys is pending', () => {
      const setPending = (since = 1000) => { fluxd.pending = { secret: nodeKeyB, since, held: true }; };
      const signedBy = (cert) => runtimeCertificate.signer(cert, COLLATERAL, runtimeKey.runtimeKey().publicKey).nodeKey;

      it('takes a certificate of the pending node key when fluxd\'s status shows one', async () => {
        await runtimeKey.refresh(NOW);
        setPending();

        await runtimeKey.refresh(NOW + runtimeKey.CHECK_MS);

        expect(certifications()).to.equal(2);
        expect(fluxd.calls).to.include('getblockcount');
      });

      it('signs under the certificate of the key in force until the pending key has been listed for 20 blocks, and under the pending key\'s from then', async () => {
        await runtimeKey.refresh(NOW);
        setPending(1000);
        fluxd.height = 1019;
        await runtimeKey.refresh(NOW + runtimeKey.CHECK_MS);
        expect(signedBy(runtimeKey.signer(NOW + runtimeKey.CHECK_MS).cert)).to.equal(publicOf(nodeKeyA));

        fluxd.height = 1020;
        await runtimeKey.refresh(NOW + 2 * runtimeKey.CHECK_MS);

        const signer = runtimeKey.signer(NOW + 2 * runtimeKey.CHECK_MS);
        expect(signedBy(signer.cert)).to.equal(publicOf(nodeKeyB));
        expect(signer.from).to.equal(COLLATERAL);
        // Asked of fluxd once for the pending key, not at every look.
        expect(certifications()).to.equal(2);
      });

      it('goes on under the new node key\'s certificate when the keys come into force', async () => {
        await runtimeKey.refresh(NOW);
        setPending(1000);
        fluxd.height = 1020;
        await runtimeKey.refresh(NOW + runtimeKey.CHECK_MS);

        fluxd.secret = nodeKeyB;
        fluxd.pending = null;
        fluxd.height = 4000;
        await runtimeKey.refresh(NOW + 2 * runtimeKey.CHECK_MS);

        expect(signedBy(runtimeKey.signer(NOW + 2 * runtimeKey.CHECK_MS).cert)).to.equal(publicOf(nodeKeyB));
      });

      it('goes back to the key in force when the pending keys are cancelled', async () => {
        await runtimeKey.refresh(NOW);
        setPending(1000);
        fluxd.height = 1020;
        await runtimeKey.refresh(NOW + runtimeKey.CHECK_MS);

        fluxd.pending = null;
        await runtimeKey.refresh(NOW + 2 * runtimeKey.CHECK_MS);

        expect(signedBy(runtimeKey.signer(NOW + 2 * runtimeKey.CHECK_MS).cert)).to.equal(publicOf(nodeKeyA));
      });

      // The pending keys are another machine's: this fluxd has no certificate to give.
      it('asks fluxd once about a pending key fluxd does not hold, and signs on under the key in force', async () => {
        await runtimeKey.refresh(NOW);
        fluxd.pending = { secret: nodeKeyB, since: 1000, held: false };
        fluxd.height = 5000;

        for (let look = 1; look <= 5; look += 1) {
          // eslint-disable-next-line no-await-in-loop
          await runtimeKey.refresh(NOW + look * runtimeKey.CHECK_MS);
        }

        expect(certifications()).to.equal(2);
        expect(signedBy(runtimeKey.signer(NOW + 5 * runtimeKey.CHECK_MS).cert)).to.equal(publicOf(nodeKeyA));
      });

      it('takes no certificate of the pending key that is not that key\'s', async () => {
        await runtimeKey.refresh(NOW);
        setPending(1000);
        fluxd.height = 1020;
        daemonServiceUtils.executeCall.callsFake(async (method, params) => {
          if (method === 'getblockcount') return { status: 'success', data: fluxd.height };
          if (method === 'getfluxnodestatus') {
            return { status: 'success', data: { node_pubkey: publicOf(nodeKeyA), identity_pending_node_pubkey: publicOf(nodeKeyB) } };
          }
          const notAfter = Math.floor(clock.now / 1000) + WEEK_S;
          return {
            status: 'success',
            data: {
              collateral: COLLATERAL,
              node_pubkey: publicOf(nodeKeyA),
              not_after: notAfter,
              certificate: certifyAs(nodeKeyA, params[0], notAfter),
              pending_node_pubkey: publicOf(nodeKeyB),
              // Signed by the key in force, and called the pending key's.
              pending_certificate: certifyAs(nodeKeyA, params[0], notAfter),
              pending_since: 1000,
            },
          };
        });

        await runtimeKey.refresh(NOW + runtimeKey.CHECK_MS);

        expect(signedBy(runtimeKey.signer(NOW + runtimeKey.CHECK_MS).cert)).to.equal(publicOf(nodeKeyA));
      });
    });

    it('leaves the certificate alone while fluxd\'s status shows the key that signed it, or none', async () => {
      await runtimeKey.refresh(NOW);
      await runtimeKey.refresh(NOW + runtimeKey.CHECK_MS);
      fluxd.statusKey = '';
      await runtimeKey.refresh(NOW + 2 * runtimeKey.CHECK_MS);
      expect(certifications()).to.equal(1);
    });
  });
});
