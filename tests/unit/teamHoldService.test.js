const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');
const proxyquire = require('proxyquire').noCallThru();

const { makeStickyDosDouble } = require('./stickyDosTestDouble');

const TXHASH = 'a'.repeat(64);
const OTHER_TXHASH = 'b'.repeat(64);
const OWN = { collateral: `COutPoint(${TXHASH}, 1)`, ip: '23.226.164.14:16157' };

function group(overrides = {}) {
  return {
    message: 'This node loses most of the packets sent to it.',
    contact: 'https://discord.gg/runonflux',
    untilHeight: 2000000,
    match: { cidr: ['23.226.160.0/20'] },
    ...overrides,
  };
}

describe('teamHoldService tests', () => {
  let service;
  let dos;
  let placementHolds;
  let documents;
  let bundleListener;
  let heightListener;
  let height;
  let nodeStatus;
  let installed;
  let runFiles;
  let mayHandBack;

  function load() {
    return proxyquire('../../ZelBack/src/services/teamHoldService', {
      '../lib/log': { error: sinon.stub(), warn: sinon.stub(), info: sinon.stub() },
      './policyStore': {
        getDocument: (name) => documents?.[name] ?? null,
        onBundleChanged: (listener) => { bundleListener = listener; return () => { bundleListener = null; }; },
      },
      './nodeDosState': dos,
      './fluxNetworkHelper': {
        PlacementHoldOwner: Object.freeze({ TEAM_HOLD: 'teamHold' }),
        setPlacementHold: (owner, reason) => { placementHolds.set(owner, reason); },
        clearPlacementHold: (owner) => { placementHolds.delete(owner); },
      },
      './generalService': {
        getCollateralInfo: (outpoint) => {
          const [, txhash, txindex] = outpoint.match(/^COutPoint\(([0-9a-f]+), (\d+)\)$/);
          return { txhash, txindex: Number(txindex) };
        },
      },
      './daemonService/daemonServiceMiscRpcs': {
        chainHeight: () => height,
        onDaemonHeight: (listener) => { heightListener = listener; return () => { heightListener = null; }; },
      },
      './daemonService/daemonServiceFluxnodeRpcs': {
        getFluxNodeStatus: async () => nodeStatus,
      },
      './utils/handbackTurns': { mayHandBack },
      './utils/runFile': {
        writeRunFile: async (name, content) => { runFiles.set(name, JSON.parse(content)); return true; },
        removeRunFile: (name) => runFiles.delete(name),
      },
    });
  }

  async function startService() {
    await service.start({
      installedAppsFn: async () => ({ status: 'success', data: installed.map((name) => ({ name })) }),
    });
  }

  async function adopt(nextDocuments) {
    documents = nextDocuments;
    bundleListener({ seq: 2, source: 'peer' });
    await service.decide();
  }

  async function reachHeight(next) {
    height = next;
    heightListener(next);
    await service.decide();
  }

  beforeEach(() => {
    dos = makeStickyDosDouble();
    placementHolds = new Map();
    documents = null;
    bundleListener = null;
    heightListener = null;
    height = 1000;
    nodeStatus = { status: 'success', data: OWN };
    installed = ['app1'];
    runFiles = new Map([['teamhold.json', { left: 'by a previous process' }]]);
    mayHandBack = sinon.stub().returns({ ok: true, code: 'OWN_TURN', reason: 'this node owns the turn' });
    service = load();
  });

  afterEach(() => {
    service.stop();
  });

  describe('parseDocument', () => {
    it('keeps a group shaped as a group must be, in service unless it says outOfService: true', () => {
      const [parsed] = service.parseDocument({ line: group() });
      expect(parsed).to.include({
        group: 'line',
        message: 'This node loses most of the packets sent to it.',
        contact: 'https://discord.gg/runonflux',
        untilHeight: 2000000,
        outOfService: false,
      });
      const outOf = (value) => service.parseDocument({ g: group({ outOfService: value }) })[0].outOfService;
      expect(outOf(true)).to.equal(true);
      ['true', 1, 'yes', null, false].forEach((value) => expect(outOf(value), String(value)).to.equal(false));
    });

    const malformed = {
      'no message': { message: undefined },
      'a blank message': { message: '   ' },
      'a message over 500 characters': { message: 'x'.repeat(501) },
      'a contact that is not https': { contact: 'http://discord.gg/runonflux' },
      'no height': { untilHeight: undefined },
      'a height that is not an integer': { untilHeight: 12.5 },
      'a height of zero': { untilHeight: 0 },
      'an unknown match key': { match: { zelid: ['1abc'] } },
      'a match naming nothing': { match: {} },
      'a collateral without its index': { match: { collateral: [TXHASH] } },
      'an IPv6 address': { match: { ip: ['2001:db8::1'] } },
      'a range wider than /16': { match: { cidr: ['23.0.0.0/15'] } },
      'a range without a prefix': { match: { cidr: ['23.226.160.0'] } },
    };
    Object.entries(malformed).forEach(([shape, overrides]) => {
      it(`ignores a group with ${shape}, and keeps the others`, () => {
        const parsed = service.parseDocument({ bad: group(overrides), good: group() });
        expect(parsed.map((entry) => entry.group)).to.deep.equal(['good']);
      });
    });

    it('holds nothing for a document that is not an object of groups', () => {
      expect(service.parseDocument(null)).to.deep.equal([]);
      expect(service.parseDocument([group()])).to.deep.equal([]);
      expect(service.parseDocument('teamholds')).to.deep.equal([]);
    });
  });

  describe('groupsHolding', () => {
    const node = { collateral: `${TXHASH}:1`, ip: '23.226.164.14' };

    it('names a node by its collateral, its IP or a range holding its IP', () => {
      const groups = service.parseDocument({
        byCollateral: group({ match: { collateral: [`${TXHASH}:1`] } }),
        byIp: group({ match: { ip: ['23.226.164.14'] } }),
        byRange: group({ match: { cidr: ['23.226.160.0/20'] } }),
        otherIndex: group({ match: { collateral: [`${TXHASH}:0`] } }),
        otherCollateral: group({ match: { collateral: [`${OTHER_TXHASH}:1`] } }),
        otherIp: group({ match: { ip: ['23.226.164.15'] } }),
        otherRange: group({ match: { cidr: ['23.226.176.0/20'] } }),
      });
      expect(service.groupsHolding(groups, node, 1000).map((entry) => entry.group))
        .to.deep.equal(['byCollateral', 'byIp', 'byRange']);
    });

    it('holds until its height, and every group stands while the height is unknown', () => {
      const groups = service.parseDocument({ line: group({ untilHeight: 1000 }) });
      expect(service.groupsHolding(groups, node, 999)).to.have.length(1);
      expect(service.groupsHolding(groups, node, 1000)).to.have.length(0);
      expect(service.groupsHolding(groups, node, 0)).to.have.length(1);
    });
  });

  describe('holding and releasing', () => {
    it('holds nothing while the document is absent', async () => {
      await startService();
      expect(service.isHeld()).to.equal(false);
      expect(placementHolds.size).to.equal(0);
    });

    it('holds a node a group names when the bundle carrying it arrives, and reports the group', async () => {
      await startService();
      await adopt({ teamholds: { line: group() } });

      expect(service.isHeld()).to.equal(true);
      expect(placementHolds.get('teamHold')).to.equal('held by the Flux team (line)');
      const status = service.getStatus();
      expect(status).to.include({ held: true, outOfService: false });
      expect(status.since).to.be.a('string');
      expect(status.groups).to.deep.equal([{
        group: 'line',
        message: 'This node loses most of the packets sent to it.',
        contact: 'https://discord.gg/runonflux',
        untilHeight: 2000000,
        outOfService: false,
      }]);
    });

    it('holds from the restored bundle at start', async () => {
      documents = { teamholds: { line: group() } };
      await startService();
      expect(service.isHeld()).to.equal(true);
    });

    it('does not hold a node no group names', async () => {
      await startService();
      await adopt({ teamholds: { other: group({ match: { ip: ['198.51.100.1'] } }) } });
      expect(service.isHeld()).to.equal(false);
      expect(placementHolds.size).to.equal(0);
    });

    it('releases the node when the group leaves the document', async () => {
      await startService();
      await adopt({ teamholds: { line: group() } });
      await adopt({ teamholds: {} });

      expect(service.isHeld()).to.equal(false);
      expect(placementHolds.size).to.equal(0);
      expect(service.getStatus()).to.include({ held: false, since: null });
    });

    it('releases the node at the height its group holds until', async () => {
      await startService();
      await adopt({ teamholds: { line: group({ untilHeight: 1005 }) } });
      await reachHeight(1004);
      expect(service.isHeld()).to.equal(true);

      await reachHeight(1005);
      expect(service.isHeld()).to.equal(false);
    });

    it('follows the node to an address a group names', async () => {
      nodeStatus = { status: 'success', data: { collateral: OWN.collateral, ip: '198.51.100.1:16127' } };
      await startService();
      await adopt({ teamholds: { line: group() } });
      expect(service.isHeld()).to.equal(false);

      nodeStatus = { status: 'success', data: OWN };
      await reachHeight(1001);
      expect(service.isHeld()).to.equal(true);
    });

    it('keeps what stands while fluxd does not answer for the node', async () => {
      await startService();
      await adopt({ teamholds: { line: group() } });
      nodeStatus = { status: 'error', data: { message: 'not answering' } };
      await reachHeight(1001);
      expect(service.isHeld()).to.equal(true);
    });

    it('keeps the hold while a malformed group arrives beside the one naming it', async () => {
      await startService();
      await adopt({ teamholds: { line: group(), broken: { message: 'no contact' } } });
      expect(placementHolds.get('teamHold')).to.equal('held by the Flux team (line)');
    });
  });

  describe('out of service', () => {
    it('never takes a node out of service for a group that does not say so, empty or not', async () => {
      installed = [];
      await startService();
      await adopt({ teamholds: { line: group() } });
      expect(dos.holds.size).to.equal(0);
    });

    it('takes a node out of service at once for a group that says so, while it still holds apps', async () => {
      await startService();
      await adopt({ teamholds: { cpu: group({ outOfService: true }) } });
      expect(dos.holds.get('teamHold')).to.equal(
        'Held out of service by the Flux team: This node loses most of the packets sent to it. Contact the team: https://discord.gg/runonflux',
      );
      expect(service.getStatus().outOfService).to.equal(true);
      expect(placementHolds.has('teamHold')).to.equal(true);
    });

    it('returns the node to service when the group is removed', async () => {
      await startService();
      await adopt({ teamholds: { cpu: group({ outOfService: true }) } });
      await adopt({ teamholds: {} });
      expect(dos.holds.size).to.equal(0);
      expect(placementHolds.size).to.equal(0);
    });

    it('returns the node to service, still held, when its group no longer says so', async () => {
      await startService();
      await adopt({ teamholds: { cpu: group({ outOfService: true }) } });
      await adopt({ teamholds: { cpu: group() } });
      expect(dos.holds.size).to.equal(0);
      expect(service.isHeld()).to.equal(true);
    });
  });

  describe('the hold file', () => {
    it('removes a file a previous process left when the node is not held', async () => {
      await startService();
      expect(runFiles.has('teamhold.json')).to.equal(false);
    });

    it('publishes the hold when it starts and when it changes, and removes it on release', async () => {
      await startService();
      await adopt({ teamholds: { line: group() } });
      const held = runFiles.get('teamhold.json');
      expect(held).to.deep.equal(service.getStatus());
      expect(held).to.include({ held: true, outOfService: false });

      await adopt({ teamholds: { line: group({ outOfService: true }) } });
      expect(runFiles.get('teamhold.json')).to.include({ held: true, outOfService: true });
      expect(runFiles.get('teamhold.json').groups[0]).to.include({ outOfService: true });

      await adopt({ teamholds: {} });
      expect(runFiles.has('teamhold.json')).to.equal(false);
    });
  });

  describe('mayEvacuateApp', () => {
    const holders = [{ collateral: `${TXHASH}:1`, key: 'k1' }];
    const own = { collateral: `${TXHASH}:1`, key: 'k1' };
    const pass = { timeMs: 10, previousTimeMs: 5 };

    it('refuses while the node is not held', () => {
      expect(service.mayEvacuateApp(holders, own, 3, pass)).to.include({ ok: false, code: 'NOT_EVACUATING' });
      sinon.assert.notCalled(mayHandBack);
    });

    it('paces a held node by the hand-back turns alone', async () => {
      await startService();
      await adopt({ teamholds: { line: group() } });
      expect(service.mayEvacuateApp(holders, own, 3, pass)).to.include({ ok: true });
      sinon.assert.calledOnceWithExactly(mayHandBack, holders, own, 3, pass, config.fluxapps.handbackTurnMs);
    });
  });

  describe('getTeamHoldApi', () => {
    function respond() {
      const res = { json: sinon.stub() };
      return service.getTeamHoldApi({}, res).then(() => res.json.firstCall.args[0]);
    }

    it('answers a held node with its groups and the apps it still holds', async () => {
      installed = ['app1', 'app2'];
      await startService();
      await adopt({ teamholds: { line: group() } });
      const answer = await respond();
      expect(answer.status).to.equal('success');
      expect(answer.data).to.include({ held: true });
      expect(answer.data.apps).to.deep.equal(['app1', 'app2']);
      expect(answer.data.groups.map((entry) => entry.group)).to.deep.equal(['line']);
    });

    it('answers a node that is not held with no groups and no apps', async () => {
      await startService();
      const answer = await respond();
      expect(answer.data).to.deep.equal({
        held: false, since: null, outOfService: false, groups: [], apps: [],
      });
    });
  });
});
