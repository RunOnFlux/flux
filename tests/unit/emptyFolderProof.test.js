const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

describe('emptyFolderProof tests', () => {
  const FOLDER = 'fluxoperator_wordpress1794104881549';
  const APP = 'wordpress1794104881549';
  const SELF = '62.107.25.233:16137';
  const PEER_A = '213.32.246.1:16157';
  const PEER_B = '87.62.121.33:16167';
  const LOCAL_DEVICE = 'LWQSRBY-LOCAL';
  const DEVICE_A = 'NDIMEBD-PEER-A';
  const DEVICE_B = 'HUBI6P2-PEER-B';
  const IdentityVerdict = { VERIFIED: 'verified', UNVERIFIABLE: 'unverifiable', UNREACHABLE: 'unreachable' };
  let emptyFolderProof;
  let EmptyFolderCode;
  let syncthing;
  let writes;
  let identity;
  let network;
  let registry;
  // The version the node signs its requests in.
  let signedIn;

  const position = (deviceID, sequence, folder = FOLDER) => ({
    verdict: IdentityVerdict.VERIFIED, answer: { folder, records: {}, deviceID, sequence },
  });

  beforeEach(() => {
    signedIn = 1;
    syncthing = {
      getDbStatus: sinon.stub().resolves({ state: 'idle', needTotalItems: 0, sequence: 25 }),
      getDeviceId: sinon.stub().resolves(LOCAL_DEVICE),
      getDbCompletion: sinon.stub(),
    };
    syncthing.getDbCompletion.withArgs({ folder: FOLDER, device: DEVICE_A }).resolves({ remoteState: 'valid', sequence: 10 });
    syncthing.getDbCompletion.withArgs({ folder: FOLDER, device: DEVICE_B }).resolves({ remoteState: 'valid', sequence: 1 });
    writes = {
      folderConfig: sinon.stub().resolves({
        id: FOLDER, devices: [{ deviceID: LOCAL_DEVICE }, { deviceID: DEVICE_A }, { deviceID: DEVICE_B }],
      }),
    };
    identity = {
      IdentityVerdict,
      AnswerPurpose: { FOLDER_RECORDS: 'fluxnodeFolderRecords' },
      askSigned: sinon.stub(),
    };
    identity.askSigned.withArgs(PEER_A).resolves(position(DEVICE_A, 10));
    identity.askSigned.withArgs(PEER_B).resolves(position(DEVICE_B, 1));
    network = { getLocalSocketAddress: sinon.stub().resolves(SELF) };
    registry = { appLocation: sinon.stub().resolves([{ ip: SELF }, { ip: PEER_A }, { ip: PEER_B }]) };
    ({ EmptyFolderCode, ...emptyFolderProof } = proxyquire('../../ZelBack/src/services/appMonitoring/emptyFolderProof', {
      '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      '../syncthingService': syncthing,
      '../peerIdentityService': identity,
      '../fluxNetworkHelper': network,
      '../appDatabase/registryManager': registry,
      './syncthingFolderWrites': writes,
      './peerFolderLiveness': {
        signedPeerRequest: sinon.stub().callsFake(async (_ip, challenge, fields) => ({ challenge, ...fields(signedIn) })),
      },
      '../utils/socketAddressUtils': { socketAddressesMatch: (a, b) => a === b },
    }));
  });

  afterEach(() => {
    sinon.restore();
  });

  const verdict = () => emptyFolderProof.emptyOnEveryNode(FOLDER, APP);
  const bodySentTo = async (holder) => {
    const build = identity.askSigned.getCalls().find((call) => call.args[0] === holder).args[3];
    return build('c'.repeat(32));
  };

  it('finds the folder empty everywhere when this node holds every other device\'s index to the position its node reports', async () => {
    const { code } = await verdict();

    expect(code).to.equal(EmptyFolderCode.EMPTY_EVERYWHERE);
  });

  it('asks every other node holding the app, and not itself, for the folder\'s position alone', async () => {
    await verdict();

    sinon.assert.calledTwice(identity.askSigned);
    sinon.assert.neverCalledWith(identity.askSigned, SELF);
    sinon.assert.calledWith(identity.askSigned, PEER_A, '/apps/folderrecords', 'fluxnodeFolderRecords');
    expect(await bodySentTo(PEER_A)).to.deep.include({ folder: FOLDER, items: [], from: SELF });
  });

  it('names its address as `asker` in a version 2 request, whose `from` is its collateral', async () => {
    signedIn = 2;

    await verdict();

    const body = await bodySentTo(PEER_B);
    expect(body).to.deep.include({ asker: SELF });
    expect(body).to.not.have.property('from');
  });

  it('refuses while a device\'s index here is behind the position its node reports', async () => {
    syncthing.getDbCompletion.withArgs({ folder: FOLDER, device: DEVICE_B }).resolves({ remoteState: 'valid', sequence: 1 });
    identity.askSigned.withArgs(PEER_B).resolves(position(DEVICE_B, 4));

    expect((await verdict()).code).to.equal(EmptyFolderCode.PEER_INDEX_BEHIND);
  });

  it('refuses a device that is not connected, whatever it last sent', async () => {
    syncthing.getDbCompletion.withArgs({ folder: FOLDER, device: DEVICE_A }).resolves({ remoteState: 'unknown', sequence: 10 });

    expect((await verdict()).code).to.equal(EmptyFolderCode.PEER_NOT_CONNECTED);
  });

  [
    ['a node that does not answer as itself', () => identity.askSigned.withArgs(PEER_A).resolves({ verdict: IdentityVerdict.UNVERIFIABLE })],
    ['a node that cannot be reached', () => identity.askSigned.withArgs(PEER_A).resolves({ verdict: IdentityVerdict.UNREACHABLE })],
    ['an answer without a position', () => identity.askSigned.withArgs(PEER_A).resolves({
      verdict: IdentityVerdict.VERIFIED, answer: { folder: FOLDER, records: {}, deviceID: DEVICE_A },
    })],
    ['an answer about another folder', () => identity.askSigned.withArgs(PEER_A).resolves(position(DEVICE_A, 10, 'fluxwp_wordpress1794104881549'))],
    ['a device no node holding the app answers for', () => registry.appLocation.resolves([{ ip: SELF }, { ip: PEER_B }])],
  ].forEach(([name, arrange]) => {
    it(`refuses on ${name}`, async () => {
      arrange();

      expect((await verdict()).code).to.equal(EmptyFolderCode.PEER_UNANSWERED);
    });
  });

  [
    ['still pulling', { state: 'syncing', needTotalItems: 0 }],
    ['idle with items still needed', { state: 'idle', needTotalItems: 2 }],
  ].forEach(([name, status]) => {
    it(`refuses while this node is ${name}, asking nobody`, async () => {
      syncthing.getDbStatus.resolves(status);

      expect((await verdict()).code).to.equal(EmptyFolderCode.NOT_SETTLED);
      sinon.assert.notCalled(identity.askSigned);
    });
  });

  it('refuses a folder shared with no other device', async () => {
    writes.folderConfig.resolves({ id: FOLDER, devices: [{ deviceID: LOCAL_DEVICE }] });

    expect((await verdict()).code).to.equal(EmptyFolderCode.NO_PEER);
  });

  it('refuses a folder syncthing does not hold', async () => {
    writes.folderConfig.resolves(null);

    expect((await verdict()).code).to.equal(EmptyFolderCode.NO_FOLDER);
  });

  it('refuses while this node does not know its own address', async () => {
    network.getLocalSocketAddress.rejects(new Error('no address'));

    expect((await verdict()).code).to.equal(EmptyFolderCode.NO_ADDRESS);
    sinon.assert.notCalled(identity.askSigned);
  });

  it('refuses when syncthing cannot be read', async () => {
    syncthing.getDbStatus.rejects(new Error('connect ECONNREFUSED'));

    const { code, reason } = await verdict();

    expect(code).to.equal(EmptyFolderCode.UNREADABLE);
    expect(reason).to.equal('connect ECONNREFUSED');
  });
});
