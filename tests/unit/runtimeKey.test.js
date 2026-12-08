const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { expect } = require('chai');
const sinon = require('sinon');
const createHash = require('create-hash');
const secp256k1 = require('secp256k1');

const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const daemonServiceMiscRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiscRpcs');
const networkStateService = require('../../ZelBack/src/services/networkStateService');
const ownCollateral = require('../../ZelBack/src/services/utils/ownCollateral');
const runtimeKey = require('../../ZelBack/src/services/daemonService/runtimeKey');
const runtimeCertificate = require('../../ZelBack/src/services/utils/runtimeCertificate');
const log = require('../../ZelBack/src/lib/log');
const bitcoinMessage = require('../../ZelBack/src/services/utils/bitcoinMessage');
const { pubKeyToAddr } = require('../../ZelBack/src/services/utils/fluxCryptoUtils');
const { CHAIN_ID } = require('./runtimeKeyTestDouble');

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
    const { signature, recid } = secp256k1.ecdsaSign(sha256(sha256(Buffer.concat([Buffer.from('FLUXRTK1'), Buffer.from(CHAIN_ID, 'hex'), covered]))), secret);
    return Buffer.concat([expiry, Buffer.from([27 + recid + 4]), Buffer.from(signature)]).toString('base64');
  };
  let clock;

  // FluxOS's run directory: memory on a node, a directory of this test's here.
  let runDir;
  let envRunDir;

  beforeEach(() => {
    runtimeKey.stop();
    sinon.stub(daemonServiceMiscRpcs, 'getChainId').returns(CHAIN_ID);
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
      sinon.stub(daemonServiceMiscRpcs, 'getIdentityUpgrade').returns({ activationHeight: 0, active: true });
      fs.rmSync(runDir, { recursive: true });
      const { publicKey } = runtimeKey.runtimeKey();
      await runtimeKey.refresh(NOW);
      expect(fs.existsSync(runDir)).to.equal(false);

      fs.mkdirSync(runDir);
      await runtimeKey.refresh(NOW);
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
      expect(runtimeCertificate.signer(signer.cert, signer.from, publicKey, CHAIN_ID).nodeKey).to.equal(publicOf(nodeKeyA));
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
    it('takes none that has already ended', async () => {
      const ended = Math.floor(NOW / 1000) - 60;
      fluxd.answer = async (key) => ({
        status: 'success',
        data: { collateral: COLLATERAL, node_pubkey: publicOf(nodeKeyA), not_after: ended, certificate: certifyAs(nodeKeyA, key, ended) },
      });
      expect(await runtimeKey.certify(NOW)).to.equal(false);
      expect(runtimeKey.certified()).to.equal(false);
    });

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

    it('signs up to the moment the certificate ends, as every node reads it, and not after', async () => {
      await runtimeKey.certify(NOW);
      const endsAt = (Math.floor(NOW / 1000) + WEEK_S) * 1000;
      expect(runtimeKey.signer(endsAt)).to.not.equal(null);
      expect(runtimeKey.signer(endsAt + 1)).to.equal(null);
    });

    it('signs nothing once the certificate has ended, though the signer was taken before', async () => {
      const clock = sinon.useFakeTimers({ now: NOW, toFake: ['Date'] });
      try {
        await runtimeKey.certify(NOW);
        const endsAt = (Math.floor(NOW / 1000) + WEEK_S) * 1000;
        clock.setSystemTime(endsAt);
        const taken = runtimeKey.signer();
        expect(taken.sign('at the end')).to.be.a('string');
        clock.setSystemTime(endsAt + 1);
        expect(taken.sign('past the end')).to.equal(null);
      } finally {
        clock.restore();
      }
    });
  });

  // fluxd's reports, as start() hears them: the chain info read every 30 s (the
  // height, and whether fluxd answered after it did not), and the node list.
  describe('keeping a certificate', () => {
    let timers;
    let upgrade;
    let listed;
    const heard = { height: null, recovered: null, listUpdated: null };
    const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); }; // eslint-disable-line no-await-in-loop
    const reportHeight = async (height = fluxd.height) => { heard.height(height); await settle(); };
    const listUpdated = async () => { heard.listUpdated(); await settle(); };
    const tick = async (ms) => { await timers.tickAsync(ms); await settle(); };
    const signedBy = (cert) => runtimeCertificate.signer(cert, COLLATERAL, runtimeKey.runtimeKey().publicKey, CHAIN_ID).nodeKey;

    beforeEach(() => {
      timers = sinon.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      clock = { get now() { return Date.now(); } };
      upgrade = { activationHeight: 0, active: true };
      sinon.stub(daemonServiceMiscRpcs, 'getIdentityUpgrade').callsFake(() => upgrade);
      sinon.stub(daemonServiceMiscRpcs, 'onDaemonHeight').callsFake((l) => { heard.height = l; return () => {}; });
      sinon.stub(daemonServiceMiscRpcs, 'onDaemonRecovered').callsFake((l) => { heard.recovered = l; return () => {}; });
      sinon.stub(networkStateService, 'onUpdated').callsFake((l) => { heard.listUpdated = l; return () => {}; });
      // The node list's record of this node: the node key in force, and a pending one.
      listed = () => ({
        pubkey: publicOf(fluxd.secret),
        ...(fluxd.pending && { identity_pending_node_pubkey: publicOf(fluxd.pending.secret) }),
      });
      sinon.stub(networkStateService, 'getFluxnodeByCollateral').callsFake(async (c) => (c === ownCollateral.get() ? listed() : null));
      sinon.stub(ownCollateral, 'get').returns(COLLATERAL);
      runtimeKey.start();
    });

    describe('taking one', () => {
      it('is not asked of a fluxd that reports no identity upgrade', async () => {
        upgrade = null;
        await reportHeight();
        await reportHeight();
        expect(certifications()).to.equal(0);
      });

      it('is asked once fluxd reports the identity upgrade, and not again at each report', async () => {
        await reportHeight();
        await reportHeight();
        await reportHeight();
        expect(certifications()).to.equal(1);
        expect(runtimeKey.signer()).to.not.equal(null);
      });

      it('is asked again at each of fluxd\'s reports while fluxd gives none, and not once one is taken', async () => {
        fluxd.answer = async () => ({ status: 'error', data: { code: -1, message: 'the key store did not sign' } });
        await reportHeight();
        await reportHeight();
        expect(certifications()).to.equal(2);
        expect(runtimeKey.signer()).to.equal(null);

        fluxd.answer = null;
        await reportHeight();
        await reportHeight();
        expect(certifications()).to.equal(3);
        expect(runtimeKey.signer()).to.not.equal(null);
      });

      it('is asked again when fluxd answers after it did not', async () => {
        fluxd.answer = async () => ({ status: 'error', data: { code: -1, message: 'the key store did not sign' } });
        await reportHeight();
        fluxd.answer = null;
        heard.recovered();
        await settle();
        expect(certifications()).to.equal(2);
        expect(runtimeKey.signer()).to.not.equal(null);
      });

      it('is asked once at a time, whatever asks while it is in flight', async () => {
        let answered;
        fluxd.answer = () => new Promise((resolve) => { answered = resolve; });
        await reportHeight();
        await reportHeight();
        heard.recovered();
        await settle();
        expect(certifications()).to.equal(1);
        answered({ status: 'error', data: { code: -1, message: 'the key store did not sign' } });
        await settle();
      });

      it('logs why fluxd gives none once, and again only for another reason or once one is taken', async () => {
        const errors = sinon.stub(log, 'error');
        const infos = sinon.stub(log, 'info');
        fluxd.answer = async () => ({ status: 'error', data: { code: -1, message: 'the key store did not sign' } });
        await reportHeight();
        await reportHeight();
        await reportHeight();
        fluxd.answer = async () => ({ status: 'error', data: { code: -1, message: 'the key store is locked' } });
        await reportHeight();
        await reportHeight();
        expect(errors.getCalls().map((call) => call.args[0])).to.deep.equal([
          'runtimeKey - fluxd gave no certificate: the key store did not sign',
          'runtimeKey - fluxd gave no certificate: the key store is locked',
        ]);

        fluxd.answer = null;
        await reportHeight();
        sinon.assert.calledWithExactly(infos, 'runtimeKey - fluxd certified this node\'s key');
      });
    });

    describe('renewing it', () => {
      it('asks again a day after one was taken, and not before', async () => {
        await reportHeight();
        await tick(runtimeKey.RENEW_MS - 1);
        expect(certifications()).to.equal(1);

        await tick(1);
        expect(certifications()).to.equal(2);
        expect(runtimeKey.signer()).to.not.equal(null);
      });

      it('asks again halfway through its life where that is sooner than a day', async () => {
        fluxd.lifeS = 2 * 60 * 60;
        await reportHeight();
        await tick(60 * 60 * 1000 - 1);
        expect(certifications()).to.equal(1);
        await tick(1);
        expect(certifications()).to.equal(2);
      });

      it('keeps the certificate it has, and asks again halfway through what is left of it, when a renewal fails', async () => {
        await reportHeight();
        const { cert } = runtimeKey.signer();

        fluxd.answer = async () => ({ status: 'error', data: { code: -1, message: 'the key store did not sign' } });
        await tick(runtimeKey.RENEW_MS);
        expect(certifications()).to.equal(2);
        const left = (Math.floor(NOW / 1000) + WEEK_S) * 1000 - Date.now();
        await tick(left / 2 - 1);
        expect(certifications()).to.equal(2);
        await tick(1);
        expect(certifications()).to.equal(3);
        expect(runtimeKey.signer().cert).to.equal(cert);
      });

      it('asks nothing of a fluxd that no longer reports the identity upgrade, rolled back to a release before it', async () => {
        await reportHeight();
        upgrade = null;
        await tick(runtimeKey.RENEW_MS);
        expect(certifications()).to.equal(1);
      });

      it('asks again at fluxd\'s next report, not at once, when fluxd gives one that has already ended', async () => {
        fluxd.lifeS = -60;
        await reportHeight();
        await tick(60 * 1000);
        expect(certifications()).to.equal(1);
        await reportHeight();
        expect(certifications()).to.equal(2);
        expect(runtimeKey.signer()).to.equal(null);
      });

      it('stops asking once the certificate in hand has lapsed', async () => {
        fluxd.lifeS = 60;
        await reportHeight();
        fluxd.answer = async () => ({ status: 'error', data: { code: -1, message: 'the key store did not sign' } });
        await tick(60 * 1000);
        const asked = certifications();
        await tick(runtimeKey.RENEW_MS);
        expect(certifications()).to.equal(asked);
        expect(runtimeKey.signer()).to.equal(null);
      });
    });

    describe('following the node list', () => {
      it('takes a new certificate when the list shows another node key, and signs under it at once', async () => {
        await reportHeight();
        const { cert } = runtimeKey.signer();

        fluxd.secret = nodeKeyB;
        await listUpdated();

        expect(certifications()).to.equal(2);
        const signer = runtimeKey.signer();
        expect(signer.cert).to.not.equal(cert);
        expect(signedBy(signer.cert)).to.equal(publicOf(nodeKeyB));
      });

      it('takes a new certificate when this node is listed under another collateral than it certifies', async () => {
        await reportHeight();
        ownCollateral.get.returns(`${'c2'.repeat(32)}:1`);
        await listUpdated();
        expect(certifications()).to.equal(2);
      });

      it('leaves the certificate alone while the list shows the key that signed it, or none', async () => {
        await reportHeight();
        await listUpdated();
        listed = () => ({ pubkey: '' });
        await listUpdated();
        expect(certifications()).to.equal(1);
      });

      // The owner changes the keys of a node that is running. The chain holds the new
      // set pending, and fluxd certifies with each node key.
      describe('while a change of the node\'s keys is pending', () => {
        const setPending = (since = 1000) => { fluxd.pending = { secret: nodeKeyB, since, held: true }; };

        it('takes a certificate of the pending node key when the list shows one', async () => {
          await reportHeight();
          setPending();
          await listUpdated();
          expect(certifications()).to.equal(2);
        });

        it('signs under the certificate of the key in force until the pending key has been listed for 20 blocks, and under the pending key\'s from then', async () => {
          await reportHeight(1000);
          setPending(1000);
          await listUpdated();
          await reportHeight(1019);
          expect(signedBy(runtimeKey.signer().cert)).to.equal(publicOf(nodeKeyA));

          await reportHeight(1020);
          const signer = runtimeKey.signer();
          expect(signedBy(signer.cert)).to.equal(publicOf(nodeKeyB));
          expect(signer.from).to.equal(COLLATERAL);
          // Asked of fluxd once for the pending key, not at every block.
          expect(certifications()).to.equal(2);
        });

        it('goes on under the new node key\'s certificate when the keys come into force', async () => {
          await reportHeight(1000);
          setPending(1000);
          await listUpdated();
          await reportHeight(1020);

          fluxd.secret = nodeKeyB;
          fluxd.pending = null;
          await listUpdated();
          await reportHeight(4000);

          expect(signedBy(runtimeKey.signer().cert)).to.equal(publicOf(nodeKeyB));
        });

        it('goes back to the key in force when the pending keys are cancelled', async () => {
          await reportHeight(1000);
          setPending(1000);
          await listUpdated();
          await reportHeight(1020);

          fluxd.pending = null;
          await listUpdated();

          expect(signedBy(runtimeKey.signer().cert)).to.equal(publicOf(nodeKeyA));
        });

        // The pending keys are another machine's: this fluxd has no certificate to give.
        it('asks fluxd once about a pending key fluxd does not hold, and signs on under the key in force', async () => {
          await reportHeight();
          fluxd.pending = { secret: nodeKeyB, since: 1000, held: false };
          for (let block = 1; block <= 5; block += 1) {
            // eslint-disable-next-line no-await-in-loop
            await listUpdated();
            // eslint-disable-next-line no-await-in-loop
            await reportHeight(5000 + block);
          }

          expect(certifications()).to.equal(2);
          expect(signedBy(runtimeKey.signer().cert)).to.equal(publicOf(nodeKeyA));
        });

        it('takes no certificate of the pending key that is not that key\'s', async () => {
          await reportHeight(1000);
          setPending(1000);
          daemonServiceUtils.executeCall.callsFake(async (method, params) => {
            const notAfter = Math.floor(Date.now() / 1000) + WEEK_S;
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
          await listUpdated();
          await reportHeight(1020);

          expect(signedBy(runtimeKey.signer().cert)).to.equal(publicOf(nodeKeyA));
        });
      });
    });

    it('asks fluxd for nothing but certificates', async () => {
      await reportHeight();
      await listUpdated();
      await tick(runtimeKey.RENEW_MS);
      expect([...new Set(fluxd.calls)]).to.deep.equal(['certifyruntimekey']);
    });
  });
});
