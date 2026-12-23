const { expect } = require('chai');
const sinon = require('sinon');

const fluxCommunicationUtils = require('../../ZelBack/src/services/fluxCommunicationUtils');
const networkStateService = require('../../ZelBack/src/services/networkStateService');
const certificateMemory = require('../../ZelBack/src/services/utils/certificateMemory');
const certifiedSignature = require('../../ZelBack/src/services/utils/certifiedSignature');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const versionTwo = require('../../ZelBack/src/services/utils/versionTwo');
const { nodeWithRuntimeKey, CHAIN_ID } = require('./runtimeKeyTestDouble');
const daemonServiceMiscRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiscRpcs');
const cacheManager = require('../../ZelBack/src/services/utils/cacheManager').default;
const fluxnodeAddressRecord = require('../../ZelBack/src/services/fluxnodeAddressRecord');
const messageStore = require('../../ZelBack/src/services/appMessaging/messageStore');
const { peerManager } = require('../../ZelBack/src/services/utils/peerState');
// installs the dispatcher on the peer manager
require('../../ZelBack/src/services/fluxCommunication');

const { VerifyResult } = fluxCommunicationUtils;

// A broadcast signed by a runtime key: what a receiver checks, and in what order.
describe('verifyBroadcasts, version 2', () => {
  const NOW = 1_800_000_000_000;
  const NOT_AFTER = NOW / 1000 + 6 * 86_400;
  const node = { ...nodeWithRuntimeKey(1), ip: '10.0.0.1:16127' };
  const other = { ...nodeWithRuntimeKey(2), ip: '10.0.0.2:16127' };
  let listed;
  let checks;

  const listing = (member) => ({
    ip: member.ip,
    pubkey: member.nodeKey,
    txhash: member.txhash,
    outidx: member.outidx,
    ...(member.pendingNodeKey && { identity_pending_node_pubkey: member.pendingNodeKey }),
  });

  const broadcast = (data, {
    by = node, from = by.collateral, cert = by.certificate(NOT_AFTER), timestamp = NOW, signedText,
  } = {}) => ({
    version: 2,
    timestamp,
    from,
    cert,
    signature: by.sign(signedText ?? `2${from}${JSON.stringify(data)}${timestamp}`),
    data,
  });
  const running = (ip = node.ip) => ({ type: 'fluxapprunning', ip, apps: [] });
  const verdict = async (message) => (await fluxCommunicationUtils.verifyBroadcasts([message]))[0].result;

  beforeEach(() => {
    sinon.stub(daemonServiceMiscRpcs, 'getChainId').returns(CHAIN_ID);
    sinon.useFakeTimers({ now: NOW, toFake: ['Date'] });
    certificateMemory.clear();
    listed = [node, other];
    sinon.stub(networkStateService, 'nodeCount').returns(2);
    sinon.stub(networkStateService, 'getFluxnodeByCollateral').callsFake(async (collateral) => {
      const member = listed.find((candidate) => candidate.collateral === collateral);
      return member ? listing(member) : null;
    });
    sinon.stub(networkStateService, 'getFluxnodeBySocketAddress').callsFake(async (address) => {
      const member = listed.find((candidate) => candidate.ip === address);
      return member ? listing(member) : null;
    });
    sinon.stub(networkStateService, 'getFluxnodesByPubkey').rejects(new Error('a version 2 broadcast carries no key to look up'));
    checks = sinon.spy(certifiedSignature, 'check');
    sinon.stub(versionTwo, 'inForce').returns(true);
  });

  afterEach(() => {
    sinon.restore();
    certificateMemory.clear();
  });

  it('takes a broadcast its node\'s runtime key signed, under a certificate by the node key the list shows', async () => {
    expect(await verdict(broadcast(running()))).to.equal(VerifyResult.OK);
  });

  it('takes a broadcast whose type names no address from a listed collateral', async () => {
    expect(await verdict(broadcast({ type: 'fluxappregister', hash: 'abc' }))).to.equal(VerifyResult.OK);
  });

  // A date its node signed: refused once the signature shows the node set it, and not before.
  it('refuses a broadcast dated ahead as misdated, once its signature verifies', async () => {
    const ahead = { ...running(), broadcastedAt: NOW + 600_000 };
    expect(await verdict(broadcast(ahead))).to.equal(VerifyResult.MISDATED);
    expect(await verdict(broadcast(ahead, { signedText: 'other bytes' }))).to.equal(VerifyResult.BAD_SIGNATURE);
  });

  describe('its shape', () => {
    const malformed = {
      'a collateral that is not one': { from: '10.0.0.1:16127' },
      'a certificate that is not 69 bytes': { cert: 'AAAA' },
      'no certificate': { cert: undefined },
    };
    for (const [what, changes] of Object.entries(malformed)) {
      it(`refuses ${what} as malformed, before the node list is read`, async () => {
        expect(await verdict({ ...broadcast(running()), ...changes })).to.equal(VerifyResult.MALFORMED);
        sinon.assert.notCalled(networkStateService.getFluxnodeByCollateral);
      });
    }
  });

  // The dispatcher and the verification together: what one copy of a move does to the next.
  describe('a forged copy of a move', () => {
    const move = {
      type: 'fluxipchanged', version: 1, oldIP: node.ip, newIP: '10.0.0.1:16197', broadcastedAt: NOW,
    };
    const peerSocket = {
      ip: '10.0.0.7', port: '16127', key: '10.0.0.7:16127', direction: 'outbound', badMessageTimestamps: [], close: () => {}, sendNak: () => {},
    };
    let stored;

    beforeEach(() => {
      cacheManager.announcementSeen.clear();
      stored = sinon.stub(messageStore, 'storeIPChangedMessage').resolves(false);
      sinon.stub(messageStore, 'storeAppStateEvent').resolves();
      sinon.stub(fluxnodeAddressRecord, 'whenRecorded').resolves(true);
      sinon.stub(fluxnodeAddressRecord, 'lastConfirmation').resolves(null);
      sinon.stub(fluxnodeAddressRecord, 'onConfirmed').returns(() => {});
    });

    afterEach(() => {
      cacheManager.announcementSeen.clear();
    });

    async function receive(message) {
      await peerManager.messageDispatcher(message, peerSocket);
      for (let i = 0; i < 6; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setImmediate(resolve); });
      }
    }

    [
      ['under a collateral no node has', { from: `${'de'.repeat(32)}:0` }, 0],
      ['under another node\'s collateral', { from: other.collateral }, 0],
      ['under its node\'s collateral, with a signature of other bytes', { signedText: 'other bytes' }, 1],
    ].forEach(([how, forged, signaturesChecked]) => {
      it(`${how} leaves the move itself to be taken`, async () => {
        await receive(broadcast(move, forged));
        sinon.assert.notCalled(stored);
        expect(checks.callCount, 'signatures checked for the forged copy').to.equal(signaturesChecked);

        await receive(broadcast(move));
        sinon.assert.calledOnceWithMatch(stored, { oldIP: move.oldIP, newIP: move.newIP });
      });
    });
  });

  describe('the node list, before any signature work', () => {
    it('refuses a version 2 broadcast before version 2 is in force, without a mark against the sender, before the node list is read', async () => {
      versionTwo.inForce.returns(false);

      expect(await verdict(broadcast(running()))).to.equal(VerifyResult.VERSION_NOT_IN_FORCE);
      sinon.assert.notCalled(networkStateService.getFluxnodeByCollateral);
      sinon.assert.notCalled(checks);
    });

    it('refuses a collateral that is not listed, without a mark against the sender', async () => {
      listed = [other];

      expect(await verdict(broadcast(running()))).to.equal(VerifyResult.NODE_NOT_FOUND);
      sinon.assert.notCalled(checks);
    });

    it('refuses a broadcast about an address another node is listed at', async () => {
      expect(await verdict(broadcast(running(other.ip)))).to.equal(VerifyResult.PUBKEY_MISMATCH);
      sinon.assert.notCalled(checks);
    });

    it('refuses a broadcast about an address nobody is listed at', async () => {
      expect(await verdict(broadcast(running('10.0.0.9:16127')))).to.equal(VerifyResult.NODE_NOT_FOUND);
      sinon.assert.notCalled(checks);
    });

    it('does not find the node by the node key: two nodes of one key are two senders', async () => {
      const twin = { ...nodeWithRuntimeKey(3), ip: '10.0.0.3:16127' };
      twin.nodeKey = node.nodeKey;
      listed = [node, twin];

      // The twin's own collateral, a certificate the shared node key signed for it, and node's address.
      const cert = twin.certificate(NOT_AFTER, { by: node.nodeSecret });
      expect(await verdict(broadcast(running(node.ip), { by: twin, cert }))).to.equal(VerifyResult.PUBKEY_MISMATCH);
      expect(await verdict(broadcast(running(twin.ip), { by: twin, cert }))).to.equal(VerifyResult.OK);
    });
  });

  describe('the signature and the certificate count against the sender', () => {
    const bad = {
      'a signature over another text': () => broadcast(running(), { signedText: 'another text' }),
      'a signature over the version 1 text, without the collateral': () => broadcast(running(), { signedText: `2${JSON.stringify(running())}${NOW}` }),
      'a certificate another node key signed': () => broadcast(running(), { cert: node.certificate(NOT_AFTER, { by: other.nodeSecret }) }),
      'another node\'s certificate': () => broadcast(running(), { cert: other.certificate(NOT_AFTER) }),
      'a listed node naming another listed node': () => broadcast(running(), { by: other, from: node.collateral, cert: other.certificate(NOT_AFTER) }),
      'the node key signing the message itself': () => ({ ...broadcast(running()), signature: node.sign(`2${node.collateral}${JSON.stringify(running())}${NOW}`, node.nodeSecret) }),
      'a time after the certificate\'s expiry': () => broadcast(running(), { cert: node.certificate(NOW / 1000 - 1) }),
    };
    for (const [what, make] of Object.entries(bad)) {
      it(`refuses ${what}`, async () => {
        expect(await verdict(make())).to.equal(VerifyResult.BAD_SIGNATURE);
      });
    }

    it('takes a broadcast timed at the certificate\'s last second, and refuses one a millisecond after', async () => {
      const cert = node.certificate(NOW / 1000);

      expect(await verdict(broadcast(running(), { cert }))).to.equal(VerifyResult.OK);
      certificateMemory.clear();
      sinon.clock.tick(1);
      expect(await verdict(broadcast(running(), { cert, timestamp: NOW + 1 }))).to.equal(VerifyResult.BAD_SIGNATURE);
    });

    it('refuses a certificate once the list shows another node key for the collateral', async () => {
      const message = broadcast(running());
      expect(await verdict(message)).to.equal(VerifyResult.OK);

      listed = [{ ...node, nodeKey: other.nodeKey }, { ...other, nodeKey: node.nodeKey }];

      expect(await verdict(message)).to.equal(VerifyResult.BAD_SIGNATURE);
    });
  });

  // The owner has set the node new keys. The chain holds them pending, the list
  // shows the pending node key, and the node's FluxOS has a certificate of each.
  describe('a change of the node\'s keys', () => {
    const next = nodeWithRuntimeKey(9);
    const byPending = () => node.certificate(NOT_AFTER, { by: next.nodeSecret });

    it('takes a certificate of the node key in force and one of the pending node key, while one is pending', async () => {
      listed = [{ ...node, pendingNodeKey: next.nodeKey }, other];

      expect(await verdict(broadcast(running()))).to.equal(VerifyResult.OK);
      expect(await verdict(broadcast(running(), { cert: byPending() }))).to.equal(VerifyResult.OK);
    });

    it('refuses a certificate of a key that is not pending for that node', async () => {
      expect(await verdict(broadcast(running(), { cert: byPending() }))).to.equal(VerifyResult.BAD_SIGNATURE);
      // Pending for another node is not pending for this one.
      listed = [node, { ...other, pendingNodeKey: next.nodeKey }];
      expect(await verdict(broadcast(running(), { cert: byPending() }))).to.equal(VerifyResult.BAD_SIGNATURE);
    });

    it('takes the new key\'s certificate and refuses the old key\'s from the block the new keys come into force', async () => {
      listed = [{ ...node, pendingNodeKey: next.nodeKey }, other];
      const underOld = broadcast(running());
      const underNew = broadcast(running(), { cert: byPending() });
      expect(await verdict(underOld)).to.equal(VerifyResult.OK);
      expect(await verdict(underNew)).to.equal(VerifyResult.OK);

      listed = [{ ...node, nodeKey: next.nodeKey }, other];

      expect(await verdict(underNew)).to.equal(VerifyResult.OK);
      expect(await verdict(underOld)).to.equal(VerifyResult.BAD_SIGNATURE);
    });

    it('remembers each certificate under the node key that signed it', async () => {
      listed = [{ ...node, pendingNodeKey: next.nodeKey }, other];
      const cert = byPending();
      expect(await verdict(broadcast(running(), { cert }))).to.equal(VerifyResult.OK);
      expect(await verdict(broadcast({ ...running(), apps: ['one'] }, { cert }))).to.equal(VerifyResult.OK);
      sinon.assert.calledOnce(checks);

      // The pending keys are cancelled: the certificate is no listed key's, remembered or not.
      listed = [node, other];
      expect(await verdict(broadcast({ ...running(), apps: ['two'] }, { cert }))).to.equal(VerifyResult.BAD_SIGNATURE);
    });
  });

  describe('a remembered certificate', () => {
    it('is not checked again: the next broadcast is one signature check against the runtime key', async () => {
      const verify = sinon.spy(verificationHelper, 'verifyMessage');
      const cert = node.certificate(NOT_AFTER);
      expect(await verdict(broadcast(running(), { cert }))).to.equal(VerifyResult.OK);
      sinon.assert.calledOnce(checks);
      sinon.assert.notCalled(verify);

      expect(await verdict(broadcast({ ...running(), apps: ['one'] }, { cert }))).to.equal(VerifyResult.OK);
      sinon.assert.calledOnce(checks);
      sinon.assert.calledOnce(verify);
      expect(verify.firstCall.args[1]).to.equal(node.runtimeKey);
    });

    it('still refuses another key\'s signature beside it, and a time past its expiry', async () => {
      const cert = node.certificate(NOW / 1000 + 10);
      expect(await verdict(broadcast(running(), { cert }))).to.equal(VerifyResult.OK);

      expect(await verdict(broadcast(running(), { by: other, from: node.collateral, cert }))).to.equal(VerifyResult.BAD_SIGNATURE);
      sinon.clock.tick(11_000);
      expect(await verdict(broadcast(running(), { cert, timestamp: NOW + 11_000 }))).to.equal(VerifyResult.BAD_SIGNATURE);
    });

    it('is not what a refused certificate becomes', async () => {
      expect(await verdict(broadcast(running(), { cert: node.certificate(NOT_AFTER, { by: other.nodeSecret }) }))).to.equal(VerifyResult.BAD_SIGNATURE);
      expect(certificateMemory.size()).to.equal(0);
    });
  });

  it('hands a batch\'s signature work to the checker it is given, and reads what that answers', async () => {
    const good = broadcast(running());
    const forged = broadcast(running(), { signedText: 'another text' });
    const verifySignatures = sinon.spy((items) => items.map((item) => certifiedSignature.check(item)));

    const verdicts = await fluxCommunicationUtils.verifyBroadcasts([good, forged], { verifySignatures });

    expect(verdicts.map(({ result }) => result)).to.deep.equal([VerifyResult.OK, VerifyResult.BAD_SIGNATURE]);
    expect(verifySignatures.firstCall.args[0][0]).to.include({
      from: node.collateral, cert: good.cert, signature: good.signature,
    });
    expect(verifySignatures.firstCall.args[0][0].nodeKeys).to.deep.equal([node.nodeKey]);
    expect(certificateMemory.collateralOf(node.runtimeKey)).to.equal(node.collateral);
  });

  it('judges a move by the collateral: the chain moved that node between the two addresses', async () => {
    // Listed at the new address only, as after the move's confirmation was mined.
    const moved = { ...node, ip: '10.0.0.7:16127' };
    listed = [moved, other];
    const move = { type: 'fluxipchanged', oldIP: '10.0.0.1:16127', newIP: moved.ip };
    // eslint-disable-next-line global-require
    const fluxnodeAddressRecord = require('../../ZelBack/src/services/fluxnodeAddressRecord');
    sinon.stub(fluxnodeAddressRecord, 'whenRecorded').resolves(true);
    const movedBetween = sinon.stub(fluxnodeAddressRecord, 'movedBetween').resolves(true);

    expect(await verdict(broadcast(move))).to.equal(VerifyResult.OK);
    sinon.assert.calledWithExactly(movedBetween, node.collateral, move.oldIP, move.newIP);

    // Another listed node cannot move this one.
    expect(await verdict(broadcast(move, { by: other }))).to.equal(VerifyResult.PUBKEY_MISMATCH);
  });
});
