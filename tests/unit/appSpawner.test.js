const { expect } = require('chai');
const { InstallOutcome } = require('../../ZelBack/src/services/utils/installOutcome');
const { SpawnerStopped } = require('../../ZelBack/src/services/utils/spawnerControl');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { MongoNetworkTimeoutError } = require('mongodb');
const { isDatabaseError } = require('../../ZelBack/src/services/dbHelper');
const realPlacementFeasibility = require('../../ZelBack/src/services/appPlacement/placementFeasibility');
const realImageManager = require('../../ZelBack/src/services/appSecurity/imageManager');
const { resetGlobalState } = require('./fixtures/globalState');

describe('appSpawner tests', () => {
  let appSpawner;
  let logStub;
  let configStub;
  let globalStateStub;
  let aggregateStub;
  let delayStub;
  let spawnerControlStub;
  let attemptStub;
  let daemonSyncStub;
  let placementFeasibilityStub;
  let upnpdStub;

  // /16 fault-domain arithmetic, mirroring placementFeasibility's no-table fallback
  function testFaultDomain(address) {
    if (typeof address !== 'string' || !address) return null;
    const ip = address.split(':')[0];
    const parts = ip.split('.');
    if (parts.length !== 4) return null;
    return `net:${parts[0]}.${parts[1]}.0.0/16`;
  }

  function createConfigStub(overrides = {}) {
    return {
      database: {
        daemon: { database: 'daemon' },
        appslocal: { database: 'localapps' },
        appsglobal: { database: 'globalapps' },
      },
      fluxapps: {
        installation: { delay: 300 },
        daemonPONFork: 2020000,
        blocksLasting: 22000,
        newMinBlocksAllowance: 100,
        spawnDeferrals: { domainShareMs: { enterprise: 1920000, standard: 1920000 } },
        maxAppsPerNode: 200,
        ...overrides,
      },
    };
  }

  // The real module, reset, rather than an object shaped like it. A hand-written
  // double is correct only until the module gains a member: the member is absent,
  // the caller's catch swallows the TypeError, and the failure surfaces in some
  // unrelated assertion.
  function createGlobalStateStub() {
    const state = resetGlobalState();
    state.appDatabase.open('test');
    // Acquisition waits on the network policy the way it waits on the db. Open by
    // default here so every other case exercises what it means to; the gate's own
    // behaviour is asserted in 'policy gate' below.
    state.policyReady = true;
    state.fluxNodeWasAlreadyConfirmed = true;
    state.firstExecutionAfterItsSynced = false;
    // Wired from cacheManager when a node boots, so null in a unit process. The
    // spawner calls .has on both without guarding, which is correct on a node
    // and a TypeError here - swallowed by its own catch, and read as the app
    // simply not being selected.
    state.spawnErrorsLongerAppCache = new Map();
    state.trySpawningGlobalAppCache = new Map();
    return state;
  }


  function buildModule(opts = {}) {
    upnpdStub = opts.upnpd ?? { upnpKnown: sinon.stub().returns(true), whenUpnpKnown: sinon.stub().resolves() };
    configStub = createConfigStub(opts.configOverrides);
    globalStateStub = createGlobalStateStub();
    if (opts.globalStateOverrides) {
      Object.assign(globalStateStub, opts.globalStateOverrides);
    }
    // Getter-only on the real module, so queued entries go in rather than over it.
    if (opts.checkLater) globalStateStub.appsToBeCheckedLater.push(...opts.checkLater);

    logStub = { error: sinon.stub(), info: sinon.stub(), warn: sinon.stub() };
    placementFeasibilityStub = {
      // the selection filter runs the real shared matcher - a pure function;
      // re-stating its semantics in a stub is the defect class the parity
      // suite exists to prevent
      nodeLocationMatchesGeolocation: realPlacementFeasibility.nodeLocationMatchesGeolocation,
      // the region count as the real module answers it with no table loaded:
      // every copy is placed in the region
      countInRegion: opts.countInRegion ?? ((addresses) => addresses.length),
      inRegionTest: opts.inRegionTest ?? (() => () => true),
      specNamesThisNode: sinon.stub().resolves(opts.namesThisNode ?? false),
      // one computation carries both the share and the domain function it was
      // computed with - the spawner keys every domain through the latter
      placementComputation: sinon.stub().resolves({
        feasibility: {
          instances: 3,
          candidateCount: 10,
          domainCount: 10,
          maxPerDomain: 1,
          placeable: true,
          tableAvailable: false,
          tableGenerated: null,
          ...opts.placementShare,
        },
        domainOf: testFaultDomain,
      }),
      faultDomain: sinon.stub().callsFake(async (address) => testFaultDomain(address)),
      countHeldInDomain: async (locations, domainKey, domainOf) => (locations ?? [])
        .filter((location) => (domainOf ?? testFaultDomain)(location.ip) === domainKey).length,
    };
    aggregateStub = sinon.stub().resolves(opts.aggregateResult || []);
    // The first delay(s) resolve normally, subsequent calls reject to break
    // recursion. Tests exercising the post-install self-check need the
    // one-minute settle delay to resolve too, so they pass resolveDelays: 2.
    delayStub = sinon.stub();
    const resolvedDelays = opts.resolveDelays ?? 1;
    for (let i = 0; i < resolvedDelays; i += 1) {
      delayStub.onCall(i).resolves();
    }
    delayStub.rejects(new Error('break recursion'));
    daemonSyncStub = sinon.stub().returns({
      data: { height: opts.daemonHeight || 2555563, synced: true },
    });

    // registerAppLocally answers an InstallOutcome, not a boolean: `false` used
    // to mean both "another operation held the node" and "it failed and the app
    // is gone", and the spawner told them apart by matching on error text.
    const installStubRef = opts.installStub ?? sinon.stub().resolves(InstallOutcome.INSTALLED);

    attemptStub = {
      forApp: sinon.stub(),
      sleep: opts.sleepStub ?? delayStub,
      holdForInstall: opts.holdForInstall ?? sinon.stub().returns(() => {}),
      end: sinon.stub(),
    };
    spawnerControlStub = {
      SpawnerStopped,
      setRunner: sinon.stub(),
      setReady: sinon.stub().resolves(),
      beginAttempt: sinon.stub().returns(attemptStub),
    };

    appSpawner = proxyquire('../../ZelBack/src/services/appLifecycle/appSpawner', {
      config: configStub,
      '../upnpd': upnpdStub,
      '../utils/spawnerControl': spawnerControlStub,
      '../dbHelper': {
        databaseConnection: sinon.stub().returns({ db: sinon.stub().returns({}) }),
        aggregateInDatabase: aggregateStub,
        findInDatabase: opts.localAppsRead ?? sinon.stub().resolves([]),
        isDatabaseError,
      },
      '../serviceHelper': {
        delay: delayStub,
        ensureNumber: sinon.stub().returnsArg(0),
      },
      '../generalService': {
        checkSynced: sinon.stub().resolves(true),
        isNodeStatusConfirmed: sinon.stub().resolves(true),
        nodeTier: sinon.stub().resolves('cumulus'),
        // A spec's nodes[] entry names this node by socket address OR by collateral
        // outpoint; the spawner resolves the latter once per pass.
        obtainNodeCollateralInformation: sinon.stub().resolves(
          opts.collateral === undefined ? { txhash: 'a'.repeat(64), txindex: 0 } : opts.collateral,
        ),
      },
      '../benchmarkService': {
        getBenchmarks: sinon.stub().resolves({
          status: 'success',
          data: { ipaddress: '192.168.1.1' },
        }),
      },
      '../fluxNetworkHelper': {
        getLocalSocketAddress: sinon.stub().resolves('192.168.1.1:16127'),
        isPortOpen: sinon.stub().resolves(true),
        isPlacementHeld: sinon.stub().returns(Boolean(opts.placementHold)),
        getPlacementHold: sinon.stub().returns(opts.placementHold ?? null),
      },
      '../nodeDosState': {
        isNodeDos: sinon.stub().returns(false),
      },
      '../daemonService/daemonServiceMiscRpcs': {
        isDaemonSynced: daemonSyncStub,
      },
      '../../lib/log': logStub,
      '../appQuery/appQueryService': {
        listRunningApps: sinon.stub().resolves({ status: 'success', data: opts.runningApps ?? [] }),
        installedApps: sinon.stub().resolves({ status: 'success', data: opts.installedApps ?? [] }),
      },
      '../appDatabase/registryManager': {
        // The post-install self-check re-reads the running list after this
        // node's own install; tests exercising it provide that view via
        // opts.finalAppLocations (returned once the install stub has run).
        appLocation: (() => {
          const stub = sinon.stub();
          stub.callsFake(() => {
            if (opts.finalAppLocations && installStubRef.called) {
              return Promise.resolve(opts.finalAppLocations);
            }
            // The list as it stands by the spawner's SECOND count, for tests that
            // need running copies to arrive between the two.
            if (opts.recheckAppLocations && stub.callCount > 1) {
              return Promise.resolve(opts.recheckAppLocations);
            }
            return Promise.resolve(opts.appLocations || []);
          });
          return stub;
        })(),
        // The list after the collision wait includes this node's own claim; tests
        // exercising the post-broadcast share resolver provide it via
        // opts.finalInstallingLocations (returned from the 4th fetch onwards).
        appInstallingLocation: (() => {
          const stub = sinon.stub();
          stub.callsFake(() => {
            // The spawner counts twice: once while choosing, and again after it
            // has selected and cached the app. Between the two, other nodes
            // claim - which is the only way to reach the second check's decline.
            // opts.recheckInstallingLocations is the list as it stands by then.
            if (opts.finalInstallingLocations && stub.callCount > 3) {
              return Promise.resolve(opts.finalInstallingLocations);
            }
            if (opts.recheckInstallingLocations && stub.callCount > 1) {
              return Promise.resolve(opts.recheckInstallingLocations);
            }
            return Promise.resolve(opts.installingLocations || []);
          });
          return stub;
        })(),
        // Claims held against each candidate, keyed by lowercased name. Empty
        // means nothing is claimed - the same answer the real grouped read
        // gives when no install is in flight.
        installingCountsByApp: sinon.stub().callsFake(() => Promise.resolve(
          new Map(Object.entries(opts.installingCounts ?? {})),
        )),
        getApplicationGlobalSpecifications: sinon.stub().resolves(opts.appSpec || null),
        expireGlobalApplications: sinon.stub().resolves(),
        storeAppInstallingMessage: opts.claimStub ?? sinon.stub().resolves(),
        getRunningAppIpList: sinon.stub().resolves([]),
        countAppInstallingErrors: sinon.stub().resolves(opts.errorCount ?? 0),
      },
      '../appSecurity/imageManager': {
        checkApplicationImagesCompliance: opts.complianceStub ?? sinon.stub().resolves(),
        verifyRepository: sinon.stub().resolves(),
        // EMPTY BY DEFAULT, WHICH IS NOT THE SAME AS NULL. An empty list is a blocklist
        // that was read and blocks nothing, so the candidate filter is inert; null is a
        // node that could not read one at all, and the pass refuses rather than selecting
        // an app it cannot judge. A test about that case passes null for itself.
        // The matcher is the real implementation: a double of it would let a test pass on
        // matching rules the node does not have.
        // Presence, not `??`: null is a meaningful value here - the node could not read a
        // list - and a nullish default would answer an explicit null with the empty list,
        // which is the opposite case and the one every other test wants.
        getBlocklist: sinon.stub().resolves(
          Object.prototype.hasOwnProperty.call(opts, 'blocklist') ? opts.blocklist : [],
        ),
        blockedReasonFor: realImageManager.blockedReasonFor,
      },
      '../appRequirements/hwRequirements': {
        checkAppRequirements: sinon.stub().resolves(),
        geolocationAdmits: sinon.stub().resolves({
          verdict: 'PASS', source: null, reason: null, outside: false,
        }),
        totalAppHWRequirements: sinon.stub().returns({ cpu: 1, ram: 1000, hdd: 10 }),
        checkAppCpuBurstHeadroom: sinon.stub().resolves(),
      },
      '../appNetwork/portManager': {
        ensureApplicationPortsNotUsed: sinon.stub().resolves(),
        siblingHoldingPort: (opts.siblingCheck ?? sinon.stub()).resolves(opts.siblingHoldingPort ?? null),
        checkInstallingAppPortAvailable: (opts.portCheck ?? sinon.stub()).resolves({
          ok: opts.portsAvailable ?? true,
          reason: (opts.portsAvailable ?? true) ? 'proven' : 'notOurs',
        }),
        releaseTestedPorts: opts.releaseTestedPorts ?? sinon.stub().resolves(),
      },
      '../appQuery/resourceQueryService': {
        appsResources: sinon.stub().resolves({ status: 'success', data: { unreadable: opts.unaccounted ?? [] } }),
        unaccountedApps: (response) => (response.status === 'success' ? response.data.unreadable : []),
      },
      '../utils/appUtilities': {
        getAppPorts: sinon.stub().returns([]),
      },
      '../appSystem/systemIntegration': {
        systemArchitecture: sinon.stub().resolves('amd64'),
        nodeFullGeolocation: sinon.stub().returns(opts.nodeGeoString ?? 'US-NY'),
      },
      '../appPlacement/ipLocationStore': {
        lookup: opts.storeLookup ?? sinon.stub().resolves(null),
        isStoreUnavailable: () => false,
      },
      '../utils/globalState': globalStateStub,
      '../geolocationService': {
        isStaticIP: sinon.stub().returns(false),
        isDataCenter: sinon.stub().returns(false),
      },
      './advancedWorkflows': {
        getPeerAppsInstallingErrorMessages: sinon.stub().resolves(),
      },
      '../fluxCommunicationMessagesSender': {
        broadcastMessageToOutgoing: sinon.stub().resolves(),
        broadcastMessageToIncoming: sinon.stub().resolves(),
        broadcastMessageToAll: sinon.stub().resolves(),
        signBroadcast: opts.signStub ?? sinon.stub().callsFake(async (data) => ({ serialised: `signed:${data.type}`, message: { data } })),
        sendToAll: opts.sendStub ?? sinon.stub().resolves(),
      },
      '../utils/appConstants': {
        globalAppsInformation: 'appsInformation',
        localAppsInformation: 'localAppsInformation',
      },
      '../utils/enterpriseNetwork': {
        getCachedEnterpriseIdentity: sinon.stub().returns(false),
        getSpawnDelays: sinon.stub().returns({ shortDelayTime: 60000, delayTime: 60000 }),
        filterAppsByOwnership: sinon.stub().callsFake((apps) => apps),
        isEnterpriseAppOwner: opts.isEnterpriseAppOwner || sinon.stub().returns(false),
      },
      '../utils/cacheManager': {
        FluxCacheManager: { oneHour: 3600000 },
      },
      '../appMessaging/messageStore': {
        storeAppInstallingMessage: opts.withdrawalStub ?? sinon.stub().resolves(true),
        storeAppInstallingErrorMessage: opts.installingErrorStub ?? sinon.stub().resolves(true),
        storeSignedAppInstallingBroadcast: opts.signedClaimStub ?? sinon.stub().resolves(),
      },
      './appInstaller': {
        registerAppLocally: installStubRef,
      },
      './appUninstaller': {
        removeAppLocally: opts.removeAppLocallyStub ?? sinon.stub().resolves(),
      },
      '../appPlacement/placementFeasibility': placementFeasibilityStub,
      '../outboundPathService': {
        isRedirected: sinon.stub().returns(Boolean(opts.outboundRedirected)),
      },
    });
  }

  afterEach(() => {
    sinon.restore();
  });

  describe('initialize', () => {
    beforeEach(() => buildModule());

    it('should initialize appInstaller and appUninstaller dependencies', () => {
      const deps = {
        appInstaller: { registerAppLocally: sinon.stub() },
        appUninstaller: { removeAppLocally: sinon.stub() },
      };
      appSpawner.initialize(deps);
      expect(appSpawner.initialize).to.be.a('function');
    });

    it('should handle empty dependencies object', () => {
      appSpawner.initialize({});
      expect(appSpawner.initialize).to.be.a('function');
    });
  });

  describe('trySpawningGlobalApplication', () => {
    beforeEach(() => buildModule());

    it('should be exported as a function', () => {
      expect(appSpawner.trySpawningGlobalApplication).to.be.a('function');
    });
  });

  // A node cannot tell "I am not an enterprise node" from "I have not read the policy"
  // until it has the node->owners map. Guessing the first is how an enterprise node fills
  // itself with apps it must not host and then has them uninstalled from under it, so
  // acquisition waits on the gate the way it waits on the database.
  describe('policy gate', () => {
    function infoLoggedIncludes(substr) {
      return logStub.info.getCalls().some((c) => typeof c.args[0] === 'string' && c.args[0].includes(substr));
    }

    it('installs nothing while the policy gate is shut', async () => {
      // aggregateStub is the first thing the install path reaches, so it not being
      // called is the evidence the pass really stopped here rather than logging and
      // walking on - the same trap the placement-hold tests below were written for.
      buildModule();
      globalStateStub.policyReady = false;

      const delay = await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(infoLoggedIncludes('Network policy not yet obtained')).to.equal(true);
      expect(aggregateStub.called).to.equal(false);
      expect(delay).to.be.a('number');
    });

    it('proceeds once the gate opens', async () => {
      buildModule();
      globalStateStub.policyReady = true;

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(aggregateStub.called).to.equal(true);
    });
  });

  // The port test and the install map through the router only on a node that maps through
  // UPnP, which flux-upnpd says as it starts.
  describe('UPnP gate', () => {
    it('waits for flux-upnpd to say whether the node maps through UPnP, then installs', async () => {
      let known;
      buildModule({
        upnpd: {
          upnpKnown: sinon.stub().returns(false),
          whenUpnpKnown: sinon.stub().returns(new Promise((resolve) => { known = resolve; })),
        },
      });
      globalStateStub.policyReady = true;

      const spawning = appSpawner.trySpawningGlobalApplication().catch(() => {});
      await new Promise(setImmediate);
      expect(aggregateStub.called, 'nothing before flux-upnpd has spoken').to.equal(false);
      known();
      await spawning;

      expect(aggregateStub.called).to.equal(true);
    });
  });

  describe('placement hold', () => {
    function infoLoggedIncludes(substr) {
      return logStub.info.getCalls().some((c) => typeof c.args[0] === 'string' && c.args[0].includes(substr));
    }

    it('refuses to install while the node is held back', async () => {
      // The hold is stage one of the residential design and the only stage that
      // ships an immediate behaviour change, and nothing asserted it actually
      // stops anything: deleting `return installDelay;` while keeping the log
      // and the publish left the whole file green. aggregateStub is the first
      // thing the install path reaches, so it not being called is the evidence
      // the pass really stopped here.
      buildModule({ placementHold: 'residential node not running ArcaneOS' });

      const delay = await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(infoLoggedIncludes('held back from new placements')).to.equal(true);
      expect(aggregateStub.called).to.equal(false);
      expect(delay).to.be.a('number');
    });

    it('goes no further than the hold, even with work waiting', async () => {
      // Held with apps that WOULD be installable: without the return, the pass
      // walks on into the spawn path and the log line above is decoration.
      buildModule({
        placementHold: 'residential node not running ArcaneOS',
        aggregateResult: [{ name: 'someapp', hash: 'h1', height: 100 }],
      });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(aggregateStub.called).to.equal(false);
    });

    it('installs as usual when the node is not held', async () => {
      buildModule();

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(infoLoggedIncludes('held back from new placements')).to.equal(false);
      // The other half of the pair: unheld, the pass reaches the install path,
      // so the assertion above is about the hold and not about the pass being
      // stopped by something else entirely.
      expect(aggregateStub.called).to.equal(true);
    });
  });

  // A node's report names every app it holds, and no node takes one naming more
  // than maxAppsPerNode: an app installed and stopped counts as one held.
  describe('the most apps a node holds', () => {
    const held = (count) => Array.from({ length: count }, (_, i) => ({ name: `held${i}` }));

    it('takes no app once it holds maxAppsPerNode, though none of them runs', async () => {
      buildModule({ installedApps: held(200), runningApps: [], aggregateResult: [{ name: 'someapp', hash: 'h1', height: 100 }] });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(aggregateStub.called, 'the pass went on to choose an app').to.equal(false);
    });

    it('goes on to choose an app while it holds fewer', async () => {
      buildModule({ installedApps: held(199), runningApps: [] });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(aggregateStub.called).to.equal(true);
    });
  });

  describe('enterprise node-IP targeting filter', () => {
    const MY_IP = '192.168.1.1'; // matches the stubbed getLocalSocketAddress

    function makeApp(overrides = {}) {
      return {
        name: 'targetedapp',
        hash: 'hash-targetedapp',
        actual: 0,
        required: 3,
        nodes: [],
        geolocation: [],
        version: 8,
        // enterprise:true makes the function short-circuit at the ArcaneOS check
        // right after selection, keeping these tests shallow.
        enterprise: true,
        owner: 'normalOwner',
        ...overrides,
      };
    }

    function infoLogged(substr) {
      return logStub.info.getCalls().some((c) => typeof c.args[0] === 'string' && c.args[0].includes(substr));
    }

    it('drops a v8 enterprise-owned app whose targeted IP is not this node', async () => {
      buildModule({
        aggregateResult: [makeApp({ owner: 'enterpriseOwnerX', nodes: ['10.0.0.99'] })],
        isEnterpriseAppOwner: (owner) => owner === 'enterpriseOwnerX',
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(infoLogged('No app currently to be processed')).to.be.true;
      expect(infoLogged('selected to try to spawn')).to.be.false;
    });

    // A nodes[] entry names a node by socket address OR by collateral outpoint, and
    // the validator sizes its length check for the outpoint. This filter compared
    // addresses only, so an outpoint-pinned enterprise app matched nowhere - and a
    // candidate dropped by a filter reports nothing, so it would have looked like the
    // enterprise feature simply not placing the app.
    it('keeps a v8 enterprise-owned app pinned by collateral outpoint', async () => {
      const outpoint = `${'a'.repeat(64)}:0`; // matches the collateral stub
      buildModule({
        aggregateResult: [makeApp({ owner: 'enterpriseOwnerX', nodes: [outpoint] })],
        isEnterpriseAppOwner: (owner) => owner === 'enterpriseOwnerX',
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(infoLogged('selected to try to spawn')).to.be.true;
    });

    it('drops a v8 enterprise-owned app pinned to another node\'s collateral', async () => {
      buildModule({
        aggregateResult: [makeApp({ owner: 'enterpriseOwnerX', nodes: [`${'b'.repeat(64)}:0`] })],
        isEnterpriseAppOwner: (owner) => owner === 'enterpriseOwnerX',
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(infoLogged('selected to try to spawn')).to.be.false;
    });

    it('falls back to address matching when the collateral cannot be resolved', async () => {
      buildModule({
        collateral: null,
        aggregateResult: [makeApp({ owner: 'enterpriseOwnerX', nodes: [MY_IP] })],
        isEnterpriseAppOwner: (owner) => owner === 'enterpriseOwnerX',
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(infoLogged('selected to try to spawn')).to.be.true;
    });

    it('keeps a v8 enterprise-owned app whose targeted IP matches this node', async () => {
      buildModule({
        aggregateResult: [makeApp({ owner: 'enterpriseOwnerX', nodes: [MY_IP] })],
        isEnterpriseAppOwner: (owner) => owner === 'enterpriseOwnerX',
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(infoLogged('selected to try to spawn')).to.be.true;
    });

    // Was: 'still lets a v8 non-enterprise app through when its targeted IP is not this
    // node'. That was the `|| app.version >= 8` bypass, which let any node take a pinned
    // v8 app and install it elsewhere 30 to 57 minutes later. A pin is a pin for every
    // version and every owner now, so the same case asserts the opposite.
    it('drops a v8 app pinned elsewhere even when its owner is not an enterprise owner', async () => {
      buildModule({
        aggregateResult: [makeApp({ owner: 'normalOwner', nodes: ['10.0.0.99'] })],
        isEnterpriseAppOwner: () => false,
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(infoLogged('selected to try to spawn')).to.be.false;
    });

    it('keeps an enterprise-owned app that targets no nodes (no IP restriction) (finding #12)', async () => {
      buildModule({
        aggregateResult: [makeApp({ owner: 'enterpriseOwnerX', nodes: [] })],
        isEnterpriseAppOwner: (owner) => owner === 'enterpriseOwnerX',
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(infoLogged('selected to try to spawn')).to.be.true;
    });

    // The pool counts running instances, so an app whose remaining slots are
    // already claimed still reads as short. Selection is a lottery over what
    // survives these filters, so a candidate that cannot be helped must be gone
    // before the draw - otherwise it can win it, and the node spawns nothing.
    it('does not select an app whose remaining slots are already claimed', async () => {
      buildModule({
        aggregateResult: [makeApp()],
        installingCounts: { targetedapp: 3 },
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(infoLogged('No app currently to be processed')).to.be.true;
      expect(infoLogged('selected to try to spawn')).to.be.false;
    });

    it('still selects an app whose claims leave a slot open', async () => {
      buildModule({
        aggregateResult: [makeApp()],
        installingCounts: { targetedapp: 2 },
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(infoLogged('selected to try to spawn')).to.be.true;
    });

    it('matches claims to candidates case-insensitively, as every other lookup does', async () => {
      buildModule({
        aggregateResult: [makeApp({ name: 'TargetedApp' })],
        installingCounts: { targetedapp: 3 },
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(infoLogged('selected to try to spawn')).to.be.false;
    });

    describe('geolocation selection filter', () => {
      // Selection shares one eligibility implementation with counting and the
      // install gate. The old string-prefix filters hid every table-vocabulary
      // region pin from spawning (ip-api never returns ISO codes) and stripped
      // _NONE, turning a no-op deny into a whole-country selection ban - both
      // proven against the pre-fix filters verbatim before this rework.
      const HESSE = { region: 'DE-HE' };

      function geoModule(geolocation, lookupResult) {
        buildModule({
          aggregateResult: [makeApp({ geolocation })],
          nodeGeoString: 'EU_DE_Hesse',
          storeLookup: sinon.stub().resolves(lookupResult === undefined ? null : {
            org: 'aabbccddeeff', block: null, countryCode: 'DE', continentCode: 'EU', region: lookupResult.region,
          }),
        });
      }

      it('selects a table-vocabulary region pin on a node the table places in it', async () => {
        geoModule(['acEU_DE_DE-HE'], HESSE);
        await appSpawner.trySpawningGlobalApplication().catch(() => {});
        expect(infoLogged('selected to try to spawn')).to.be.true;
      });

      it('does not select a region pin when the table places this node elsewhere', async () => {
        geoModule(['acEU_DE_DE-HE'], { region: 'DE-BY' });
        await appSpawner.trySpawningGlobalApplication().catch(() => {});
        expect(infoLogged('No app currently to be processed')).to.be.true;
      });

      it('does not select a region pin when its own region is unknown - a pin needs proof', async () => {
        geoModule(['acEU_DE_DE-HE'], undefined);
        await appSpawner.trySpawningGlobalApplication().catch(() => {});
        expect(infoLogged('No app currently to be processed')).to.be.true;
      });

      it('keeps selecting an a!c.._NONE app - the deny is a no-op, not a country ban', async () => {
        geoModule(['acEU', 'a!cEU_DE_NONE'], HESSE);
        await appSpawner.trySpawningGlobalApplication().catch(() => {});
        expect(infoLogged('selected to try to spawn')).to.be.true;
      });

      it('selects a legacy name-shaped region pin at country granularity - the installer arbitrates', async () => {
        geoModule(['acEU_DE_Bavaria'], HESSE);
        await appSpawner.trySpawningGlobalApplication().catch(() => {});
        expect(infoLogged('selected to try to spawn')).to.be.true;
      });
    });

    // An app whose copies leave by the count in its region (placementRule) is
    // short while its region holds fewer than its instance count, whatever it
    // holds outside it. A loose app short in all may be filled from outside.
    describe('counting the copies an app\'s region holds', () => {
      const GERMANY = { continentCode: 'EU', countryCode: 'DE', region: 'DE-HE' };
      const FRANCE = { continentCode: 'EU', countryCode: 'FR', region: 'FR-IDF' };
      const synced = [{ name: 'world', containerData: 'g:/data' }];
      const threeCopies = ['10.0.0.1:16127', '10.0.0.2:16127', '10.0.0.3:16127'];

      // A placement rule is read once per specification hash, so each case is a
      // specification of its own.
      let specs = 0;
      function regionModule({ app, inRegion, here = GERMANY }) {
        specs += 1;
        buildModule({
          aggregateResult: [makeApp({
            enterprise: false, hash: `hash-region-${specs}`, geolocation: ['acEU_DE'], actual: threeCopies.length, locations: threeCopies, ...app,
          })],
          nodeGeoString: 'EU_DE_Hesse',
          storeLookup: sinon.stub().resolves({ org: 'aabbccddeeff', block: null, ...here }),
          countInRegion: () => inRegion,
        });
      }

      it('takes an app with synced data whose region holds fewer than its instance count, though it has that many copies', async () => {
        regionModule({ app: { compose: synced }, inRegion: 1 });
        await appSpawner.trySpawningGlobalApplication().catch(() => {});
        expect(infoLogged('selected to try to spawn')).to.be.true;
      });

      it('does not take it once its region holds the instance count', async () => {
        regionModule({ app: { compose: synced }, inRegion: 3 });
        await appSpawner.trySpawningGlobalApplication().catch(() => {});
        expect(infoLogged('No installable application found') || infoLogged('No app currently to be processed')).to.be.true;
      });

      it('takes a keep app with no synced data the same way', async () => {
        regionModule({ app: { compose: [{ name: 'www', containerData: '/data' }], description: 'geolocationMode:keep' }, inRegion: 1 });
        await appSpawner.trySpawningGlobalApplication().catch(() => {});
        expect(infoLogged('selected to try to spawn')).to.be.true;
      });

      it('does not take a strict app with no synced data that has its count in all, wherever its copies are', async () => {
        regionModule({ app: { compose: [{ name: 'www', containerData: '/data' }] }, inRegion: 1 });
        await appSpawner.trySpawningGlobalApplication().catch(() => {});
        expect(infoLogged('selected to try to spawn')).to.be.false;
      });

      it('takes a loose app short in all on a node outside its region', async () => {
        regionModule({
          app: { compose: synced, description: 'geolocationMode:loose', actual: 2, locations: threeCopies.slice(0, 2) },
          inRegion: 2,
          here: FRANCE,
        });
        await appSpawner.trySpawningGlobalApplication().catch(() => {});
        expect(infoLogged('selected to try to spawn')).to.be.true;
      });

      it('does not take a loose app on a node outside its region while it has its count in all', async () => {
        regionModule({
          app: { compose: synced, description: 'geolocationMode:loose' }, inRegion: 2, here: FRANCE,
        });
        await appSpawner.trySpawningGlobalApplication().catch(() => {});
        expect(infoLogged('selected to try to spawn')).to.be.false;
      });

      it('does not take a keep app on a node outside its region, however short it is', async () => {
        regionModule({
          app: {
            compose: synced, description: 'geolocationMode:keep', actual: 1, locations: threeCopies.slice(0, 1),
          },
          inRegion: 0,
          here: FRANCE,
        });
        await appSpawner.trySpawningGlobalApplication().catch(() => {});
        expect(infoLogged('selected to try to spawn')).to.be.false;
      });
    });

    describe('where this node is, when its own report and the table disagree', () => {
      // Every test above has the two agreeing, so none of them can show which one
      // selection reads - and it used to read the node's own report for continent
      // and country while the candidate count and the install gate both read the
      // table. The count has no alternative: it answers for thousands of nodes it
      // cannot ask. Measured across the fleet the two disagree on country for
      // about one node in thirteen, and the table is right in the large majority
      // of those, so the disagreement is not rare and not evenly split.
      function geoSources({ geolocation, selfReport, tableHit }) {
        buildModule({
          aggregateResult: [makeApp({ geolocation })],
          nodeGeoString: selfReport,
          storeLookup: sinon.stub().resolves(
            tableHit === null ? null : { org: 'aabbccddeeff', block: null, ...tableHit },
          ),
        });
      }

      it('selects an app pinned to the country the TABLE puts it in, over its own report', async () => {
        // The defect: the count credits this node to the table's country, so the
        // app is short by one that never volunteers - it reads as an app sitting
        // below its instance count with candidates apparently available.
        geoSources({
          geolocation: ['acEU_DE'],
          selfReport: 'EU_FR_Ile-de-France',
          tableHit: { continentCode: 'EU', countryCode: 'DE', region: 'DE-HE' },
        });
        await appSpawner.trySpawningGlobalApplication().catch(() => {});
        expect(infoLogged('selected to try to spawn')).to.be.true;
      });

      it('does not select an app pinned to the country its own report claims, when the table disagrees', async () => {
        // The other direction costs a draw rather than correctness - the install
        // gate reads the table and would refuse it - but a candidate that cannot
        // install can still win the lottery ahead of one that could.
        geoSources({
          geolocation: ['acEU_DE'],
          selfReport: 'EU_DE_Hesse',
          tableHit: { continentCode: 'EU', countryCode: 'FR', region: 'FR-IDF' },
        });
        await appSpawner.trySpawningGlobalApplication().catch(() => {});
        expect(infoLogged('No app currently to be processed')).to.be.true;
      });

      it('falls back to its own report when the table cannot place it at all', async () => {
        // The count treats a node it cannot place as unprovable and includes it,
        // so falling back here can only make selection stricter than the count -
        // the safe direction, and the same fallback the install gate takes.
        geoSources({
          geolocation: ['acEU_DE'],
          selfReport: 'EU_DE_Hesse',
          tableHit: null,
        });
        await appSpawner.trySpawningGlobalApplication().catch(() => {});
        expect(infoLogged('selected to try to spawn')).to.be.true;
      });
    });
  });

  describe('blocklist selection filter', () => {
    function candidate(overrides = {}) {
      return {
        name: 'orbitapp',
        hash: 'a'.repeat(64),
        actual: 0,
        required: 1,
        nodes: [],
        geolocation: [],
        version: 8,
        enterprise: true,
        owner: '1OrbitOwner',
        ...overrides,
      };
    }

    function selectionLogged(substr) {
      return logStub.info.getCalls().some((c) => typeof c.args[0] === 'string' && c.args[0].includes(substr));
    }

    function entry(kind, value) {
      return [{ kind, value, reason: 'test', added: '2026-09-12' }];
    }

    it('does not select an app blocked by hash', async () => {
      buildModule({ aggregateResult: [candidate()], blocklist: entry('hash', 'a'.repeat(64)) });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(selectionLogged('selected to try to spawn')).to.be.false;
      expect(selectionLogged('No app currently to be processed')).to.be.true;
    });

    it('does not select an app blocked by name', async () => {
      buildModule({ aggregateResult: [candidate()], blocklist: entry('name', 'orbitapp') });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(selectionLogged('selected to try to spawn')).to.be.false;
    });

    it('does not select an app whose owner is blocked', async () => {
      buildModule({ aggregateResult: [candidate()], blocklist: entry('owner', '1OrbitOwner') });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(selectionLogged('selected to try to spawn')).to.be.false;
    });

    it('names the blocklist in the candidacy breakdown', async () => {
      // The pass ends in "No app currently to be processed" whichever filter took
      // the candidates, so the stage has to appear in the tally or a blocked pool
      // is indistinguishable from an empty one.
      buildModule({ aggregateResult: [candidate()], blocklist: entry('hash', 'a'.repeat(64)) });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      const tally = logStub.info.getCalls()
        .map((c) => c.args[0])
        .find((line) => typeof line === 'string' && line.includes('No app currently to be processed'));
      expect(tally).to.contain('"afterBlocklist":0');
    });

    it('still selects an app the blocklist does not name', async () => {
      buildModule({ aggregateResult: [candidate()], blocklist: entry('hash', 'b'.repeat(64)) });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(selectionLogged('selected to try to spawn')).to.be.true;
    });

    // NULL IS NOT AN EMPTY LIST. A blocklist that read and blocks nothing lets every
    // candidate through; one that could not be read leaves this node unable to say whether
    // any image is banned, and holding the policy does not settle that - a document of the
    // wrong shape inside a validly signed bundle refuses rather than falling back.
    it('acquires nothing at all when the blocklist cannot be read', async () => {
      buildModule({ aggregateResult: [candidate()], blocklist: null });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(selectionLogged('selected to try to spawn'), 'an app was selected on a list this node could not read').to.be.false;
    });

    // The canary: the same fixture with a list that READ and blocks nothing does select,
    // so the refusal above is the unreadable list and not the fixture failing to get there.
    it('selects as usual when the blocklist reads and blocks nothing', async () => {
      buildModule({ aggregateResult: [candidate()], blocklist: [] });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(selectionLogged('selected to try to spawn')).to.be.true;
    });

    // THE COST OF CARRYING ON WOULD BE PAID BY THE APP. A pass that selected on an
    // unreadable list reaches the compliance check, which refuses for a reason about this
    // node - and the refusal is recorded against the app for a week.
    it('does not record an app against a list this node could not read', async () => {
      buildModule({
        aggregateResult: [candidate()],
        blocklist: null,
        complianceStub: sinon.stub().rejects(new Error('checkApplicationImagesCompliance called before network policy was obtained')),
      });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(
        globalStateStub.spawnErrorsLongerAppCache.size,
        'a node fault was written against an app, and stands for the cache ttl',
      ).to.equal(0);
    });

    it('does not filter on an image entry here, where no repotag is projected', async () => {
      // The aggregation carries no repotags, and an enterprise app has none in the
      // clear, so an image ban cannot be judged at selection. Filtering on one
      // would drop candidates on an unanswered question.
      buildModule({ aggregateResult: [candidate()], blocklist: entry('image', 'blocked/repo') });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(selectionLogged('selected to try to spawn')).to.be.true;
    });
  });

  describe('an app this node is removing', () => {
    const removing = 'leavingapp';

    function candidate(overrides = {}) {
      return {
        name: removing,
        hash: 'c'.repeat(64),
        actual: 1,
        required: 3,
        nodes: [],
        geolocation: [],
        version: 8,
        enterprise: false,
        owner: '1LeavingOwner',
        ...overrides,
      };
    }

    function selected() {
      return logStub.info.getCalls()
        .map((c) => c.args[0])
        .filter((line) => typeof line === 'string' && line.includes('selected to try to spawn. Reported'));
    }

    afterEach(() => {
      globalStateStub.departingApps.leave(removing);
    });

    it('is not selected while its removal runs, and is not marked as tried', async () => {
      buildModule({ aggregateResult: [candidate()] });
      globalStateStub.departingApps.enter(removing);

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(selected(), 'an app was selected mid-removal').to.deep.equal([]);
      expect(globalStateStub.trySpawningGlobalAppCache.has(candidate().hash), 'the app was marked as tried').to.equal(false);
      const tally = logStub.info.getCalls()
        .map((c) => c.args[0])
        .find((line) => typeof line === 'string' && line.includes('No app currently to be processed'));
      expect(tally).to.contain('"afterDeparting":0');
    });

    it('leaves the pass to another candidate', async () => {
      buildModule({ aggregateResult: [candidate(), candidate({ name: 'stayingapp', hash: 'd'.repeat(64) })] });
      globalStateStub.departingApps.enter(removing);

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(selected()).to.have.length(1);
      expect(selected()[0]).to.include('stayingapp');
    });

    it('is selected once its removal has finished', async () => {
      buildModule({ aggregateResult: [candidate()] });
      globalStateStub.departingApps.enter(removing);
      globalStateStub.departingApps.leave(removing);

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(selected()).to.have.length(1);
      expect(selected()[0]).to.include(removing);
    });

    it('stays queued while its removal runs, and the pass takes the next entry due', async () => {
      const due = Date.now() - 1000;
      buildModule({
        aggregateResult: [candidate(), candidate({ name: 'stayingapp', hash: 'd'.repeat(64) })],
        checkLater: [
          { timeToCheck: due, appName: removing, hash: 'c'.repeat(64), required: 3 },
          { timeToCheck: due, appName: 'stayingapp', hash: 'd'.repeat(64), required: 3 },
        ],
      });
      globalStateStub.departingApps.enter(removing);

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(globalStateStub.appsToBeCheckedLater.map((app) => app.appName)).to.deep.equal([removing]);
    });
  });

  describe('expiration filter pipeline', () => {
    beforeEach(() => buildModule({ daemonHeight: 2555563 }));

    function getPipelineFromCall() {
      expect(aggregateStub.calledOnce).to.be.true;
      return aggregateStub.firstCall.args[2];
    }

    function evaluateExpiration(height, expire, currentHeight) {
      const ponFork = 2020000;
      const blocksLasting = 22000;
      const minBlocksAllowance = 100;

      const expireIn = expire ?? (height >= ponFork ? blocksLasting * 4 : blocksLasting);
      let actualExpirationHeight;
      if (height < ponFork) {
        const originalExpiration = height + expireIn;
        if (originalExpiration <= ponFork) {
          actualExpirationHeight = originalExpiration;
        } else {
          const blocksAfterFork = originalExpiration - ponFork;
          actualExpirationHeight = ponFork + (blocksAfterFork * 4);
        }
      } else {
        actualExpirationHeight = height + expireIn;
      }
      return {
        actualExpirationHeight,
        wouldInstall: actualExpirationHeight > currentHeight + minBlocksAllowance,
      };
    }

    it('should include expiration filter stages before $lookup', async () => {
      await appSpawner.trySpawningGlobalApplication();
      const pipeline = getPipelineFromCall();

      // First stage: $addFields for _expireIn
      expect(pipeline[0]).to.have.property('$addFields');
      expect(pipeline[0].$addFields).to.have.property('_expireIn');

      // Second stage: $addFields for _actualExpirationHeight
      expect(pipeline[1]).to.have.property('$addFields');
      expect(pipeline[1].$addFields).to.have.property('_actualExpirationHeight');

      // Third stage: $match on _actualExpirationHeight
      expect(pipeline[2]).to.have.property('$match');
      expect(pipeline[2].$match).to.have.property('_actualExpirationHeight');

      // Fourth stage should be the $lookup (previously first)
      expect(pipeline[3]).to.have.property('$lookup');
    });

    it('should use daemon height + newMinBlocksAllowance as threshold', async () => {
      await appSpawner.trySpawningGlobalApplication();
      const pipeline = getPipelineFromCall();

      expect(pipeline[2].$match._actualExpirationHeight.$gt).to.equal(2555563 + 100);
    });

    it('should use correct post-PON default expire (blocksLasting * 4)', async () => {
      await appSpawner.trySpawningGlobalApplication();
      const pipeline = getPipelineFromCall();

      // The $ifNull fallback for post-PON should be 88000
      const expireField = pipeline[0].$addFields._expireIn;
      const condThen = expireField.$ifNull[1].$cond.then;
      expect(condThen).to.equal(22000 * 4);
    });

    it('should use correct pre-PON default expire (blocksLasting)', async () => {
      await appSpawner.trySpawningGlobalApplication();
      const pipeline = getPipelineFromCall();

      const expireField = pipeline[0].$addFields._expireIn;
      const condElse = expireField.$ifNull[1].$cond.else;
      expect(condElse).to.equal(22000);
    });

    it('should not include _expireIn or _actualExpirationHeight in $project output', async () => {
      await appSpawner.trySpawningGlobalApplication();
      const pipeline = getPipelineFromCall();

      const projectStage = pipeline.find((stage) => stage.$project);
      expect(projectStage.$project).to.not.have.property('_expireIn');
      expect(projectStage.$project).to.not.have.property('_actualExpirationHeight');
    });

    // Expiration math verification using the same logic as the pipeline
    describe('expiration math', () => {
      const currentHeight = 2555563;

      it('should reject post-PON app with expire=100 (cancellation)', () => {
        const result = evaluateExpiration(2555500, 100, currentHeight);
        expect(result.wouldInstall).to.be.false;
      });

      it('should reject post-PON app with expire=85', () => {
        const result = evaluateExpiration(2555500, 85, currentHeight);
        expect(result.wouldInstall).to.be.false;
      });

      it('should accept post-PON app with 101+ blocks remaining', () => {
        const result = evaluateExpiration(2555500, 164, currentHeight);
        expect(result.wouldInstall).to.be.true;
      });

      it('should accept post-PON app with default expire (88000)', () => {
        const result = evaluateExpiration(2550000, 88000, currentHeight);
        expect(result.wouldInstall).to.be.true;
      });

      it('should accept post-PON app with no expire field (defaults to 88000)', () => {
        const result = evaluateExpiration(2550000, undefined, currentHeight);
        expect(result.actualExpirationHeight).to.equal(2550000 + 88000);
        expect(result.wouldInstall).to.be.true;
      });

      it('should reject pre-PON app that expires before fork', () => {
        const result = evaluateExpiration(2019000, 85, currentHeight);
        expect(result.actualExpirationHeight).to.equal(2019085);
        expect(result.wouldInstall).to.be.false;
      });

      it('should apply 4x multiplier to blocks after PON fork', () => {
        // height=2000000, expire=22000 -> original=2022000
        // blocksAfterFork = 2022000 - 2020000 = 2000
        // adjusted = 2000 * 4 = 8000
        // actual = 2020000 + 8000 = 2028000
        const result = evaluateExpiration(2000000, 22000, currentHeight);
        expect(result.actualExpirationHeight).to.equal(2028000);
        expect(result.wouldInstall).to.be.false;
      });

      it('should handle pre-PON app close to threshold (under)', () => {
        // Computed to have 49 blocks remaining after adjustment
        const result = evaluateExpiration(2000000, 153903, currentHeight);
        expect(result.actualExpirationHeight).to.equal(2555612);
        expect(result.wouldInstall).to.be.false;
      });

      it('should handle pre-PON app close to threshold (over)', () => {
        // Computed to have 249 blocks remaining after adjustment
        const result = evaluateExpiration(2000000, 153953, currentHeight);
        expect(result.actualExpirationHeight).to.equal(2555812);
        expect(result.wouldInstall).to.be.true;
      });

      it('should accept pre-PON app with long lease (264000)', () => {
        const result = evaluateExpiration(2000000, 264000, currentHeight);
        expect(result.actualExpirationHeight).to.equal(2996000);
        expect(result.wouldInstall).to.be.true;
      });

      it('should reject pre-PON app with no expire field (defaults to 22000)', () => {
        const result = evaluateExpiration(2000000, undefined, currentHeight);
        expect(result.actualExpirationHeight).to.equal(2028000);
        expect(result.wouldInstall).to.be.false;
      });

      it('should reject post-PON app with exactly 100 blocks remaining', () => {
        // height + expire - currentHeight = 100 exactly
        const result = evaluateExpiration(2555414, 249, currentHeight);
        expect(result.actualExpirationHeight - currentHeight).to.equal(100);
        expect(result.wouldInstall).to.be.false;
      });
    });
  });

  describe('install error caching', () => {
    const spawnableApp = {
      name: 'testApp',
      actual: 0,
      required: 3,
      nodes: [],
      geolocation: [],
      hash: 'abc123',
      version: 7,
      enterprise: false,
      owner: 'testOwner',
    };

    const fullSpec = {
      name: 'testApp',
      hash: 'abc123',
      version: 7,
      instances: 3,
      compose: [{ repotag: 'testimage:latest', containerData: '' }],
    };

    // A port a neighbour holds is an ANSWER, not a fault: the spawner stands the
    // app down for the short delay rather than faulting it. That the answer is
    // returned rather than thrown is held at siblingHoldingPort's own boundary,
    // where it is a verdict this suite cannot see - see portManager.test.js.
    it('stands down when a Flux node at this address holds the port', async () => {
      buildModule({
        aggregateResult: [spawnableApp],
        appSpec: fullSpec,
        errorCount: 0,
        siblingHoldingPort: { address: '86.9.47.94:16137', port: 31000 },
      });

      const delay = await appSpawner.trySpawningGlobalApplication();

      expect(delay).to.equal(60000);
    });

    // The control: the same app, same everything, with no sibling holding the
    // port. Without this the one above would pass on an app that never reached
    // the check at all.
    it('does not stand down when no sibling holds the port', async () => {
      buildModule({ aggregateResult: [spawnableApp], appSpec: fullSpec, errorCount: 0 });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(logStub.error.args.some((a) => a[0]?.includes?.('is held by the Flux node at'))).to.be.false;
    });

    // The ask is a signed request to every node at this address, so it waits
    // for the local checks: an app whose instances are already covered is
    // turned away without a sibling hearing about it.
    it('asks no sibling about an app whose instances are already covered', async () => {
      const siblingCheck = sinon.stub();
      buildModule({
        aggregateResult: [spawnableApp],
        appSpec: fullSpec,
        errorCount: 0,
        siblingCheck,
        recheckAppLocations: [{ ip: '1.1.1.1:16127' }, { ip: '2.2.2.2:16127' }, { ip: '3.3.3.3:16127' }],
      });

      const delay = await appSpawner.trySpawningGlobalApplication();

      expect(delay).to.equal(60000);
      sinon.assert.notCalled(siblingCheck);
    });

    // And it comes before the claim, so a sibling's refusal leaves nothing on
    // the network to withdraw.
    it('makes no installing claim when a sibling holds the port', async () => {
      const claimStub = sinon.stub().resolves();
      buildModule({
        aggregateResult: [spawnableApp],
        appSpec: fullSpec,
        errorCount: 0,
        claimStub,
        siblingHoldingPort: { address: '86.9.47.94:16137', port: 31000 },
      });

      await appSpawner.trySpawningGlobalApplication();

      sinon.assert.notCalled(claimStub);
    });

    // The control for both: with nothing to turn it away, the attempt asks the
    // siblings and then claims, so the two stubs above are the ones the spawner
    // calls.
    it('asks the siblings, then claims, when nothing turns the app away', async () => {
      const siblingCheck = sinon.stub();
      const claimStub = sinon.stub().resolves();
      buildModule({
        aggregateResult: [spawnableApp], appSpec: fullSpec, errorCount: 0, siblingCheck, claimStub,
      });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      sinon.assert.callOrder(siblingCheck, claimStub);
    });

    // A peer that links while the claim is being sent, or after, asks this node for
    // the claims it holds, and is given this one with the rest.
    it('records its signed claim where it serves claims from, before it sends it', async () => {
      const signedClaimStub = sinon.stub().resolves();
      const sendStub = sinon.stub().resolves();
      buildModule({
        aggregateResult: [spawnableApp], appSpec: fullSpec, errorCount: 0, signedClaimStub, sendStub,
      });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      sinon.assert.calledOnce(signedClaimStub);
      const [stored] = signedClaimStub.firstCall.args;
      expect(stored.data).to.include({ type: 'fluxappinstalling', version: 1 });
      sinon.assert.calledWithExactly(sendStub, 'signed:fluxappinstalling');
      sinon.assert.callOrder(signedClaimStub, sendStub);
    });

    // A node whose calls to other nodes are redirected cannot ask a synced app's
    // partners anything, so it is not given one. Anything else it still takes.
    describe('a node whose calls to other nodes are redirected', () => {
      const syncedSpec = { ...fullSpec, compose: [{ repotag: 'testimage:latest', containerData: 'g:/appdata' }] };
      const declined = () => logStub.warn.args.some((a) => a[0]?.includes?.('calls to other nodes are redirected'));
      // The image compliance check is the next step after this decision, so it
      // running is the proof a pass got past it.
      let compliance;

      beforeEach(() => {
        compliance = sinon.stub().resolves();
      });

      it('does not take a synced app, and installs nothing', async () => {
        const installStub = sinon.stub().resolves(InstallOutcome.INSTALLED);
        buildModule({
          aggregateResult: [spawnableApp], appSpec: syncedSpec, errorCount: 0, outboundRedirected: true, installStub, complianceStub: compliance,
        });

        const delay = await appSpawner.trySpawningGlobalApplication();

        expect(delay).to.equal(60000);
        expect(declined()).to.equal(true);
        sinon.assert.notCalled(compliance);
        sinon.assert.notCalled(installStub);
      });

      it('still takes an app that keeps no synced volume', async () => {
        buildModule({
          aggregateResult: [spawnableApp], appSpec: fullSpec, errorCount: 0, outboundRedirected: true, complianceStub: compliance,
        });

        await appSpawner.trySpawningGlobalApplication().catch(() => {});

        expect(declined()).to.equal(false);
        sinon.assert.calledOnce(compliance);
      });

      it('takes a synced app while its calls are not redirected', async () => {
        buildModule({
          aggregateResult: [spawnableApp], appSpec: syncedSpec, errorCount: 0, outboundRedirected: false, complianceStub: compliance,
        });

        await appSpawner.trySpawningGlobalApplication().catch(() => {});

        expect(declined()).to.equal(false);
        sinon.assert.calledOnce(compliance);
      });
    });

    // The port check answers with a verdict rather than a bare boolean, so the
    // caller reads `ok`. Compared whole against false an object never matches,
    // and every refusal would install anyway - which is what this holds.
    it('stands down when the port check refuses, and installs nothing', async () => {
      const installStub = sinon.stub().resolves(InstallOutcome.INSTALLED);
      buildModule({
        aggregateResult: [spawnableApp],
        appSpec: fullSpec,
        errorCount: 0,
        portsAvailable: false,
        installStub,
      });

      const delay = await appSpawner.trySpawningGlobalApplication();

      expect(delay).to.equal(60000);
      sinon.assert.notCalled(installStub);
    });

    it('stands down without blaming the network when another installation on this node holds a port', async () => {
      const installStub = sinon.stub().resolves(InstallOutcome.INSTALLED);
      const portCheck = sinon.stub();
      buildModule({
        aggregateResult: [spawnableApp], appSpec: fullSpec, errorCount: 0, installStub, portCheck,
      });
      portCheck.resolves({ ok: false, reason: 'portClaimed', port: 31001 });

      const delay = await appSpawner.trySpawningGlobalApplication();

      expect(delay).to.equal(60000);
      sinon.assert.notCalled(installStub);
      sinon.assert.calledWithMatch(logStub.info, /port 31001 of .* is held by another installation on this node/);
      sinon.assert.neverCalledWithMatch(logStub.error, /not available publicly/);
    });

    it('should test the ports for the application it is spawning, by name', async () => {
      const portCheck = sinon.stub();
      buildModule({
        aggregateResult: [spawnableApp], appSpec: fullSpec, errorCount: 0, portsAvailable: false, portCheck,
      });

      await appSpawner.trySpawningGlobalApplication();

      sinon.assert.calledOnceWithExactly(portCheck, sinon.match.array, fullSpec.name, { holder: sinon.match.object });
    });

    it('releases the ports its port test kept, for that test\'s attempt, when the install goes no further', async () => {
      const portCheck = sinon.stub();
      const releaseTestedPorts = sinon.stub().resolves();
      buildModule({
        aggregateResult: [spawnableApp],
        appSpec: fullSpec,
        errorCount: 0,
        portCheck,
        releaseTestedPorts,
        installStub: sinon.stub().resolves(InstallOutcome.DECLINED),
      });

      await appSpawner.trySpawningGlobalApplication();

      sinon.assert.calledOnce(portCheck);
      sinon.assert.calledOnceWithExactly(releaseTestedPorts, portCheck.firstCall.args[0], fullSpec.name, portCheck.firstCall.args[2].holder);
    });

    it('releases the ports its port test kept, for that test\'s attempt, after an install too', async () => {
      const portCheck = sinon.stub();
      const releaseTestedPorts = sinon.stub().resolves();
      const installStub = sinon.stub().resolves(InstallOutcome.INSTALLED);
      buildModule({
        aggregateResult: [spawnableApp], appSpec: fullSpec, errorCount: 0, portCheck, releaseTestedPorts, installStub,
      });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      sinon.assert.calledOnce(installStub);
      sinon.assert.calledOnceWithExactly(releaseTestedPorts, portCheck.firstCall.args[0], fullSpec.name, portCheck.firstCall.args[2].holder);
      sinon.assert.callOrder(installStub, releaseTestedPorts);
    });

    it('releases nothing when the attempt stops before its port test', async () => {
      const portCheck = sinon.stub();
      const releaseTestedPorts = sinon.stub().resolves();
      buildModule({
        aggregateResult: [spawnableApp], appSpec: fullSpec, errorCount: 0, portCheck, releaseTestedPorts, siblingHoldingPort: { port: 31000, address: '192.168.1.2:16137' },
      });

      await appSpawner.trySpawningGlobalApplication();

      sinon.assert.notCalled(portCheck);
      sinon.assert.notCalled(releaseTestedPorts);
    });

    it('should add to short-term cache when network error count >= 5', async () => {
      buildModule({ aggregateResult: [spawnableApp], appSpec: fullSpec, errorCount: 5 });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(globalStateStub.trySpawningGlobalAppCache.has('abc123')).to.be.true;
      expect(globalStateStub.spawnErrorsLongerAppCache.has('abc123')).to.be.false;
    });

    it('tries the app again on the next pass when the installed apps cannot be read', async () => {
      const installStub = sinon.stub().resolves(InstallOutcome.INSTALLED);
      buildModule({
        aggregateResult: [spawnableApp],
        appSpec: fullSpec,
        errorCount: 0,
        installStub,
        localAppsRead: sinon.stub().rejects(new MongoNetworkTimeoutError('timed out')),
      });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      sinon.assert.notCalled(installStub);
      expect(globalStateStub.trySpawningGlobalAppCache.has('abc123')).to.be.false;
    });

    it('holds the app back after an error that is not the database', async () => {
      const installStub = sinon.stub().resolves(InstallOutcome.INSTALLED);
      buildModule({
        aggregateResult: [spawnableApp],
        appSpec: fullSpec,
        errorCount: 0,
        installStub,
        localAppsRead: sinon.stub().rejects(new Error('bad record')),
      });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      sinon.assert.notCalled(installStub);
      expect(globalStateStub.trySpawningGlobalAppCache.has('abc123')).to.be.true;
    });

    it('should not block when network error count < 5', async () => {
      buildModule({ aggregateResult: [spawnableApp], appSpec: fullSpec, errorCount: 4 });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.error.args.some((a) => a[0]?.message?.includes('network-wide install failures'))).to.be.false;
    });

    it('should add to long-term cache on local install failure', async () => {
      buildModule({
        aggregateResult: [spawnableApp],
        appSpec: fullSpec,
        errorCount: 0,
        installStub: sinon.stub().resolves(InstallOutcome.FAILED),
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(globalStateStub.spawnErrorsLongerAppCache.has('abc123')).to.be.true;
    });

    it('caches an app the blocklist refuses, without qualifying the refusal', async () => {
      // A COMPLIANCE FAILURE HERE IS ABOUT THE APP, and durable, so the app is not
      // reconsidered until the cache expires. It can only be about the app: the pass ends
      // earlier unless the blocklist read, so a compliance check that runs has read it and
      // one that fails found this app in it.
      buildModule({
        aggregateResult: [spawnableApp],
        appSpec: fullSpec,
        errorCount: 0,
        complianceStub: sinon.stub().rejects(new Error('Image blocked/repo is blocked')),
      });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(globalStateStub.spawnErrorsLongerAppCache.has('abc123')).to.be.true;
    });

    // A placement, not a rebuild: this node holds nothing here to keep. An
    // announcement landing during the install has already told the network it
    // holds the app, and the removal message is the only thing that takes that
    // back before the location row expires and the app runs an instance short.
    it('asks the installer to tell the network when a placement fails', async () => {
      const installStub = sinon.stub().resolves(InstallOutcome.FAILED);
      buildModule({
        aggregateResult: [spawnableApp],
        appSpec: fullSpec,
        errorCount: 0,
        installStub,
      });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(installStub.calledOnce, 'the install must have been attempted, or the argument below proves nothing').to.be.true;
      expect(installStub.firstCall.args[3], 'tore the placement down without telling the network').to.equal(true);
    });

    it('sends its install without waiting on another operation holding the app', async () => {
      const installStub = sinon.stub().resolves(InstallOutcome.BUSY);
      buildModule({
        aggregateResult: [spawnableApp], appSpec: fullSpec, errorCount: 0, installStub,
      });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(installStub.calledOnce, 'the install must have been attempted, or the argument below proves nothing').to.be.true;
      expect(installStub.firstCall.args[4]?.wait).to.equal(false);
    });

    it('should not overwrite short-term cache with long-term cache when network errors throw into catch', async () => {
      buildModule({ aggregateResult: [spawnableApp], appSpec: fullSpec, errorCount: 5 });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(globalStateStub.trySpawningGlobalAppCache.has('abc123')).to.be.true;
      expect(globalStateStub.spawnErrorsLongerAppCache.has('abc123')).to.be.false;
    });

    it('should filter apps in long-term cache from selection', async () => {
      buildModule({ aggregateResult: [spawnableApp], appSpec: fullSpec, errorCount: 0 });
      globalStateStub.spawnErrorsLongerAppCache.set('abc123', '');
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('No app currently to be processed'))).to.be.true;
    });

    it('selects an app it last found covered, now it is short of its count', async () => {
      buildModule({ aggregateResult: [spawnableApp], appSpec: fullSpec, errorCount: 0 });
      globalStateStub.trySpawningGlobalAppCache.set('abc123', 'covered');
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('No app currently to be processed'))).to.be.false;
      expect(logStub.info.args.some((a) => a[0]?.includes?.('selected to try to spawn'))).to.be.true;
    });

    it('should filter apps in short-term cache from selection', async () => {
      buildModule({ aggregateResult: [spawnableApp], appSpec: fullSpec, errorCount: 0 });
      globalStateStub.trySpawningGlobalAppCache.set('abc123', '');
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('No app currently to be processed'))).to.be.true;
    });
  });

  describe('syncthing placement caution uses the canonical g:/r:/s: classification', () => {
    // The spawner avoids co-locating instances of syncthing-synced apps in the same
    // IP range. Whether an app IS synced must come from the canonical classifier
    // (sync flags are only valid on the primary mount), not a loose substring scan:
    // a g:/s: in an invalid position or inside a word ('logs:') is NOT a synced app,
    // so the placement caution must not apply to it.
    //
    // The local node's IP is 192.168.1.1 (benchmark stub), so a location in
    // 192.168.x.x is "same IP range" without being "same IP".
    const sameRangeLocation = [{ ip: '192.168.50.50:16127' }];

    const spawnableApp = {
      name: 'testApp',
      actual: 0,
      required: 3,
      nodes: [],
      geolocation: [],
      hash: 'abc123',
      version: 7,
      enterprise: false,
      owner: 'testOwner',
    };

    function composedSpec(containerData) {
      return {
        name: 'testApp',
        hash: 'abc123',
        version: 7,
        instances: 3,
        compose: [{ name: 'comp0', repotag: 'testimage:latest', containerData }],
      };
    }

    async function runSpawnAttempt(spec) {
      const installStub = sinon.stub().resolves(InstallOutcome.INSTALLED);
      buildModule({
        aggregateResult: [spawnableApp],
        appSpec: spec,
        appLocations: sameRangeLocation,
        installStub,
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      const deferredForSyncthing = logStub.info.args.some(
        (a) => typeof a[0] === 'string' && a[0].includes('of its 1-instance share'),
      );
      return { installStub, deferredForSyncthing };
    }

    it('defers a g: app when an instance runs in the same IP range', async () => {
      const { installStub, deferredForSyncthing } = await runSpawnAttempt(composedSpec('g:/data'));
      expect(deferredForSyncthing).to.be.true;
      expect(installStub.called).to.be.false;
    });

    it('defers a v1-3 r: app when an instance runs in the same IP range', async () => {
      const spec = {
        name: 'testApp',
        hash: 'abc123',
        version: 2,
        repotag: 'testimage:latest',
        containerData: 'r:/data',
      };
      const { installStub, deferredForSyncthing } = await runSpawnAttempt(spec);
      expect(deferredForSyncthing).to.be.true;
      expect(installStub.called).to.be.false;
    });

    it('does NOT apply the caution to a sync flag on a non-primary mount (not a synced app)', async () => {
      const { installStub, deferredForSyncthing } = await runSpawnAttempt(composedSpec('/data|g:/var/roundcube/db'));
      expect(deferredForSyncthing).to.be.false;
      expect(installStub.called).to.be.true;
    });

    it("does NOT apply the caution to a non-flag word containing flag letters ('logs:')", async () => {
      const { installStub, deferredForSyncthing } = await runSpawnAttempt(composedSpec('logs:/var/log'));
      expect(deferredForSyncthing).to.be.false;
      expect(installStub.called).to.be.true;
    });
  });

  describe('placement diversity share', () => {
    // The local node's IP is 192.168.1.1 (benchmark stub); locations in
    // 192.168.x.x share its /16 fault domain without being the same IP.
    const sameDomainLocation = [{ ip: '192.168.50.50:16127' }];

    const spawnableApp = {
      name: 'testApp',
      actual: 1,
      required: 3,
      nodes: [],
      geolocation: [],
      hash: 'abc123',
      version: 7,
      enterprise: false,
      owner: 'testOwner',
    };

    const syncedSpec = {
      name: 'testApp',
      hash: 'abc123',
      version: 7,
      instances: 3,
      compose: [{ name: 'comp0', repotag: 'testimage:latest', containerData: 'g:/data' }],
    };

    async function runAttempt(opts = {}) {
      const installStub = sinon.stub().resolves(InstallOutcome.INSTALLED);
      const withdrawalStub = sinon.stub().resolves(true);
      const removeStub = sinon.stub().resolves();
      buildModule({
        aggregateResult: [spawnableApp],
        appSpec: syncedSpec,
        installStub,
        withdrawalStub,
        removeAppLocallyStub: removeStub,
        ...opts,
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      const logged = (needle) => logStub.info.args.some(
        (a) => typeof a[0] === 'string' && a[0].includes(needle),
      );
      return {
        installStub, logged, withdrawalStub, removeStub,
      };
    }

    // Readiness lost or a move: what the attempt decided no longer holds.
    it('withdraws the claim of an attempt the spawner was stopped in, installs nothing, and holds nothing against the app', async () => {
      const { installStub, withdrawalStub } = await runAttempt({ sleepStub: sinon.stub().rejects(new SpawnerStopped()) });

      expect(installStub.called).to.be.false;
      expect(withdrawalStub.getCalls().filter((c) => c.args[0].withdrawn === true)).to.have.lengthOf(1);
      expect([...globalStateStub.trySpawningGlobalAppCache.keys()], 'the stopped attempt was held against the app').to.deep.equal([]);
      expect([...globalStateStub.spawnErrorsLongerAppCache.keys()]).to.deep.equal([]);
    });

    // The install of the app from another route stops the attempt by its app.
    it('names its app to the attempt before it claims the app, and ends the attempt', async () => {
      const claimStub = sinon.stub().resolves();
      await runAttempt({ claimStub });

      sinon.assert.calledWithExactly(attemptStub.forApp, spawnableApp.name);
      sinon.assert.called(claimStub);
      expect(attemptStub.forApp.calledBefore(claimStub.firstCall), 'the app was named after its claim').to.equal(true);
      sinon.assert.calledOnce(attemptStub.end);
    });

    it('keeps the mark of an app it installed when it is stopped after the install', async () => {
      const sleepStub = sinon.stub();
      sleepStub.onFirstCall().resolves();
      sleepStub.rejects(new SpawnerStopped());
      const { installStub } = await runAttempt({ sleepStub });

      sinon.assert.calledOnce(installStub);
      expect([...globalStateStub.trySpawningGlobalAppCache.keys()], 'the installed app lost its mark').to.have.lengthOf(1);
    });

    it('installs nothing when the spawner is stopped before its install takes the lock', async () => {
      const { installStub, withdrawalStub } = await runAttempt({ holdForInstall: sinon.stub().throws(new SpawnerStopped()) });

      expect(installStub.called).to.be.false;
      expect(withdrawalStub.getCalls().filter((c) => c.args[0].withdrawn === true)).to.have.lengthOf(1);
      expect([...globalStateStub.trySpawningGlobalAppCache.keys()]).to.deep.equal([]);
      expect([...globalStateStub.spawnErrorsLongerAppCache.keys()]).to.deep.equal([]);
    });

    // A stop waits only until the node records the app: whatever the stopper does
    // next finds it among the node's apps, and a long install holds nothing up.
    it('starts its install under the spawner\'s lock, and lets it go once the node records the app', async () => {
      const letGo = sinon.stub();
      const holdForInstall = sinon.stub().returns(letGo);
      const { installStub } = await runAttempt({ holdForInstall });

      sinon.assert.calledOnce(holdForInstall);
      expect(holdForInstall.calledBefore(installStub)).to.equal(true);
      sinon.assert.calledOnce(installStub);
      expect(installStub.firstCall.args[4]?.onRecorded, 'the install was not given the lock to let go').to.equal(letGo);
    });

    it('lets the spawner\'s lock go when its install ends without recording the app', async () => {
      const letGo = sinon.stub();
      const { installStub } = await runAttempt({ holdForInstall: sinon.stub().returns(letGo) });

      sinon.assert.called(letGo);
      expect(letGo.lastCall.calledAfter(installStub.firstCall)).to.equal(true);
    });

    // An application whose specification this node cannot read contributes
    // nothing to the resource totals the capacity check subtracts from this
    // node's capacity, so the space it believes is free includes space already
    // spoken for. Taking on more work in that state over-commits the node.
    it('does not take on new work while it cannot account for what it holds', async () => {
      const { installStub } = await runAttempt({ unaccounted: ['someunreadableapp'] });

      expect(installStub.called, 'installed while unable to size its own apps').to.be.false;
      expect(logStub.error.args.some((a) => String(a[0]).includes('someunreadableapp')), 'the refusal did not name the app').to.be.true;
    });

    // And the refusal belongs on this path alone. A redeploy of an app already
    // counted adds nothing to the node's commitments, so refusing there would
    // freeze every other application over one this node cannot read.
    it('installs normally when every app it holds can be sized', async () => {
      const { installStub } = await runAttempt({ unaccounted: [] });

      expect(installStub.called).to.be.true;
    });

    it('REGRESSION GUARD (the Bahrain incident): installs when the single eligible domain holds the whole share', async () => {
      // one domain, instances 3 -> the domain's share is all 3; one already
      // running here must NOT block the second. Pre-change code refused forever.
      const { installStub } = await runAttempt({
        appLocations: sameDomainLocation,
        placementShare: { domainCount: 1, maxPerDomain: 3 },
      });
      expect(installStub.called).to.be.true;
      expect(placementFeasibilityStub.placementComputation.calledWith(syncedSpec, 3)).to.be.true;
    });

    it('defers rather than parking the app when the location table is not ready yet', async () => {
      // The refusal is addressed to an HTTP caller. Letting it reach the spawner's
      // outer catch reads as a pre-install error, which parks the app for six hours
      // over a table that is usually seconds from ready.
      const installStub = sinon.stub().resolves(InstallOutcome.INSTALLED);
      buildModule({ aggregateResult: [spawnableApp], appSpec: syncedSpec, installStub });
      const notReady = new Error('The IP location table is not available yet - geolocation feasibility cannot be answered');
      notReady.statusCode = 503;
      placementFeasibilityStub.placementComputation.rejects(notReady);

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(installStub.called).to.be.false;
      // the deferral, not the pre-install-error path - the cache key is set on every
      // attempt regardless, so what separates them is which one handled it
      expect(logStub.info.args.some((a) => String(a[0]).includes('deferred'))).to.be.true;
      expect(logStub.error.args.some((a) => String(a[0]?.message ?? a[0]).includes('IP location table'))).to.be.false;
    });

    it('stands aside when many domains are eligible and this one holds its share', async () => {
      const { installStub, logged } = await runAttempt({
        appLocations: sameDomainLocation,
        placementShare: { domainCount: 10, maxPerDomain: 1 },
      });
      expect(installStub.called).to.be.false;
      expect(logged('already holds 1 of its 1-instance share')).to.be.true;
    });

    // The share counts every node the geolocation admits, whether or not it has room,
    // so the better-placed domain it steps aside for can be full. Refusing outright left
    // such an app one short for good; stepping aside for a while and then placing does not.
    it('steps aside for a while instead of refusing, and says when it will look again', async () => {
      const { installStub, logged } = await runAttempt({
        appLocations: sameDomainLocation,
        placementShare: { domainCount: 10, maxPerDomain: 1 },
      });
      expect(installStub.called).to.be.false;
      expect(logged('will check in around 32m if instances are still missing')).to.be.true;
      const deferred = globalStateStub.appsToBeCheckedLater.find((app) => app.appName === 'testApp');
      expect(deferred, 'the app was not queued for a later look').to.exist;
      expect(deferred.reason).to.equal('domain_share');
      expect(deferred.required).to.equal(3);
      expect(deferred.timeToCheck - Date.now()).to.be.within(1900000, 1920000);
      // The twelve-hour selection cache would otherwise keep the app from this node
      // long after the deferral is up.
      expect(globalStateStub.trySpawningGlobalAppCache.has('abc123')).to.be.false;
    });

    it('steps aside for the enterprise deferral when the spec is enterprise', async () => {
      await runAttempt({
        appSpec: { ...syncedSpec, version: 8, enterprise: 'sealed' },
        appLocations: sameDomainLocation,
        placementShare: { domainCount: 10, maxPerDomain: 1 },
      });
      const deferred = globalStateStub.appsToBeCheckedLater.find((app) => app.appName === 'testApp');
      expect(deferred.timeToCheck - Date.now()).to.be.within(1900000, 1920000);
    });

    it('places the app in its own domain when it is still short after the deferral', async () => {
      const { installStub, logged } = await runAttempt({
        checkLater: [{
          timeToCheck: Date.now() - 1, appName: 'testApp', hash: 'abc123', required: 3, reason: 'domain_share',
        }],
        appLocations: sameDomainLocation,
        placementShare: { domainCount: 10, maxPerDomain: 1 },
      });
      expect(installStub.called, 'still refused after the other domains had their turn').to.be.true;
      expect(logged('back from its domain-share deferral')).to.be.true;
      expect(placementFeasibilityStub.placementComputation.called).to.be.false;
    });

    it('does not place the app when it filled up during the deferral', async () => {
      const { installStub } = await runAttempt({
        checkLater: [{
          timeToCheck: Date.now() - 1, appName: 'testApp', hash: 'abc123', required: 3, reason: 'domain_share',
        }],
        appLocations: [{ ip: '10.1.0.1:16127' }, { ip: '10.2.0.1:16127' }, { ip: '10.3.0.1:16127' }],
        placementShare: { domainCount: 10, maxPerDomain: 1 },
      });
      expect(installStub.called).to.be.false;
    });

    it('still applies the share to an app back from a deferral of another kind', async () => {
      const { installStub, logged } = await runAttempt({
        checkLater: [{
          timeToCheck: Date.now() - 1, appName: 'testApp', hash: 'abc123', required: 3,
        }],
        appLocations: sameDomainLocation,
        placementShare: { domainCount: 10, maxPerDomain: 1 },
      });
      expect(installStub.called).to.be.false;
      expect(logged('already holds 1 of its 1-instance share')).to.be.true;
    });

    it('with two eligible domains and a share of two, installs at one held and refuses at two', async () => {
      const first = await runAttempt({
        appLocations: sameDomainLocation,
        placementShare: { domainCount: 2, maxPerDomain: 2 },
      });
      expect(first.installStub.called).to.be.true;

      const second = await runAttempt({
        appLocations: [{ ip: '192.168.50.50:16127' }, { ip: '192.168.60.60:16137' }],
        placementShare: { domainCount: 2, maxPerDomain: 2 },
      });
      expect(second.installStub.called).to.be.false;
      expect(second.logged('already holds 2 of its 2-instance share')).to.be.true;
    });

    // A region-counting app's copies outside its region stay until copies inside
    // it take their place, so they must not fill the share of a node inside it.
    describe('an app whose copies are counted in its region', () => {
      const outsideCopies = [{ ip: '192.168.50.50:16127' }, { ip: '192.168.60.60:16137' }];
      let specs = 0;
      async function regionAttempt(inRegion) {
        specs += 1;
        const hash = `region-share-${specs}`;
        return runAttempt({
          aggregateResult: [{
            ...spawnableApp, hash, geolocation: ['acEU_DE'], compose: syncedSpec.compose,
          }],
          appSpec: { ...syncedSpec, hash, geolocation: ['acEU_DE'] },
          appLocations: outsideCopies,
          placementShare: { domainCount: 1, maxPerDomain: 2 },
          inRegionTest: () => () => inRegion,
        });
      }

      it('installs in a domain whose copies are all outside the region', async () => {
        const { installStub, logged } = await regionAttempt(false);
        expect(logged('instance share'), 'the copies outside the region held the share').to.be.false;
        expect(installStub.called).to.be.true;
      });

      it('steps aside when the same copies are inside the region', async () => {
        const { installStub, logged } = await regionAttempt(true);
        expect(installStub.called).to.be.false;
        expect(logged('already holds 2 of its 2-instance share')).to.be.true;
      });
    });

    it('installs anyway when the table resolves no candidates - this node is one', async () => {
      // A zero-candidate answer contradicts the local node, which reached this
      // check having passed its own geolocation filter. Refusing would strand
      // the app on every node; install-time geo checks stay authoritative.
      const { installStub } = await runAttempt({
        placementShare: {
          placeable: false, domainCount: 0, candidateCount: 0, maxPerDomain: 3,
        },
      });
      expect(installStub.called).to.be.true;
    });

    it('bypasses the share entirely when the owner pinned this node', async () => {
      const { installStub } = await runAttempt({
        namesThisNode: true,
        appSpec: { ...syncedSpec, nodes: ['192.168.1.1:16127', '10.0.0.2:16127', '10.0.0.3:16127'] },
        appLocations: sameDomainLocation,
        placementShare: { domainCount: 10, maxPerDomain: 1 },
      });
      expect(installStub.called).to.be.true;
      expect(placementFeasibilityStub.placementComputation.called).to.be.false;
    });

    it('treats a nodes list longer than the instance count as a pool, not a pin', async () => {
      // `nodes` may carry up to 120 entries against 3 instances - membership in
      // a pool that large expresses no co-location intent, so the share applies
      const manyNodes = Array.from({ length: 30 }, (unused, i) => `10.0.0.${i + 1}:16127`);
      const { installStub, logged } = await runAttempt({
        namesThisNode: true,
        appSpec: { ...syncedSpec, nodes: manyNodes },
        appLocations: sameDomainLocation,
        placementShare: { domainCount: 10, maxPerDomain: 1 },
      });
      expect(installStub.called).to.be.false;
      expect(logged('already holds')).to.be.true;
    });

    it('yields the remaining share to an earlier claimant after the collision wait, and retracts its claim', async () => {
      // a silent back-out would leave this node's installing broadcast alive
      // for its full TTL - counting against totals, blocking its own retry,
      // and capturing the seed election as a ghost
      const { installStub, logged, withdrawalStub } = await runAttempt({
        placementShare: { domainCount: 3, maxPerDomain: 1 },
        finalInstallingLocations: [
          { ip: '192.168.2.2:16127', broadcastedAt: 1000 },
          { ip: '192.168.1.1:16127', broadcastedAt: 2000 },
        ],
      });
      expect(installStub.called).to.be.false;
      expect(logged('earlier claimants in fault domain')).to.be.true;
      // the claim's own message, withdrawing the claim
      const withdrawals = withdrawalStub.getCalls().filter((c) => c.args[0].withdrawn === true);
      expect(withdrawals).to.have.lengthOf(1);
      const withdrawal = withdrawals[0].args[0];
      expect(withdrawal.type).to.equal('fluxappinstalling');
      expect(withdrawal.version).to.equal(2);
      expect(withdrawal.ip).to.equal('192.168.1.1:16127');
      expect(withdrawal.name).to.be.a('string');
    });

    // A peer syncing from this node learns the claim is withdrawn, as it learns the
    // claim: the signed withdrawal is recorded where claims are served from, then sent.
    it('records its signed withdrawal where it serves claims from, before it sends it', async () => {
      const signedClaimStub = sinon.stub().resolves();
      const sendStub = sinon.stub().resolves();
      await runAttempt({ portsAvailable: false, portCheck: sinon.stub(), signedClaimStub, sendStub });

      const withdrawals = signedClaimStub.getCalls().filter((c) => c.args[0].data.withdrawn === true);
      expect(withdrawals, 'signed withdrawals recorded').to.have.lengthOf(1);
      const sent = sendStub.getCalls().filter((c) => c.args[0] === 'signed:fluxappinstalling');
      expect(sent, 'claim and withdrawal sent').to.have.lengthOf(2);
      expect(withdrawals[0].calledBefore(sent[1]), 'the withdrawal was sent before it was recorded').to.equal(true);
    });

    it('withdraws its claim when the port check refuses, the last check before the install', async () => {
      const portCheck = sinon.stub();
      const { installStub, withdrawalStub } = await runAttempt({ portsAvailable: false, portCheck });

      sinon.assert.calledOnce(portCheck);
      expect(installStub.called, 'installed on ports the check refused').to.be.false;
      expect(
        withdrawalStub.getCalls().filter((c) => c.args[0].withdrawn === true),
        'a claim held after its ports were refused',
      ).to.have.lengthOf(1);
    });

    it('tests no port for an attempt that yields its claim to an earlier claimant', async () => {
      const portCheck = sinon.stub();
      const { logged } = await runAttempt({
        portCheck,
        placementShare: { domainCount: 3, maxPerDomain: 1 },
        finalInstallingLocations: [
          { ip: '192.168.2.2:16127', broadcastedAt: 1000 },
          { ip: '192.168.1.1:16127', broadcastedAt: 2000 },
        ],
      });

      expect(logged('earlier claimants in fault domain'), 'never reached the stand-down').to.be.true;
      sinon.assert.notCalled(portCheck);
    });

    it('does not claim an app the network already has covered', async () => {
      // Running plus installing already meets the requirement, so there is
      // nothing for another claim to add. Claiming anyway costs a broadcast, a
      // collision wait and a retraction to reach the answer available up front.
      // three required, three already claimed or running
      const { installStub, logged, withdrawalStub } = await runAttempt({
        appLocations: [{ ip: '192.168.3.3:16127' }],
        installingLocations: [
          { ip: '192.168.2.2:16127', broadcastedAt: 1000 },
          { ip: '192.168.4.4:16127', broadcastedAt: 1001 },
        ],
      });

      expect(installStub.called, 'installed over a claim that already covers it').to.be.false;
      expect(logged('already spawned or being installed')).to.be.true;
      expect(
        withdrawalStub.getCalls().filter((c) => c.args[0].withdrawn === true),
        'claimed and then retracted instead of standing aside',
      ).to.have.lengthOf(0);
    });

    it('stays eligible after standing aside on a count that included a claim', async () => {
      // Standing aside was right; REMEMBERING it was not. The count that stood
      // this node aside included nodes that had only CLAIMED to be installing,
      // and a claim is withdrawn as soon as its node finds the share filled -
      // seconds later, routinely. Left in the cache, this node holds "the network
      // has it covered" for the cache's twelve hours and never looks again, so an
      // app that falls back below its instance count waits out the day on every
      // node that happened to glance inside that window.
      //
      // Observed on a gate: two nodes running an app, two more claimed and
      // withdrew, and it stayed at two of three because the nodes that should
      // have supplied the third had already written it off. The claimed-instance
      // path clears the cache for exactly this reason; this one counted the same
      // claims and did not.
      // Short when it looked, covered by the time it re-counted: the app is
      // selected and cached, and only then do the other claims land. That second
      // check is the one that must not leave the cache set.
      const { logged } = await runAttempt({
        appLocations: [{ ip: '192.168.3.3:16127' }],
        installingLocations: [],
        recheckInstallingLocations: [
          { ip: '192.168.2.2:16127', broadcastedAt: 1000 },
          { ip: '192.168.4.4:16127', broadcastedAt: 1001 },
        ],
      });

      expect(logged('already spawned or being installed'), 'never reached the decline').to.be.true;
      expect(
        globalStateStub.trySpawningGlobalAppCache.has('abc123'),
        'cached a decline that a withdrawn claim invalidates seconds later',
      ).to.be.false;
    });

    it('does remember an app the running copies alone already cover', async () => {
      // The other half, and the reason the clear above is conditional. A running
      // copy is durable: the app IS covered, and re-deciding that on every pass
      // is the waste the cache exists to prevent. Cleared unconditionally, an app
      // at full strength re-enters the candidate pool every pass and is declined
      // again forever - never cached, because this node never installs it.
      const { logged } = await runAttempt({
        appLocations: [{ ip: '192.168.3.3:16127' }],
        recheckAppLocations: [
          { ip: '192.168.3.3:16127' },
          { ip: '192.168.5.5:16127' },
          { ip: '192.168.6.6:16127' },
        ],
      });

      expect(logged('already spawned or being installed'), 'never reached the decline').to.be.true;
      expect(
        globalStateStub.trySpawningGlobalAppCache.has('abc123'),
        'dropped a decline that three running copies fully justify',
      ).to.be.true;
      expect(globalStateStub.trySpawningGlobalAppCache.get('abc123'), 'recorded as an attempt').to.equal('covered');
    });

    it('still claims when the network is one instance short', async () => {
      // The other side of the boundary. Standing aside at "already covered" must
      // not become standing aside at "nearly covered", or the last instance of
      // every app goes unfilled.
      // three required, one running and one claimed - still one short
      const { installStub, logged } = await runAttempt({
        appLocations: sameDomainLocation,
        installingLocations: [{ ip: '192.168.2.2:16127', broadcastedAt: 1000 }],
        placementShare: { domainCount: 1, maxPerDomain: 3 },
      });

      expect(logged('already spawned or being installed'), 'stood aside while an instance was still missing').to.be.false;
      expect(installStub.called, 'did not take the instance the network was short').to.be.true;
    });

    it('stays eligible after standing down on the instance count, not just the share', async () => {
      // The same retraction is reached by two routes - ranked out on the app's
      // instance count, and ranked out on the fault domain's share - and both
      // must leave the node able to come back.
      await runAttempt({
        finalInstallingLocations: [
          { ip: '192.168.2.2:16127', broadcastedAt: 1000 },
          { ip: '192.168.3.3:16127', broadcastedAt: 1001 },
          { ip: '192.168.4.4:16127', broadcastedAt: 1002 },
          { ip: '192.168.1.1:16127', broadcastedAt: 2000 },
        ],
      });

      expect(globalStateStub.trySpawningGlobalAppCache.has('abc123')).to.be.false;
    });

    it('stays eligible for the app it stood aside from', async () => {
      // The scan only offers apps whose running count is below the required
      // count, so a satisfied app stops being offered on its own. Holding the
      // loser out beyond that would exclude it from the one moment it matters -
      // the app short of instances again because a holder died.
      await runAttempt({
        placementShare: { domainCount: 3, maxPerDomain: 1 },
        finalInstallingLocations: [
          { ip: '192.168.2.2:16127', broadcastedAt: 1000 },
          { ip: '192.168.1.1:16127', broadcastedAt: 2000 },
        ],
      });

      expect(globalStateStub.trySpawningGlobalAppCache.has('abc123')).to.be.false;
    });

    // an installing ERROR means an install was attempted and failed, and is
    // counted and acted on as such - a node standing aside attempted nothing,
    // and counting it would make the most contended apps look the most broken
    it('never reports a withdrawal as an install error', async () => {
      const installingErrorStub = sinon.stub().resolves(true);
      const { installStub } = await runAttempt({
        installingErrorStub,
        placementShare: { domainCount: 3, maxPerDomain: 1 },
        finalInstallingLocations: [
          { ip: '192.168.2.2:16127', broadcastedAt: 1000 },
          { ip: '192.168.1.1:16127', broadcastedAt: 2000 },
        ],
      });
      expect(installStub.called).to.be.false;
      expect(installingErrorStub.called, 'nothing was attempted, so nothing failed').to.be.false;
    });

    it('proceeds as the earliest claimant after the collision wait, keeping its claim', async () => {
      const { installStub, logged, withdrawalStub } = await runAttempt({
        placementShare: { domainCount: 3, maxPerDomain: 1 },
        finalInstallingLocations: [
          { ip: '192.168.1.1:16127', broadcastedAt: 1000 },
          { ip: '192.168.2.2:16127', broadcastedAt: 2000 },
        ],
      });
      expect(installStub.called).to.be.true;
      expect(logged('claim 1 of 1 remaining in fault domain')).to.be.true;
      const withdrawals = withdrawalStub.getCalls().filter((c) => c.args[0].withdrawn === true);
      expect(withdrawals, 'a node that proceeds keeps its claim').to.have.lengthOf(0);
    });

    it('keys the post-wait re-check from the same computation, not a fresh one', async () => {
      // the share and the domains it is measured against must come from one
      // view of the network, so the wait must not recompute either
      const { installStub } = await runAttempt({
        placementShare: { domainCount: 3, maxPerDomain: 1 },
        finalInstallingLocations: [{ ip: '192.168.1.1:16127', broadcastedAt: 1000 }],
      });
      expect(installStub.called).to.be.true;
      expect(placementFeasibilityStub.placementComputation.callCount).to.equal(1);
    });

    describe('same-millisecond claim ties', () => {
      // Every node sorts the timestamps carried inside the claims, so nodes
      // agree on who withdraws only if the order is total. A comparator that
      // returns 0 on equal broadcastedAt ranks tied claims by local arrival
      // order - different on every node - and two boundary nodes each
      // legitimately compute the winning rank. On a tie the lower socket
      // address survives, whatever order the claims arrived in.

      it('withdraws on a claim tie it loses on address, even when its own claim arrived first', async () => {
        // four tied claims, three slots; this node (192.168.1.1) is the
        // highest address, so it is claim #4 regardless of arrival order
        const { installStub, withdrawalStub, logged } = await runAttempt({
          finalInstallingLocations: [
            { ip: '192.168.1.1:16127', broadcastedAt: 1000 },
            { ip: '192.168.0.7:16127', broadcastedAt: 1000 },
            { ip: '192.168.0.8:16127', broadcastedAt: 1000 },
            { ip: '192.168.0.9:16127', broadcastedAt: 1000 },
          ],
        });
        expect(withdrawalStub.calledOnce).to.be.true;
        expect(installStub.called).to.be.false;
        // the decision log carries the ranked view, so a disputed outcome is
        // diagnosable from any one node's log
        expect(logged('192.168.0.7:16127@1000')).to.be.true;
      });

      it('keeps the slot on a claim tie it wins on address, even when its claim arrived last', async () => {
        const { installStub, withdrawalStub } = await runAttempt({
          placementShare: { domainCount: 1, maxPerDomain: 3 },
          finalInstallingLocations: [
            { ip: '192.168.2.2:16127', broadcastedAt: 1000 },
            { ip: '192.168.3.3:16127', broadcastedAt: 1000 },
            { ip: '192.168.4.4:16127', broadcastedAt: 1000 },
            { ip: '192.168.1.1:16127', broadcastedAt: 1000 },
          ],
        });
        expect(withdrawalStub.called).to.be.false;
        expect(installStub.called).to.be.true;
      });

      it('yields the domain share on a tie lost on address, even when its own claim arrived first', async () => {
        // two tied claimants in this /16, share of one; this node is the
        // higher address so the other claimant holds the share
        const { installStub, withdrawalStub } = await runAttempt({
          placementShare: { domainCount: 3, maxPerDomain: 1 },
          finalInstallingLocations: [
            { ip: '192.168.1.1:16127', broadcastedAt: 1000 },
            { ip: '192.168.0.5:16127', broadcastedAt: 1000 },
          ],
        });
        expect(installStub.called).to.be.false;
        const withdrawals = withdrawalStub.getCalls().filter((c) => c.args[0].withdrawn === true);
        expect(withdrawals).to.have.lengthOf(1);
        expect(withdrawals[0].args[0].version).to.equal(2);
      });

      it('keeps the domain share on a tie won on address, even when its claim arrived last', async () => {
        const { installStub, withdrawalStub } = await runAttempt({
          placementShare: { domainCount: 3, maxPerDomain: 1 },
          finalInstallingLocations: [
            { ip: '192.168.9.9:16127', broadcastedAt: 1000 },
            { ip: '192.168.1.1:16127', broadcastedAt: 1000 },
          ],
        });
        expect(installStub.called).to.be.true;
        expect(withdrawalStub.called).to.be.false;
      });

      it('removes the surplus instance in the post-install check on a runningSince tie, regardless of arrival order', async () => {
        // the +60s self-check ranks the running list the same way the claim
        // resolver ranks claims; on a tie the higher address is the junior
        // instance and stands aside
        const startedAt = '2026-08-02T10:00:00.000Z';
        const { installStub, removeStub, logged } = await runAttempt({
          resolveDelays: 2,
          finalInstallingLocations: [{ ip: '192.168.1.1:16127', broadcastedAt: 1000 }],
          finalAppLocations: [
            { ip: '192.168.1.1:16127', runningSince: startedAt },
            { ip: '192.168.0.7:16127', runningSince: startedAt },
            { ip: '192.168.0.8:16127', runningSince: startedAt },
            { ip: '192.168.0.9:16127', runningSince: startedAt },
          ],
        });
        expect(installStub.called).to.be.true;
        expect(logged('my instance is number 4')).to.be.true;
        expect(removeStub.calledOnce).to.be.true;
      });
    });
  });

  describe('spawn loop', () => {
    const { appSyncEvents, EVENTS: SYNC_EVENTS } = require('../../ZelBack/src/services/utils/appSyncEvents');

    afterEach(() => {
      appSyncEvents.removeAllListeners();
    });

    it('runs on the spawner control, started when the node is ready and stopped when readiness is lost', () => {
      buildModule();
      appSpawner.initialize();

      sinon.assert.calledOnceWithExactly(spawnerControlStub.setRunner, sinon.match.func);
      appSyncEvents.emit(SYNC_EVENTS.SPAWNER_READY);
      sinon.assert.calledWithExactly(spawnerControlStub.setReady, true);
      expect(globalStateStub.spawnerPaused).to.equal(false);
      appSyncEvents.emit(SYNC_EVENTS.READINESS_LOST);
      sinon.assert.calledWithExactly(spawnerControlStub.setReady, false);
      expect(globalStateStub.spawnerPaused).to.equal(true);
    });

    it('answers each pass with the ms until the next', async () => {
      buildModule();
      appSpawner.initialize();
      const pass = spawnerControlStub.setRunner.firstCall.args[0];

      const ms = await pass();

      expect(ms).to.be.a('number');
      expect(ms).to.be.greaterThan(0);
    });
  });

  describe('deferred queue fixes', () => {
    it('findIndex should match apps whose timeToCheck is in the past (<=)', () => {
      const now = Date.now();
      const queue = [
        { timeToCheck: now - 1000, appName: 'ready', hash: 'abc', required: 3 },
        { timeToCheck: now + 60000, appName: 'notReady', hash: 'def', required: 3 },
      ];
      // Fixed: <= means we find apps whose time has passed
      const index = queue.findIndex((app) => app.timeToCheck <= now);
      expect(index).to.equal(0);
      expect(queue[index].appName).to.equal('ready');
    });

    it('findIndex should not match apps whose timeToCheck is in the future', () => {
      const now = Date.now();
      const queue = [
        { timeToCheck: now + 60000, appName: 'notReady', hash: 'abc', required: 3 },
      ];
      const index = queue.findIndex((app) => app.timeToCheck <= now);
      expect(index).to.equal(-1);
    });

    it('findIndex with old bug (>=) would incorrectly match future apps', () => {
      const now = Date.now();
      const queue = [
        { timeToCheck: now + 60000, appName: 'notReady', hash: 'abc', required: 3 },
      ];
      // Old buggy behavior: >= matches apps still waiting
      const buggyIndex = queue.findIndex((app) => app.timeToCheck >= now);
      expect(buggyIndex).to.equal(0); // Bug: would pop an app that should still be waiting
    });

    it('Array.some should correctly filter apps already in deferred queue', () => {
      const queue = [
        { appName: 'myApp', hash: 'abc', required: 3, timeToCheck: Date.now() + 60000 },
      ];
      const apps = [
        { name: 'myApp', hash: 'abc' },
        { name: 'otherApp', hash: 'def' },
      ];
      const filtered = apps.filter((app) => !queue.some((appAux) => appAux.appName === app.name));
      expect(filtered).to.have.lengthOf(1);
      expect(filtered[0].name).to.equal('otherApp');
    });

    it('Array.includes with callback (old bug) never filters anything', () => {
      const queue = [
        { appName: 'myApp', hash: 'abc', required: 3, timeToCheck: Date.now() + 60000 },
      ];
      const apps = [
        { name: 'myApp', hash: 'abc' },
        { name: 'otherApp', hash: 'def' },
      ];
      // Old buggy behavior: includes() with a function always returns false
      // eslint-disable-next-line no-array-constructor
      const filtered = apps.filter((app) => !queue.includes((appAux) => appAux.appName === app.name));
      expect(filtered).to.have.lengthOf(2); // Bug: nothing filtered
    });
  });

  describe('the wait between its passes', () => {
    // eslint-disable-next-line global-require
    const path = require('path');
    for (const [where, file] of [['production', '../../ZelBack/config/default.js'], ['the unit suite', 'globalconfig/default.js']]) {
      it(`is in the ${where} configuration`, () => {
        // eslint-disable-next-line global-require, import/no-dynamic-require
        const { fluxapps } = require(path.join(__dirname, file));
        expect(fluxapps.installation.delay).to.be.a('number').above(0);
      });
    }
  });
});
