const chai = require('chai');
const sinon = require('sinon');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const fluxCommunicationUtils = require('../../ZelBack/src/services/fluxCommunicationUtils');
const networkStateService = require('../../ZelBack/src/services/networkStateService');
const { NodeForm, nodeCallerOfBody } = require('../../ZelBack/src/services/nodeRequests/nodeRequest');
const peerIdentityService = require('../../ZelBack/src/services/peerIdentityService');
const nodeSigner = require('../../ZelBack/src/services/utils/nodeSigner');
const holderEntries = require('../../ZelBack/src/services/appNeighbours/holderEntries');
const neighbourRing = require('../../ZelBack/src/services/appNeighbours/neighbourRing');
const neighbourMesh = require('../../ZelBack/src/services/appNeighbours/neighbourMesh');

const { expect } = chai;

const APP = 'meshapp';
const ipOf = (i) => `10.0.0.${i}:16127`;
const colOf = (i) => `${'78'.repeat(32)}:${i}`;
const OWN = 0;
const DOWN = { state: 'down', op: 'short', operation: 'hash1' };

// A frame the stubbed checkFrame reads as signed by holder `i`.
const frameOf = (i, signedAt, entry = DOWN) => ({
  fake: {
    appName: APP, holder: colOf(i), entry, signedAt,
  },
});

async function settle() {
  for (let i = 0; i < 20; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setImmediate(resolve); });
  }
}

describe('neighbourMesh tests', () => {
  let listed;
  let held;
  let asked;
  let silent;
  let answerFrames;
  let res;

  const ringNeighbours = (list, own, passedOver) => neighbourRing.neighboursOf(APP, list.map(colOf), colOf(own), 3, passedOver);
  const askedAt = () => asked.map((call) => call.ip);

  beforeEach(() => {
    neighbourMesh.clearForTests();
    listed = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
    held = true;
    asked = [];
    silent = new Set();
    answerFrames = [];
    res = { json: sinon.fake((body) => body) };
    sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
    sinon.stub(dbHelper, 'findInDatabase').callsFake(async () => listed.map((i) => ({ ip: ipOf(i) })));
    sinon.stub(dbHelper, 'findOneInDatabase').callsFake(async () => (held ? { name: APP } : null));
    sinon.stub(fluxCommunicationUtils, 'collateralAt').callsFake(async (ip) => {
      const i = Number(ip.split('.')[3].split(':')[0]);
      return i < 50 ? colOf(i) : null;
    });
    sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves(ipOf(OWN));
    sinon.stub(nodeSigner, 'nodeSigner').resolves({ version: 1 });
    sinon.stub(nodeSigner, 'signedRequestTo').callsFake(async (signer, ip, fields) => fields);
    sinon.stub(peerIdentityService, 'answerSealer').returns(async (fields) => fields);
    sinon.stub(peerIdentityService, 'askSigned').callsFake(async (ip, path, purpose, body) => {
      const fields = await body('00'.repeat(16));
      asked.push({
        ip, path, purpose, frames: fields.frames, body: fields,
      });
      if (silent.has(ip)) return { verdict: peerIdentityService.IdentityVerdict.UNREACHABLE };
      const answer = path === neighbourMesh.NEIGHBOUR_PATH ? { appName: APP, frames: answerFrames } : { appName: APP, newer: 1 };
      return { verdict: peerIdentityService.IdentityVerdict.VERIFIED, answer };
    });
    sinon.stub(holderEntries, 'signEntry').callsFake(async (appName, entry) => ({ timestamp: 1000, fake: { appName, holder: colOf(OWN), entry, signedAt: 1000 } }));
    sinon.stub(holderEntries, 'checkFrame').callsFake(async (frame) => frame?.fake ?? null);
  });

  afterEach(() => {
    sinon.restore();
    neighbourMesh.clearForTests();
  });

  describe('publish', () => {
    it('sends this node\'s entry to its six ring neighbours and counts those that took it', async () => {
      const took = await neighbourMesh.publish(APP, DOWN);
      const expected = ringNeighbours(listed, OWN).map((c) => ipOf(Number(c.split(':')[1])));
      expect(took).to.equal(6);
      expect(askedAt()).to.have.members(expected);
      expect(asked.every((call) => call.purpose === peerIdentityService.AnswerPurpose.HOLDER_ENTRIES)).to.equal(true);
      expect(neighbourMesh.entriesOf(APP)).to.have.length(1);
      expect(neighbourMesh.entriesOf(APP)[0]).to.include({ holder: colOf(OWN), state: 'down' });
    });

    it('passes over a neighbour that does not answer for the next one along the ring', async () => {
      const first = ringNeighbours(listed, OWN);
      const gone = first[0];
      silent.add(ipOf(Number(gone.split(':')[1])));
      const took = await neighbourMesh.publish(APP, DOWN);
      const replacement = ringNeighbours(listed, OWN, new Set([gone])).find((c) => !first.includes(c));
      expect(took).to.equal(6);
      expect(askedAt()).to.include(ipOf(Number(replacement.split(':')[1])));
    });

    it('counts none when no neighbour takes it', async () => {
      listed.forEach((i) => silent.add(ipOf(i)));
      expect(await neighbourMesh.publish(APP, DOWN)).to.equal(0);
    });

    it('treats a row the node list does not show as no holder', async () => {
      listed = [0, 1, 60];
      await neighbourMesh.publish(APP, DOWN);
      expect(askedAt()).to.deep.equal([ipOf(1)]);
    });

    it('sends to a holder that said it is this node\'s neighbour though this node\'s list misses it', async () => {
      listed = [0, 1, 2];
      await neighbourMesh.neighbourAnswer({ body: { appName: APP }, nodeCaller: { collateral: colOf(40), address: ipOf(40) } }, res);
      await neighbourMesh.publish(APP, DOWN);
      expect(askedAt()).to.include(ipOf(40));
    });
  });

  describe('holderEntriesAnswer', () => {
    const req = (frames, from = 3) => ({ body: { appName: APP, frames }, nodeCaller: { collateral: colOf(from), address: ipOf(from) } });

    it('takes a newer entry, answers naming the app, and passes it on to its neighbours but the sender and the holder it is about', async () => {
      const answer = await neighbourMesh.holderEntriesAnswer(req([frameOf(5, 100)]), res);
      await settle();
      expect(answer.data).to.deep.equal({ appName: APP, newer: 1 });
      expect(neighbourMesh.entriesOf(APP).map((e) => e.holder)).to.deep.equal([colOf(5)]);
      const expected = ringNeighbours(listed, OWN).filter((c) => c !== colOf(3) && c !== colOf(5));
      expect(askedAt()).to.have.members(expected.map((c) => ipOf(Number(c.split(':')[1]))));
    });

    it('does not pass on an entry no newer than the one held', async () => {
      await neighbourMesh.holderEntriesAnswer(req([frameOf(5, 100)]), res);
      await settle();
      asked = [];
      const answer = await neighbourMesh.holderEntriesAnswer(req([frameOf(5, 100)], 4), res);
      await settle();
      expect(answer.data.newer).to.equal(0);
      expect(asked).to.deep.equal([]);
    });

    it('passes on only the entries that were newer', async () => {
      await neighbourMesh.holderEntriesAnswer(req([frameOf(5, 100)]), res);
      await settle();
      asked = [];
      const answer = await neighbourMesh.holderEntriesAnswer(req([frameOf(5, 100), frameOf(6, 100)], 4), res);
      await settle();
      expect(answer.data.newer).to.equal(1);
      expect(asked.length).to.be.above(0);
      expect(asked.every((call) => call.frames.length === 1 && call.frames[0].fake.holder === colOf(6))).to.equal(true);
    });

    it('takes nothing for an app this node does not hold', async () => {
      held = false;
      const answer = await neighbourMesh.holderEntriesAnswer(req([frameOf(5, 100)]), res);
      expect(answer.status).to.equal('error');
      expect(neighbourMesh.entriesOf(APP)).to.deep.equal([]);
    });

    it('takes nothing that its signature does not show to be about a holder of this app', async () => {
      const other = { fake: { ...frameOf(5, 100).fake, appName: 'otherapp' } };
      const answer = await neighbourMesh.holderEntriesAnswer(req([other, { unsigned: true }]), res);
      expect(answer.data.newer).to.equal(0);
      expect(neighbourMesh.entriesOf(APP)).to.deep.equal([]);
    });

    it('answers only a Flux node', async () => {
      const answer = await neighbourMesh.holderEntriesAnswer({ body: { appName: APP, frames: [frameOf(5, 100)] } }, res);
      expect(answer.data.code).to.equal(401);
    });

    it('refuses more frames than one request carries', async () => {
      const frames = Array.from({ length: neighbourMesh.MAX_FRAMES + 1 }, (unused, i) => frameOf(5, i + 1));
      expect((await neighbourMesh.holderEntriesAnswer(req(frames), res)).status).to.equal('error');
    });

    it('refuses a caller past its requests in a minute', async () => {
      let last;
      for (let i = 0; i < 121; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        last = await neighbourMesh.holderEntriesAnswer(req([]), res);
      }
      expect(last.data.code).to.equal(429);
    });
  });

  describe('forget', () => {
    it('forgets an app\'s holders and links', async () => {
      await neighbourMesh.holderEntriesAnswer({ body: { appName: APP, frames: [frameOf(5, 100)] }, nodeCaller: { collateral: colOf(3), address: ipOf(3) } }, res);
      neighbourMesh.forget(APP);
      expect(neighbourMesh.entriesOf(APP)).to.deep.equal([]);
    });
  });

  describe('neighbourAnswer and link', () => {
    it('answers a holder that says it is this node\'s neighbour with the entries held for the app', async () => {
      await neighbourMesh.holderEntriesAnswer({ body: { appName: APP, frames: [frameOf(5, 100)] }, nodeCaller: { collateral: colOf(3), address: ipOf(3) } }, res);
      const answer = await neighbourMesh.neighbourAnswer({ body: { appName: APP }, nodeCaller: { collateral: colOf(7), address: ipOf(7) } }, res);
      expect(answer.data).to.deep.equal({ appName: APP, frames: [frameOf(5, 100)] });
    });

    it('stops sending to a holder that said so once its link has lapsed', async () => {
      const clock = sinon.useFakeTimers({ now: 1000000, toFake: ['Date'] });
      listed = [0, 1, 2];
      await neighbourMesh.neighbourAnswer({ body: { appName: APP }, nodeCaller: { collateral: colOf(40), address: ipOf(40) } }, res);
      clock.tick(neighbourMesh.LINK_MS);
      await neighbourMesh.publish(APP, DOWN);
      expect(askedAt()).to.not.include(ipOf(40));
    });

    it('tells its ring neighbours and takes the entries they answer with', async () => {
      answerFrames = [frameOf(8, 100)];
      const answered = await neighbourMesh.link(APP);
      expect(answered).to.equal(6);
      expect(asked.filter((call) => call.path === neighbourMesh.NEIGHBOUR_PATH)).to.have.length(6);
      expect(neighbourMesh.entriesOf(APP).map((e) => e.holder)).to.deep.equal([colOf(8)]);
    });
  });

  describe('a request this node sends, as the receiving node\'s router reads it', () => {
    const SIGNERS = {
      1: { version: 1, sender: { pubKey: 'key0' } },
      2: { version: 2, sender: { version: 2, from: colOf(OWN), cert: 'cert0' } },
    };

    // What the receiving router makes of the body publish() sent to its first neighbour.
    async function callerAtNeighbour() {
      await neighbourMesh.publish(APP, DOWN);
      const [{ ip, body }] = asked;
      fluxNetworkHelper.getLocalSocketAddress.resolves(ip);
      return nodeCallerOfBody(body, [NodeForm.ADDRESSED]);
    }

    beforeEach(() => {
      sinon.stub(fluxNetworkHelper, 'verifySignedFluxnodeMessage').resolves(true);
      sinon.stub(networkStateService, 'getFluxnodeBySocketAddress').callsFake(async (ip) => (ip === ipOf(OWN)
        ? { pubkey: 'key0', txhash: '78'.repeat(32), outidx: '0' } : null));
    });

    [1, 2].forEach((version) => {
      it(`is admitted as this node's collateral when signed in version ${version}`, async () => {
        const signer = SIGNERS[version];
        nodeSigner.nodeSigner.resolves(signer);
        nodeSigner.signedRequestTo.callsFake(async (_, ip, fields) => ({ ...fields, ...signer.sender, signature: 'sig' }));
        const nodeCaller = await callerAtNeighbour();
        expect(nodeCaller.address).to.equal(ipOf(OWN));
        const answer = await neighbourMesh.holderEntriesAnswer({ body: asked[0].body, nodeCaller }, res);
        expect(answer.status).to.equal('success');
        expect(neighbourMesh.entriesOf(APP).map((e) => e.holder)).to.include(colOf(OWN));
      });
    });

    it('refuses a version 1 caller whose key the list does not hold at its address', async () => {
      nodeSigner.nodeSigner.resolves(SIGNERS[1]);
      nodeSigner.signedRequestTo.callsFake(async (_, ip, fields) => ({ ...fields, pubKey: 'other', signature: 'sig' }));
      const nodeCaller = await callerAtNeighbour();
      const answer = await neighbourMesh.holderEntriesAnswer({ body: asked[0].body, nodeCaller }, res);
      expect(answer.data.code).to.equal(401);
    });
  });
});
