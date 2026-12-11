const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

const socketAddressUtils = require('../../ZelBack/src/services/utils/socketAddressUtils');

describe('stayingCopies', () => {
  const ME = '10.0.0.1:16127';
  const A = '10.0.0.2:16127';
  const B = '10.0.0.3:16127';
  const C = '10.0.0.4:16127';
  const OUT = '10.9.0.9:16127';
  const IN_REGION = new Set(['10.0.0.2', '10.0.0.3', '10.0.0.4', '10.0.0.1']);
  const VERIFIED = 'verified';

  let locations;
  let answers;
  let completions;
  let devices;
  let shuttingDown;
  let stayingCopies;
  let askSigned;

  const syncedSpec = {
    name: 'Game',
    version: 8,
    geolocation: ['acEU'],
    compose: [{ name: 'world', containerData: 'g:/data' }],
  };
  const statelessSpec = {
    name: 'Web',
    version: 8,
    geolocation: ['acEU'],
    compose: [{ name: 'www', containerData: '/data' }],
  };

  beforeEach(() => {
    locations = [{ ip: ME }, { ip: A }, { ip: B }];
    answers = new Map();
    completions = new Map();
    devices = [{ name: A, deviceID: 'DEV-A' }, { name: B, deviceID: 'DEV-B' }, { name: C, deviceID: 'DEV-C' }];
    shuttingDown = new Set();
    askSigned = sinon.stub().callsFake(async (address) => answers.get(address) ?? { verdict: 'unreachable' });

    stayingCopies = proxyquire('../../ZelBack/src/services/appLifecycle/stayingCopies', {
      '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      '../appDatabase/registryManager': { appLocation: async () => locations },
      '../peerIdentityService': {
        askSigned,
        AnswerPurpose: { HELD_COMPONENTS: 'held' },
        IdentityVerdict: { VERIFIED },
      },
      '../syncthingService': {
        getConfig: async () => ({ devices }),
        getDbCompletion: async ({ folder, device }) => completions.get(`${folder}|${device}`) ?? { completion: 0, remoteState: 'unknown' },
      },
      '../appPlacement/ipLocationStore': {
        lookup: async (ip) => (ip === '10.0.0.4' ? null : { continentCode: IN_REGION.has(ip) ? 'EU' : 'NA', countryCode: 'XX', region: null }),
      },
      '../appPlacement/placementFeasibility': {
        nodeLocationMatchesGeolocation: (loc) => loc.continentCode === 'EU',
      },
      '../dockerService': { getAppIdentifier: (identifier) => `flux${identifier}` },
      '../utils/socketAddressUtils': socketAddressUtils,
    });
  });

  afterEach(() => sinon.restore());

  const says = (address, { held = [], leaving = [] } = {}) => answers.set(address, { verdict: VERIFIED, answer: { held, decided: held, leaving } });
  const holdsFolder = (device, { completion = 100, remoteState = 'valid' } = {}) => completions.set(`fluxworld_Game|${device}`, { completion, remoteState });
  const deps = { shuttingDownDevices: async () => shuttingDown };

  describe('an app with synced data', () => {
    it('counts a copy in the region, connected, holding every folder, and saying it stays', async () => {
      holdsFolder('DEV-A');
      holdsFolder('DEV-B');
      says(A);
      says(B);

      const result = await stayingCopies.stayingCopies(syncedSpec, ME, deps);

      expect(result.staying).to.deep.equal([A, B]);
    });

    it('never counts this node', async () => {
      holdsFolder('DEV-A');
      says(A);
      says(ME);

      const result = await stayingCopies.stayingCopies(syncedSpec, ME, deps);

      expect(result.staying).to.deep.equal([A]);
      sinon.assert.neverCalledWith(askSigned, ME);
    });

    it('does not count a copy that says it is leaving', async () => {
      holdsFolder('DEV-A');
      holdsFolder('DEV-B');
      says(A, { leaving: ['Game'] });
      says(B, { leaving: ['Other'] });

      const result = await stayingCopies.stayingCopies(syncedSpec, ME, deps);

      expect(result.staying).to.deep.equal([B]);
      expect(result.reasons.leaving).to.equal(1);
    });

    it('does not count a copy whose answer cannot be proven, or that says nothing of leaving', async () => {
      holdsFolder('DEV-A');
      holdsFolder('DEV-B');
      answers.set(A, { verdict: 'misrouted', answeredAs: '10.7.7.7:16127' });
      answers.set(B, { verdict: VERIFIED, answer: { held: [], decided: [] } });

      const result = await stayingCopies.stayingCopies(syncedSpec, ME, deps);

      expect(result.staying).to.deep.equal([]);
      expect(result.reasons.unproven).to.equal(2);
    });

    it('does not count a copy that is disconnected or still syncing, and does not ask it', async () => {
      holdsFolder('DEV-A', { remoteState: 'notSharing' });
      holdsFolder('DEV-B', { completion: 99 });
      says(A);
      says(B);

      const result = await stayingCopies.stayingCopies(syncedSpec, ME, deps);

      expect(result.staying).to.deep.equal([]);
      expect(result.reasons.notHolding).to.equal(2);
      sinon.assert.notCalled(askSigned);
    });

    it('does not count a copy with no device here, or one that announced its shutdown', async () => {
      devices = [{ name: B, deviceID: 'DEV-B' }];
      holdsFolder('DEV-B');
      says(A);
      says(B);
      shuttingDown = new Set(['DEV-B']);

      const result = await stayingCopies.stayingCopies(syncedSpec, ME, deps);

      expect(result.staying).to.deep.equal([]);
      expect(result.reasons.noDevice).to.equal(2);
    });

    it('does not count a copy outside the region, or one the table cannot place', async () => {
      locations = [{ ip: OUT }, { ip: C }];
      devices.push({ name: OUT, deviceID: 'DEV-OUT' });
      holdsFolder('DEV-OUT');
      holdsFolder('DEV-C');
      says(OUT);
      says(C);

      const result = await stayingCopies.stayingCopies(syncedSpec, ME, deps);

      expect(result.staying).to.deep.equal([]);
      expect(result.reasons.outsideRegion).to.equal(2);
    });
  });

  describe('an app with no synced data', () => {
    it('counts a copy that holds one of the app\'s components and stays', async () => {
      says(A, { held: ['fluxwww_Web'] });
      says(B, { held: ['fluxother_Other'] });

      const result = await stayingCopies.stayingCopies(statelessSpec, ME, deps);

      expect(result.staying).to.deep.equal([A]);
      expect(result.reasons.notHolding).to.equal(1);
    });
  });

  it('counts a copy outside the region when the count is not of the region', async () => {
    locations = [{ ip: OUT }];
    devices.push({ name: OUT, deviceID: 'DEV-OUT' });
    holdsFolder('DEV-OUT');
    says(OUT);

    const result = await stayingCopies.stayingCopies(syncedSpec, ME, { ...deps, inRegion: false });

    expect(result.staying).to.deep.equal([OUT]);
  });

  it('counts every copy for an app with no geolocation', async () => {
    locations = [{ ip: OUT }];
    says(OUT, { held: ['fluxwww_Web'] });

    const result = await stayingCopies.stayingCopies({ ...statelessSpec, geolocation: [] }, ME, deps);

    expect(result.staying).to.deep.equal([OUT]);
  });
});
