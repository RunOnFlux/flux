const { expect } = require('chai');
const sinon = require('sinon');
const { resetGlobalState } = require('./fixtures/globalState');
const proxyquire = require('proxyquire').noCallThru();
const { ElectedPrimary } = require('../../ZelBack/src/services/appLifecycle/electedPrimary');

describe('appEvacuationSafety tests', () => {
  let appEvacuationSafety;
  let fluxNetworkHelperStub;
  let globalStateStub;
  let deps;

  const LOCAL = '1.2.3.4:16127';

  function statelessSpec(overrides = {}) {
    return {
      name: 'plainapp',
      version: 8,
      compose: [{ name: 'web', containerData: '/data' }],
      ...overrides,
    };
  }

  function statefulSpec(overrides = {}) {
    return {
      name: 'palworld1',
      version: 8,
      compose: [{ name: 'server', containerData: 'g:/data' }],
      ...overrides,
    };
  }

  function locations(...ips) {
    return ips.map((ip, index) => ({ ip, runningSince: new Date(1700000000000 + index) }));
  }

  beforeEach(() => {
    fluxNetworkHelperStub = {
      getLocalSocketAddress: sinon.stub().resolves(LOCAL),
    };
    globalStateStub = resetGlobalState();

    appEvacuationSafety = proxyquire('../../ZelBack/src/services/appLifecycle/appEvacuationSafety', {
      '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      '../fluxNetworkHelper': fluxNetworkHelperStub,
      '../utils/globalState': globalStateStub,
    });

    deps = {
      appLocation: sinon.stub(),
      getApplicationGlobalSpecifications: sinon.stub(),
      findSyncedPeer: sinon.stub().resolves({ deviceID: 'PEER1', globalBytes: 1024 }),
      folderHoldsNothing: sinon.stub().resolves(false),
      // Both required. The default case is this node running the g: component
      // with the election able to name another node as primary, so the checks
      // below reach the syncthing evidence rather than stopping short of it.
      electedPrimary: sinon.stub().resolves(ElectedPrimary.ELSEWHERE),
      isComponentRunningLocally: sinon.stub().resolves(true),
      shuttingDownDevices: sinon.stub().resolves(new Set()),
    };
    // What this node installed is what is registered, unless a test says otherwise.
    deps.installedSpecification = sinon.stub().callsFake((appName) => deps.getApplicationGlobalSpecifications(appName));
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('refuses on anything it cannot establish', () => {
    it('refuses when the global specification is unavailable', async () => {
      deps.getApplicationGlobalSpecifications.resolves(null);

      const result = await appEvacuationSafety.canSafelyRemoveApp('plainapp', deps);

      expect(result.safe).to.equal(false);
      expect(result.reason).to.contain('specification');
    });

    it('refuses when this node does not know its own address', async () => {
      // Named, and with a populated location list. Asserting only `safe` on an
      // empty list proved the NEXT guard instead: appLocation returned
      // undefined either way, so the refusal came from "no instance locations"
      // and this one could be deleted without the test noticing. With the list
      // populated and the guard gone, otherHostCount compares against an
      // undefined address, never matches this node, and counts this node as
      // another host holding the app.
      deps.getApplicationGlobalSpecifications.resolves(statelessSpec());
      deps.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127'));
      fluxNetworkHelperStub.getLocalSocketAddress.resolves(null);

      const result = await appEvacuationSafety.canSafelyRemoveApp('plainapp', deps);

      expect(result.safe).to.equal(false);
      expect(result.code).to.equal('NO_LOCAL_ADDRESS');
      expect(result.reason).to.contain('local socket address');
    });

    it('refuses on an empty location list rather than reading it as "runs nowhere"', async () => {
      deps.getApplicationGlobalSpecifications.resolves(statelessSpec());
      deps.appLocation.resolves([]);

      const result = await appEvacuationSafety.canSafelyRemoveApp('plainapp', deps);

      expect(result.safe).to.equal(false);
      expect(result.reason).to.contain('no instance locations');
    });

    it('refuses when the safety check itself throws', async () => {
      deps.getApplicationGlobalSpecifications.rejects(new Error('db gone'));

      const result = await appEvacuationSafety.canSafelyRemoveApp('plainapp', deps);

      expect(result.safe).to.equal(false);
      expect(result.reason).to.contain('db gone');
    });
  });

  describe('the app must be at full strength', () => {
    it('refuses while the app is already short, because another move is in flight', async () => {
      deps.getApplicationGlobalSpecifications.resolves(statelessSpec({ instances: 3 }));
      deps.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127'));

      const result = await appEvacuationSafety.canSafelyRemoveApp('plainapp', deps);

      expect(result.safe).to.equal(false);
      expect(result.reason).to.contain('below its instance count');
    });

    it('allows when the app is exactly at its instance count', async () => {
      deps.getApplicationGlobalSpecifications.resolves(statelessSpec({ instances: 3 }));
      deps.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127', '9.9.9.9:16127'));

      const result = await appEvacuationSafety.canSafelyRemoveApp('plainapp', deps);

      expect(result.safe).to.equal(true);
    });

    it('falls back to the configured minimum when the spec names no instance count', async () => {
      // Must match the spawner's own `$ifNull: [instances, 3]`, or the departure
      // creates a deficit the spawner does not agree exists.
      deps.getApplicationGlobalSpecifications.resolves(statelessSpec());
      deps.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127'));

      const result = await appEvacuationSafety.canSafelyRemoveApp('plainapp', deps);

      expect(result.safe).to.equal(false);
      expect(result.reason).to.contain('/3');
    });
  });

  describe('stateless apps', () => {
    it('may be given up even as the only instance, because there is no data to lose', async () => {
      // The 57 single-instance apps on residential nodes are all stateless. The
      // container is rebuilt from the specification elsewhere.
      deps.getApplicationGlobalSpecifications.resolves(statelessSpec({ instances: 1 }));
      deps.appLocation.resolves(locations(LOCAL));

      const result = await appEvacuationSafety.canSafelyRemoveApp('plainapp', deps);

      expect(result.safe).to.equal(true);
      expect(result.reason).to.contain('stateless');
    });

    it('never consults syncthing', async () => {
      deps.getApplicationGlobalSpecifications.resolves(statelessSpec({ instances: 1 }));
      deps.appLocation.resolves(locations(LOCAL));

      await appEvacuationSafety.canSafelyRemoveApp('plainapp', deps);

      sinon.assert.notCalled(deps.findSyncedPeer);
    });
  });

  describe('the data it judges is the data this node holds', () => {
    it('reads the synced components from what is installed, not what is registered', async () => {
      deps.getApplicationGlobalSpecifications.resolves(statelessSpec({ name: 'moved', instances: 2 }));
      deps.installedSpecification = sinon.stub().resolves(statefulSpec({ name: 'moved', instances: 2 }));
      deps.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127'));
      deps.findSyncedPeer.resolves(null);

      const result = await appEvacuationSafety.canSafelyRemoveApp('moved', deps);

      expect(result).to.include({ safe: false, code: 'NO_SYNCED_PEER' });
      sinon.assert.calledOnceWithExactly(deps.findSyncedPeer, 'fluxserver_moved', { exclude: new Set() });
    });

    it('takes the instance count from what is registered', async () => {
      deps.getApplicationGlobalSpecifications.resolves(statelessSpec({ name: 'grown', instances: 3 }));
      deps.installedSpecification = sinon.stub().resolves(statelessSpec({ name: 'grown', instances: 2 }));
      deps.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127'));

      const result = await appEvacuationSafety.canSafelyRemoveApp('grown', deps);

      expect(result).to.include({ safe: false, code: 'BELOW_INSTANCE_COUNT' });
    });

    it('refuses an app it has no installed specification for', async () => {
      deps.getApplicationGlobalSpecifications.resolves(statelessSpec({ name: 'gone', instances: 1 }));
      deps.installedSpecification = sinon.stub().resolves(null);
      deps.appLocation.resolves(locations(LOCAL));

      const result = await appEvacuationSafety.canSafelyRemoveApp('gone', deps);

      expect(result).to.include({ safe: false, code: 'NOT_INSTALLED' });
    });

    it('refuses a caller that cannot say what is installed', async () => {
      deps.getApplicationGlobalSpecifications.resolves(statelessSpec({ instances: 1 }));
      deps.appLocation.resolves(locations(LOCAL));
      delete deps.installedSpecification;

      const result = await appEvacuationSafety.canSafelyRemoveApp('plainapp', deps);

      expect(result).to.include({ safe: false, code: 'CHECK_FAILED' });
    });
  });

  describe('stateful apps', () => {
    it('is refused when no other host holds it', async () => {
      deps.getApplicationGlobalSpecifications.resolves(statefulSpec({ instances: 1 }));
      deps.appLocation.resolves(locations(LOCAL));

      const result = await appEvacuationSafety.canSafelyRemoveApp('palworld1', deps);

      expect(result.safe).to.equal(false);
      expect(result.reason).to.contain('only host');
    });

    it('is refused when no connected peer holds the folder in full', async () => {
      deps.getApplicationGlobalSpecifications.resolves(statefulSpec({ instances: 2 }));
      deps.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127'));
      deps.findSyncedPeer.resolves(null);

      const result = await appEvacuationSafety.canSafelyRemoveApp('palworld1', deps);

      expect(result.safe).to.equal(false);
      expect(result.reason).to.contain('no connected peer');
    });

    it('is allowed when a connected peer holds every synced folder', async () => {
      deps.getApplicationGlobalSpecifications.resolves(statefulSpec({ instances: 2 }));
      deps.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127'));

      const result = await appEvacuationSafety.canSafelyRemoveApp('palworld1', deps);

      expect(result.safe).to.equal(true);
      sinon.assert.calledWith(deps.findSyncedPeer, 'fluxserver_palworld1');
    });

    // A peer that has announced its shutdown still reads as connected and
    // complete until its syncthing stops, seconds later.
    it('does not count a peer that is shutting down as holding the data', async () => {
      deps.getApplicationGlobalSpecifications.resolves(statefulSpec({ instances: 2 }));
      deps.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127'));
      const departing = new Set(['PEER1']);
      deps.shuttingDownDevices.resolves(departing);
      deps.findSyncedPeer.callsFake(async (_folder, { exclude }) => (exclude.has('PEER1') ? null : { deviceID: 'PEER1' }));

      const result = await appEvacuationSafety.canSafelyRemoveApp('palworld1', deps);

      sinon.assert.calledWith(deps.findSyncedPeer, 'fluxserver_palworld1', { exclude: departing });
      expect(result.safe).to.equal(false);
      expect(result.code).to.equal('NO_SYNCED_PEER');
    });

    it('requires EVERY synced component to be held, not just the first', async () => {
      deps.getApplicationGlobalSpecifications.resolves(statefulSpec({
        instances: 2,
        compose: [
          { name: 'server', containerData: 'g:/data' },
          { name: 'db', containerData: 'r:/var/lib/mysql' },
        ],
      }));
      deps.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127'));
      deps.findSyncedPeer.onFirstCall().resolves({ deviceID: 'PEER1', globalBytes: 1 });
      deps.findSyncedPeer.onSecondCall().resolves(null);

      const result = await appEvacuationSafety.canSafelyRemoveApp('palworld1', deps);

      expect(result.safe).to.equal(false);
    });

    it('asks the elected primary to stand down rather than refusing outright', async () => {
      // Not a removal and not a dead end: everything else has passed, so the
      // only thing left is that this node is the one writing. It stops, and the
      // next pass finds the component running elsewhere.
      deps.getApplicationGlobalSpecifications.resolves(statefulSpec({ instances: 2 }));
      deps.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127'));
      deps.electedPrimary = sinon.stub().resolves(ElectedPrimary.HERE);

      const result = await appEvacuationSafety.canSafelyRemoveApp('palworld1', deps);

      expect(result.safe).to.equal(false);
      expect(result.code).to.equal('STAND_DOWN_REQUIRED');
      expect(result.standDown).to.deep.equal(['server_palworld1']);
    });

    it('names only the components actually running here', async () => {
      // The caller stops what this returns, so a component already stopped must
      // not appear - stopping it again is noise, and marking it unelectable is
      // wrong for something this node is not running.
      deps.getApplicationGlobalSpecifications.resolves(statefulSpec({ instances: 2 }));
      deps.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127'));
      deps.electedPrimary = sinon.stub().resolves(ElectedPrimary.HERE);
      deps.isComponentRunningLocally = sinon.stub().resolves(false);

      const result = await appEvacuationSafety.canSafelyRemoveApp('palworld1', deps);

      expect(result.safe).to.equal(true);
      expect(result.code).to.equal('SYNCED_ELSEWHERE');
    });

    it('never asks a node holding the only good copy to stand down', async () => {
      // The ordering IS the safety property. If the synced-peer check ran after
      // the election, a primary with no complete peer would stop writing and
      // then discover it cannot leave - an app stopped here and running nowhere.
      deps.getApplicationGlobalSpecifications.resolves(statefulSpec({ instances: 2 }));
      deps.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127'));
      deps.electedPrimary = sinon.stub().resolves(ElectedPrimary.HERE);
      deps.findSyncedPeer.resolves(null);

      const result = await appEvacuationSafety.canSafelyRemoveApp('palworld1', deps);

      expect(result.code).to.equal('NO_SYNCED_PEER');
      expect(result.standDown).to.equal(undefined);
      sinon.assert.notCalled(deps.electedPrimary);
    });
  });

  describe('a copy holding nothing', () => {
    beforeEach(() => {
      deps.getApplicationGlobalSpecifications.resolves({
        name: 'quiet',
        version: 8,
        instances: 3,
        compose: [{ name: 'web', containerData: 'r:/data|ml:cache:/cache' }],
      });
      deps.appLocation.resolves(locations(LOCAL, '2.2.2.2:16127', '3.3.3.3:16127', '4.4.4.4:16127'));
      deps.findSyncedPeer.resolves(null);
    });

    it('passes the peer check with no synced peer, and goes on to the stop', async () => {
      deps.folderHoldsNothing.resolves(true);

      const result = await appEvacuationSafety.canSafelyRemoveApp('quiet', deps);

      expect(result.code).to.equal('STOP_REQUIRED');
    });

    it('is safe to remove once its attempt has handed it back', async () => {
      deps.folderHoldsNothing.resolves(true);

      const result = await appEvacuationSafety.canSafelyRemoveApp('quiet', { ...deps, handedBack: new Set(['web_quiet']) });

      expect(result).to.include({ safe: true, code: 'SYNCED_ELSEWHERE' });
    });

    it('refuses a copy that cannot show it holds nothing, naming the component', async () => {
      const result = await appEvacuationSafety.canSafelyRemoveApp('quiet', deps);

      expect(result).to.include({ safe: false, code: 'NO_SYNCED_PEER' });
      expect(result.component).to.include({ identifier: 'web_quiet', folderId: 'fluxweb_quiet' });
    });

    it('asks about the folder in the component\'s synced scope', async () => {
      await appEvacuationSafety.canSafelyRemoveApp('quiet', deps);

      sinon.assert.calledOnceWithExactly(deps.folderHoldsNothing, 'fluxweb_quiet', ['cache']);
    });

    it('does not ask when a peer already holds the folder', async () => {
      deps.findSyncedPeer.resolves({ deviceID: 'PEER1', globalBytes: 1024 });

      await appEvacuationSafety.canSafelyRemoveApp('quiet', deps);

      sinon.assert.notCalled(deps.folderHoldsNothing);
    });

    it('still refuses the only host', async () => {
      deps.folderHoldsNothing.resolves(true);
      deps.appLocation.resolves(locations(LOCAL));

      deps.getApplicationGlobalSpecifications.resolves({
        name: 'quiet', version: 8, instances: 1, compose: [{ name: 'web', containerData: 'r:/data' }],
      });

      const result = await appEvacuationSafety.canSafelyRemoveApp('quiet', deps);

      expect(result).to.include({ safe: false, code: 'ONLY_HOST' });
    });
  });

  describe('a copy that can write', () => {
    const rApp = (compose) => ({
      name: 'multi', version: 8, instances: 2, compose,
    });
    beforeEach(() => {
      deps.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127'));
      deps.electedPrimary = sinon.stub().resolves(ElectedPrimary.ELSEWHERE);
    });

    it('is stopped before it is removed, with what the attempt needs', async () => {
      deps.getApplicationGlobalSpecifications.resolves(rApp([{ name: 'web', containerData: 'r:/data|ml:cache:/cache' }]));

      const result = await appEvacuationSafety.canSafelyRemoveApp('multi', deps);

      expect(result).to.include({ safe: false, code: 'STOP_REQUIRED' });
      expect(result.stop).to.have.length(1);
      expect(result.stop[0]).to.include({ identifier: 'web_multi', folderId: 'fluxweb_multi' });
      expect(result.stop[0].unsyncedSubdirs).to.deep.equal(['cache']);
    });

    it('takes s: as it takes r:', async () => {
      deps.getApplicationGlobalSpecifications.resolves(rApp([{ name: 'web', containerData: 's:/data' }]));

      const result = await appEvacuationSafety.canSafelyRemoveApp('multi', deps);

      expect(result.code).to.equal('STOP_REQUIRED');
    });

    it('is stopped whether or not this node reads it as running: a copy that has just exited is as unscanned', async () => {
      deps.getApplicationGlobalSpecifications.resolves(rApp([{ name: 'web', containerData: 'r:/data' }]));
      deps.isComponentRunningLocally = sinon.stub().resolves(false);

      const result = await appEvacuationSafety.canSafelyRemoveApp('multi', deps);

      expect(result.code).to.equal('STOP_REQUIRED');
    });

    it('is not stopped while no peer holds it: nothing would come of the stop', async () => {
      deps.getApplicationGlobalSpecifications.resolves(rApp([{ name: 'web', containerData: 'r:/data' }]));
      deps.findSyncedPeer.resolves(null);

      const result = await appEvacuationSafety.canSafelyRemoveApp('multi', deps);

      expect(result.code).to.equal('NO_SYNCED_PEER');
    });

    it('leaves a g: component to its election and names only what is left', async () => {
      deps.getApplicationGlobalSpecifications.resolves(rApp([
        { name: 'server', containerData: 'g:/data' },
        { name: 'db', containerData: 'r:/mysql' },
      ]));

      const result = await appEvacuationSafety.canSafelyRemoveApp('multi', deps);

      expect(result.code).to.equal('STOP_REQUIRED');
      expect(result.stop.map(({ identifier }) => identifier)).to.deep.equal(['db_multi']);
    });

    it('stands a g: primary down first', async () => {
      deps.getApplicationGlobalSpecifications.resolves(rApp([
        { name: 'server', containerData: 'g:/data' },
        { name: 'db', containerData: 'r:/mysql' },
      ]));
      deps.electedPrimary = sinon.stub().resolves(ElectedPrimary.HERE);

      const result = await appEvacuationSafety.canSafelyRemoveApp('multi', deps);

      expect(result.code).to.equal('STAND_DOWN_REQUIRED');
    });

    it('still names a component the attempt did not cover', async () => {
      deps.getApplicationGlobalSpecifications.resolves(rApp([
        { name: 'a', containerData: 'r:/a' },
        { name: 'b', containerData: 'r:/b' },
      ]));

      const result = await appEvacuationSafety.canSafelyRemoveApp('multi', { ...deps, handedBack: new Set(['a_multi']) });

      expect(result.stop.map(({ identifier }) => identifier)).to.deep.equal(['b_multi']);
    });
  });

  describe('a g: writer FDM names no primary for', () => {
    const app = (...compose) => ({
      name: 'multi', version: 8, instances: 2, compose,
    });

    beforeEach(() => {
      deps.getApplicationGlobalSpecifications.resolves(app({ name: 'server', containerData: 'g:/data' }));
      deps.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127'));
      deps.electedPrimary = sinon.stub().resolves(ElectedPrimary.NOBODY);
    });

    it('is named to be stopped before it is removed', async () => {
      const result = await appEvacuationSafety.canSafelyRemoveApp('multi', deps);

      expect(result.safe).to.equal(false);
      expect(result.code).to.equal('NO_PRIMARY_NAMED');
      expect(result.stop.map(({ identifier }) => identifier)).to.deep.equal(['server_multi']);
    });

    it('is safe to remove once an attempt has stopped it and proven it held elsewhere', async () => {
      const result = await appEvacuationSafety.canSafelyRemoveApp('multi', { ...deps, handedBack: new Set(['server_multi']) });

      expect(result.safe).to.equal(true);
      sinon.assert.notCalled(deps.electedPrimary);
    });

    it('is stopped in one attempt with every other component that can write', async () => {
      deps.getApplicationGlobalSpecifications.resolves(app(
        { name: 'server', containerData: 'g:/data' },
        { name: 'db', containerData: 'r:/mysql' },
      ));

      const result = await appEvacuationSafety.canSafelyRemoveApp('multi', deps);

      expect(result.stop.map(({ identifier }) => identifier)).to.have.members(['server_multi', 'db_multi']);
    });

    it('leaves out a g: component that is not running here', async () => {
      deps.getApplicationGlobalSpecifications.resolves(app(
        { name: 'server', containerData: 'g:/data' },
        { name: 'proxy', containerData: 'g:/proxy' },
      ));
      deps.isComponentRunningLocally = sinon.stub().callsFake(async (identifier) => identifier === 'server_multi');

      const result = await appEvacuationSafety.canSafelyRemoveApp('multi', deps);

      expect(result.stop.map(({ identifier }) => identifier)).to.deep.equal(['server_multi']);
    });

    it('is not stopped while no peer holds its folder in full', async () => {
      deps.findSyncedPeer.resolves(null);

      const result = await appEvacuationSafety.canSafelyRemoveApp('multi', deps);

      expect(result.code).to.equal('NO_SYNCED_PEER');
    });
  });

  describe('an election that cannot answer is not an election that said no', () => {
    beforeEach(() => {
      deps.getApplicationGlobalSpecifications.resolves(statefulSpec({ instances: 2 }));
      deps.appLocation.resolves(locations(LOCAL, '5.6.7.8:16127'));
    });

    it('refuses while this node runs the g: component and the election cannot say', async () => {
      // UNKNOWN answered the way ELSEWHERE is answered deletes the volume of the
      // node that may well be the one writing to it.
      deps.electedPrimary = sinon.stub().resolves(ElectedPrimary.UNKNOWN);

      const result = await appEvacuationSafety.canSafelyRemoveApp('palworld1', deps);

      expect(result.safe).to.equal(false);
      expect(result.code).to.equal('ELECTION_UNKNOWN');
    });

    it('proceeds on an unknown election when this node is not running the component', async () => {
      // A node not running the writer cannot be the writer, whatever the
      // election does or does not know - so a load-balancer outage stalls the
      // trim only where a writer actually lives.
      deps.electedPrimary = sinon.stub().resolves(ElectedPrimary.UNKNOWN);
      deps.isComponentRunningLocally = sinon.stub().resolves(false);

      const result = await appEvacuationSafety.canSafelyRemoveApp('palworld1', deps);

      expect(result.safe).to.equal(true);
      expect(deps.electedPrimary.called).to.equal(false);
    });

    it('never asks the election about an app with no g: component', async () => {
      // `s:` and `r:` components are stateful but have no primary at all, so
      // demanding an election verdict for them would stall their trim for good.
      deps.getApplicationGlobalSpecifications.resolves({
        name: 'shared1',
        version: 8,
        compose: [{ name: 'db', containerData: 's:/data' }],
        instances: 2,
      });
      deps.electedPrimary = sinon.stub().resolves(ElectedPrimary.UNKNOWN);

      const result = await appEvacuationSafety.canSafelyRemoveApp('shared1', { ...deps, handedBack: new Set(['db_shared1']) });

      expect(result.safe).to.equal(true);
      expect(deps.electedPrimary.called).to.equal(false);
    });

    // These two use an app with NO g: component on purpose. A g: app reaches
    // the election check and would throw a TypeError on the missing dependency
    // anyway, so it cannot tell an explicit requirement from an accident. An
    // s: app never reaches that call at all: without the requirement the
    // omission is invisible and the removal comes back safe.
    const sharedOnlySpec = {
      name: 'shared1',
      version: 8,
      compose: [{ name: 'db', containerData: 's:/data' }],
      instances: 2,
    };

    it('refuses, loudly, when a caller omits the election check altogether', async () => {
      // It used to default to `async () => false` - the one unavailable input
      // in this function that answered instead of refusing. A caller that
      // cannot ask must not be told the removal is safe.
      deps.getApplicationGlobalSpecifications.resolves(sharedOnlySpec);
      delete deps.electedPrimary;

      const result = await appEvacuationSafety.canSafelyRemoveApp('shared1', deps);

      expect(result.safe).to.equal(false);
      expect(result.code).to.equal('CHECK_FAILED');
      expect(result.reason).to.contain('electedPrimary');
    });

    it('refuses when a caller omits who is shutting down', async () => {
      deps.getApplicationGlobalSpecifications.resolves(sharedOnlySpec);
      delete deps.shuttingDownDevices;

      const result = await appEvacuationSafety.canSafelyRemoveApp('shared1', deps);

      expect(result.safe).to.equal(false);
      expect(result.code).to.equal('CHECK_FAILED');
    });

    it('refuses when a caller omits the running-component check', async () => {
      deps.getApplicationGlobalSpecifications.resolves(sharedOnlySpec);
      delete deps.isComponentRunningLocally;

      const result = await appEvacuationSafety.canSafelyRemoveApp('shared1', deps);

      expect(result.safe).to.equal(false);
      expect(result.code).to.equal('CHECK_FAILED');
    });
  });

  describe('instances are counted per host, not per node slot', () => {
    it('does not treat a second slot on our own machine as another copy', async () => {
      // 329 target slots sit on 148 machines. Two locations at one address fail
      // together and are being evacuated together, so they were never two copies.
      deps.getApplicationGlobalSpecifications.resolves(statefulSpec({ instances: 2 }));
      deps.appLocation.resolves(locations(LOCAL, '1.2.3.4:16137'));

      const result = await appEvacuationSafety.canSafelyRemoveApp('palworld1', deps);

      expect(result.safe).to.equal(false);
      expect(result.reason).to.contain('only host');
    });

    it('counts distinct hosts once each', () => {
      const counted = appEvacuationSafety.otherHostCount(
        locations(LOCAL, '5.6.7.8:16127', '5.6.7.8:16137', '9.9.9.9:16127'),
        LOCAL,
      );

      expect(counted).to.equal(2);
    });
  });

  describe('syncedComponents', () => {
    it('reads the sync mode through the mount parser, not a substring', () => {
      // `/dogs/data` contains "g:" nowhere but a naive check on the letter would
      // still trip; the canonical parser is what keeps this honest.
      const components = appEvacuationSafety.syncedComponents({
        name: 'app', version: 8, compose: [{ name: 'c', containerData: '/dogs/data' }],
      });

      expect(components).to.be.empty;
    });

    it('names the folder id each synced component owns', () => {
      const components = appEvacuationSafety.syncedComponents(statefulSpec());

      expect(components).to.have.lengthOf(1);
      expect(components[0].folderId).to.equal('fluxserver_palworld1');
      expect(components[0].syncMode).to.equal('g');
    });
  });
});
