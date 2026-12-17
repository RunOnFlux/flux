const chai = require('chai');
const chaiAsPromised = require('chai-as-promised').default;

chai.use(chaiAsPromised);
const { expect } = chai;
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { GeoVerdict, GeoSource } = require('../../ZelBack/src/services/appRequirements/hwRequirements');

describe('hwRequirements tests', () => {
  let hwRequirements;
  let serviceHelperStub;
  let logStub;

  beforeEach(() => {
    serviceHelperStub = {
      ensureNumber: sinon.stub().returnsArg(0),
    };

    logStub = {
      error: sinon.stub(),
      info: sinon.stub(),
      warn: sinon.stub(),
    };

    hwRequirements = proxyquire('../../ZelBack/src/services/appRequirements/hwRequirements', {
      '../serviceHelper': serviceHelperStub,
      '../benchmarkService': {
        getBenchmarks: sinon.stub().resolves({
          status: 'success',
          data: {
            cpucores: 4,
            ram: 8000,
            ssd: 100,
          },
        }),
      },
      '../generalService': {
        nodeTier: sinon.stub().resolves('cumulus'),
      },
      '../geolocationService': {
        isStaticIP: sinon.stub().returns(true),
        getNodeGeolocation: sinon.stub().returns('US-NY'),
      },
      '../fluxNetworkHelper': {
        getFluxNodeCount: sinon.stub().resolves(1000),
      },
      '../appDatabase/registryManager': {
        availableApps: sinon.stub().resolves([]),
      },
      '../appQuery/appQueryService': {
        installedApps: sinon.stub().resolves({ status: 'success', data: [] }),
      },
      '../../lib/log': logStub,
      config: {
        fluxapps: { hddFileSystemMinimum: 10, defaultSwap: 2 },
        fluxSpecifics: {
          cpu: {
            cumulus: 2,
            nimbus: 4,
            stratus: 8,
          },
          ram: {
            cumulus: 4000,
            nimbus: 8000,
            stratus: 16000,
          },
          hdd: {
            cumulus: 220,
            nimbus: 440,
            stratus: 880,
          },
        },
      },
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('totalAppHWRequirements', () => {
    it('should calculate total hardware requirements for simple app', () => {
      const appSpecs = {
        name: 'testapp',
        version: 3,
        cpu: 1,
        ram: 1000,
        hdd: 10,
      };

      const result = hwRequirements.totalAppHWRequirements(appSpecs, 'cumulus');

      expect(result).to.have.property('cpu');
      expect(result).to.have.property('ram');
      expect(result).to.have.property('hdd');
      expect(result.cpu).to.equal(1);
      expect(result.ram).to.equal(1000);
      expect(result.hdd).to.equal(10);
    });

    it('should calculate total hardware requirements for v4+ app with compose', () => {
      const appSpecs = {
        name: 'testapp',
        version: 4,
        compose: [
          {
            name: 'component1', cpu: 0.5, ram: 500, hdd: 5,
          },
          {
            name: 'component2', cpu: 0.5, ram: 500, hdd: 5,
          },
        ],
      };

      const result = hwRequirements.totalAppHWRequirements(appSpecs, 'cumulus');

      expect(result.cpu).to.equal(1);
      expect(result.ram).to.equal(1000);
      expect(result.hdd).to.equal(10);
    });

    it('should return hw requirements for an app, version 2', () => {
      const appSpecs = {
        cpu: 256000,
        hdd: 100,
        ram: 50,
        version: 2,
      };
      const myNodeTier = 'stratus';

      const result = hwRequirements.totalAppHWRequirements(appSpecs, myNodeTier);

      expect(result).to.deep.equal({ cpu: 256000, ram: 50, hdd: 100 });
    });

    it('should return hw requirements for an app, version 3', () => {
      const appSpecs = {
        cpu: 256000,
        hdd: 100,
        ram: 50,
        version: 3,
      };
      const myNodeTier = 'stratus';

      const result = hwRequirements.totalAppHWRequirements(appSpecs, myNodeTier);

      expect(result).to.deep.equal({ cpu: 256000, ram: 50, hdd: 100 });
    });

    it('should return hw requirements for an app, version 4', () => {
      const appSpecs = {
        version: 4,
        compose: [
          {
            tiered: false,
            cpu: 256000,
            hdd: 100,
            ram: 50,
          },
          {
            tiered: true,
            cpu: 256000,
            hdd: 100,
            ram: 50,
          },
          {
            tiered: true,
            cpu: 256000,
            hdd: 100,
            ram: 50,
          },
        ],
      };
      const myNodeTier = 'stratus';

      const result = hwRequirements.totalAppHWRequirements(appSpecs, myNodeTier);

      expect(result).to.deep.equal({ cpu: 768000, ram: 150, hdd: 300 });
    });
  });

  describe('checkAppStaticIpRequirements', () => {
    it('should pass when app does not require static IP', () => {
      const appSpecs = {
        name: 'testapp',
        staticip: false,
      };

      // Should not throw
      hwRequirements.checkAppStaticIpRequirements(appSpecs);
    });

    it('should pass when node has static IP and app requires it', () => {
      const appSpecs = {
        name: 'testapp',
        staticip: true,
      };

      // Should not throw
      hwRequirements.checkAppStaticIpRequirements(appSpecs);
    });
  });

  describe('nodeKindShortfall', () => {
    const withNode = ({ staticIpState = 'STATIC', classification = null } = {}) => proxyquire('../../ZelBack/src/services/appRequirements/hwRequirements', {
      '../geolocationService': {
        STATIC_IP_STATE: { STATIC: 'STATIC', DYNAMIC: 'DYNAMIC', UNKNOWN: 'UNKNOWN' },
        getStaticIpState: sinon.stub().returns(staticIpState),
        getNetworkClassification: sinon.stub().resolves(classification ? { classification } : null),
      },
      '../../lib/log': logStub,
    });
    const staticIpApp = { name: 'testapp', version: 7, staticip: true };
    const dataCenterApp = { name: 'testapp', version: 8, datacenter: true };

    it('names a static IP the node is behind NAT for', async () => {
      expect(await withNode({ staticIpState: 'DYNAMIC' }).nodeKindShortfall(staticIpApp)).to.be.a('string');
    });

    it('names nothing for a static IP the node has, or cannot tell it has', async () => {
      expect(await withNode({ staticIpState: 'STATIC' }).nodeKindShortfall(staticIpApp)).to.equal(null);
      expect(await withNode({ staticIpState: 'UNKNOWN' }).nodeKindShortfall(staticIpApp)).to.equal(null);
    });

    it('names nothing for a static IP below version 7, where it is not read', async () => {
      expect(await withNode({ staticIpState: 'DYNAMIC' }).nodeKindShortfall({ ...staticIpApp, version: 6 })).to.equal(null);
    });

    it('names a data centre the published table classes the node out of', async () => {
      expect(await withNode({ classification: 'RESIDENTIAL' }).nodeKindShortfall(dataCenterApp)).to.be.a('string');
    });

    it('names nothing for a data centre the table places the node in, is torn on, or has no verdict for', async () => {
      expect(await withNode({ classification: 'DATACENTER' }).nodeKindShortfall(dataCenterApp)).to.equal(null);
      expect(await withNode({ classification: 'CONFLICTED' }).nodeKindShortfall(dataCenterApp)).to.equal(null);
      expect(await withNode({ classification: 'UNKNOWN' }).nodeKindShortfall(dataCenterApp)).to.equal(null);
      expect(await withNode().nodeKindShortfall(dataCenterApp)).to.equal(null);
    });

    it('names nothing for a data centre below version 8, where it is not read', async () => {
      expect(await withNode({ classification: 'RESIDENTIAL' }).nodeKindShortfall({ ...dataCenterApp, version: 7 })).to.equal(null);
    });

    describe('an enterprise app', () => {
      const enterpriseApp = { name: 'testapp', version: 8, enterprise: 'sealed' };
      let arcanePath;
      beforeEach(() => { arcanePath = process.env.FLUXOS_PATH; });
      afterEach(() => {
        if (arcanePath === undefined) delete process.env.FLUXOS_PATH; else process.env.FLUXOS_PATH = arcanePath;
      });

      it('names a node not running ArcaneOS', async () => {
        delete process.env.FLUXOS_PATH;
        expect(await withNode().nodeKindShortfall(enterpriseApp)).to.equal('it is an enterprise app and this node does not run ArcaneOS');
      });

      it('names nothing on ArcaneOS', async () => {
        process.env.FLUXOS_PATH = '/usr/local/fluxos';
        expect(await withNode().nodeKindShortfall(enterpriseApp)).to.equal(null);
      });
    });

    describe('a nodes list', () => {
      const OWN = '203.0.113.10:16127';
      const OUTPOINT = `${'aa'.repeat(32)}:0`;
      const atNode = ({ address = OWN, collateral = { txhash: 'aa'.repeat(32), txindex: 0 } } = {}) => proxyquire('../../ZelBack/src/services/appRequirements/hwRequirements', {
        '../geolocationService': {
          STATIC_IP_STATE: { STATIC: 'STATIC', DYNAMIC: 'DYNAMIC', UNKNOWN: 'UNKNOWN' },
          getStaticIpState: sinon.stub().returns('STATIC'),
          getNetworkClassification: sinon.stub().resolves(null),
        },
        '../generalService': {
          obtainNodeCollateralInformation: collateral instanceof Error ? sinon.stub().rejects(collateral) : sinon.stub().resolves(collateral),
        },
        '../fluxNetworkHelper': { getLocalSocketAddress: sinon.stub().resolves(address) },
        '../../lib/log': logStub,
      });
      const pinnedTo = (nodes) => ({ name: 'testapp', version: 8, nodes });

      it('names a list that names other nodes', async () => {
        expect(await atNode().nodeKindShortfall(pinnedTo(['198.51.100.7:16127']))).to.equal('its specification names other nodes');
        expect(await atNode().pinState(pinnedTo(['198.51.100.7:16127']))).to.equal('elsewhere');
      });

      it('names nothing for a list naming this node by address or by collateral', async () => {
        expect(await atNode().nodeKindShortfall(pinnedTo([OWN]))).to.equal(null);
        expect(await atNode().nodeKindShortfall(pinnedTo([OUTPOINT]))).to.equal(null);
        expect(await atNode().pinState(pinnedTo([OUTPOINT]))).to.equal('named');
      });

      it('names nothing for an empty list', async () => {
        expect(await atNode().nodeKindShortfall(pinnedTo([]))).to.equal(null);
        expect(await atNode().pinState(pinnedTo([]))).to.equal('unpinned');
      });

      it('names nothing while this node cannot read one of its identifiers', async () => {
        const noCollateral = atNode({ collateral: new Error('daemon unreachable') });
        expect(await noCollateral.nodeKindShortfall(pinnedTo(['198.51.100.7:16127']))).to.equal(null);
        expect(await noCollateral.pinState(pinnedTo(['198.51.100.7:16127']))).to.equal('unknown');
        const noAddress = atNode({ address: null });
        expect(await noAddress.pinState(pinnedTo(['198.51.100.7:16127']))).to.equal('unknown');
      });

      it('a match stands on the identifier that made it while the other cannot be read', async () => {
        expect(await atNode({ collateral: new Error('daemon unreachable') }).pinState(pinnedTo([OWN]))).to.equal('named');
      });
    });
  });

  describe('geolocationAdmits', () => {
    const placedIn = (continentCode, countryCode) => proxyquire('../../ZelBack/src/services/appRequirements/hwRequirements', {
      '../serviceHelper': serviceHelperStub,
      '../geolocationService': {
        isStaticIP: sinon.stub().returns(true),
        getNodeGeolocation: sinon.stub().resolves({
          ip: '203.0.113.10', continentCode, countryCode, regionName: 'X',
        }),
      },
      '../fluxNetworkHelper': { getLocalSocketAddress: sinon.stub().resolves('203.0.113.10:16127') },
      '../appPlacement/ipLocationStore': {
        lookup: sinon.stub().resolves(null),
        regionCodeForName: sinon.stub().returns(null),
      },
      '../../lib/log': logStub,
    });

    it('admits an app inside its region, in every mode', async () => {
      const gate = placedIn('EU', 'CZ');
      expect(await gate.geolocationAdmits({ version: 8, geolocation: ['acEU'] })).to.include({ verdict: gate.GeoVerdict.PASS, outside: false });
    });

    it('refuses a strict or keep app outside its region', async () => {
      const gate = placedIn('NA', 'US');
      expect((await gate.geolocationAdmits({ version: 8, geolocation: ['acEU'] })).verdict).to.equal(gate.GeoVerdict.FAIL);
      expect((await gate.geolocationAdmits({ version: 8, geolocation: ['acEU'], description: 'geolocationMode:keep' })).verdict)
        .to.equal(gate.GeoVerdict.FAIL);
    });

    it('admits a loose app outside its region, as outside', async () => {
      const gate = placedIn('NA', 'US');
      expect(await gate.geolocationAdmits({ version: 8, geolocation: ['acEU'], description: 'geolocationMode:loose' }))
        .to.include({ verdict: gate.GeoVerdict.PASS, outside: true });
    });

    it('never relaxes a deny, for a loose app either', async () => {
      const gate = placedIn('NA', 'US');
      const result = await gate.geolocationAdmits({ version: 8, geolocation: ['a!cNA'], description: 'geolocationMode:loose' });
      expect(result.verdict).to.equal(gate.GeoVerdict.FAIL);
    });
  });

  describe('appGeolocationVerdict, for a node the table cannot place', () => {
    // The node's own report places it: the table has no row for it.
    const placedBySelfReport = (nodeGeo) => proxyquire('../../ZelBack/src/services/appRequirements/hwRequirements', {
      '../serviceHelper': serviceHelperStub,
      '../geolocationService': {
        isStaticIP: sinon.stub().returns(true),
        getNodeGeolocation: sinon.stub().resolves(nodeGeo),
      },
      '../fluxNetworkHelper': { getLocalSocketAddress: sinon.stub().resolves('203.0.113.10:16127') },
      '../appPlacement/ipLocationStore': {
        lookup: sinon.stub().resolves(null),
        regionCodeForName: sinon.stub().returns(null),
      },
      '../../lib/log': logStub,
    });
    const czPrague = {
      ip: '203.0.113.10', continentCode: 'EU', countryCode: 'CZ', regionName: 'PRG',
    };

    it('passes an app with no geolocation', async () => {
      const result = await hwRequirements.appGeolocationVerdict({ name: 'testapp', version: 5, geolocation: [] });

      expect(result).to.deep.equal({ verdict: hwRequirements.GeoVerdict.PASS, source: null, reason: null });
    });

    it('passes an app below version 5, whose geolocation is not read', async () => {
      const result = await hwRequirements.appGeolocationVerdict({ version: 4, geolocation: ['acNA'] });

      expect(result.verdict).to.equal(hwRequirements.GeoVerdict.PASS);
    });

    it('is UNKNOWN when the node has no geolocation at all', async () => {
      const gate = placedBySelfReport(undefined);

      const result = await gate.appGeolocationVerdict({ version: 5, geolocation: ['acEU'] });

      expect(result).to.deep.equal({
        verdict: gate.GeoVerdict.UNKNOWN,
        source: null,
        reason: 'Node Geolocation not set. Aborting.',
      });
    });

    it('passes a node whose self-reported region matches', async () => {
      const gate = placedBySelfReport(czPrague);

      const result = await gate.appGeolocationVerdict({ version: 5, geolocation: ['acEU_CZ_PRG'] });

      expect(result.verdict).to.equal(gate.GeoVerdict.PASS);
    });

    it('fails a forbidden location on the self-report', async () => {
      const gate = placedBySelfReport(czPrague);

      const result = await gate.appGeolocationVerdict({ version: 5, geolocation: ['a!cEU_CZ_PRG'] });

      expect(result).to.deep.equal({
        verdict: gate.GeoVerdict.FAIL,
        source: gate.GeoSource.SELF,
        reason: 'App specs of geolocation set is forbidden to run on node geolocation. Aborting.',
      });
    });

    it('fails a location the spec does not name, on the self-report', async () => {
      const gate = placedBySelfReport(czPrague);

      const result = await gate.appGeolocationVerdict({ version: 5, geolocation: ['acEU_PL_GDA'] });

      expect(result).to.deep.equal({
        verdict: gate.GeoVerdict.FAIL,
        source: gate.GeoSource.SELF,
        reason: 'App specs of geolocation set is not matching to run on node geolocation. Aborting.',
      });
    });

    it('fails a legacy continent and a legacy country entry, on the self-report', async () => {
      const gate = placedBySelfReport(czPrague);

      const continent = await gate.appGeolocationVerdict({ version: 5, geolocation: ['aNA'] });
      const country = await gate.appGeolocationVerdict({ version: 5, geolocation: ['aEU', 'bPL'] });

      expect(continent).to.deep.equal({
        verdict: gate.GeoVerdict.FAIL,
        source: gate.GeoSource.SELF,
        reason: 'App specs with continents geolocation set not matching node geolocation. Aborting.',
      });
      expect(country).to.deep.equal({
        verdict: gate.GeoVerdict.FAIL,
        source: gate.GeoSource.SELF,
        reason: 'App specs with countries geolocation set not matching node geolocation. Aborting.',
      });
    });
  });

  describe('checkAppHWRequirements tests', () => {
    // A storage of 0 is a benchmark that could not be read, not a full disk.
    it('should throw error naming unreadable storage when the node reports 0 storage', async () => {
      const hwRequirementsWithResources = proxyquire('../../ZelBack/src/services/appRequirements/hwRequirements', {
        '../serviceHelper': serviceHelperStub,
        '../benchmarkService': {
          getBenchmarks: sinon.stub().resolves({
            status: 'success',
            data: {
              cpucores: 0,
              ram: 0,
              ssd: 0,
            },
          }),
        },
        '../generalService': {
          nodeTier: sinon.stub().resolves('cumulus'),
        },
        '../geolocationService': {
          isStaticIP: sinon.stub().returns(true),
          getNodeGeolocation: sinon.stub().returns('US-NY'),
        },
        '../fluxNetworkHelper': {
          getFluxNodeCount: sinon.stub().resolves(1000),
        },
        '../appDatabase/registryManager': {
          availableApps: sinon.stub().resolves([]),
        },
        '../appQuery/appQueryService': {
          installedApps: sinon.stub().resolves({ status: 'success', data: [] }),
        },
        '../appQuery/resourceQueryService': {
          appsResources: sinon.stub().resolves({
            status: 'success',
            data: { appsCpusLocked: 0, appsRamLocked: 0, appsHddLocked: 0 },
          }),
        },
        '../../lib/log': logStub,
        os: {
          cpus: sinon.stub().returns(new Array(4)),
          totalmem: sinon.stub().returns(8000 * 1024 * 1024),
        },
        config: {
          fluxapps: { hddFileSystemMinimum: 10, defaultSwap: 2 },
          fluxSpecifics: {
            cpu: {
              cumulus: 2,
              nimbus: 4,
              stratus: 8,
            },
            ram: {
              cumulus: 4000,
              nimbus: 8000,
              stratus: 16000,
            },
            hdd: {
              cumulus: 220,
              nimbus: 440,
              stratus: 880,
            },
          },
          lockedSystemResources: {
            cpu: 0,
            ram: 0,
            hdd: 0,
            extrahdd: 0,
          },
        },
      });

      const appSpecs = {
        cpu: 256000,
        hdd: 100,
        ram: 50,
        version: 3,
      };

      try {
        await hwRequirementsWithResources.checkAppHWRequirements(appSpecs);
        expect.fail('Should have thrown error');
      } catch (err) {
        expect(err.message).to.include('Unable to obtain the storage');
      }
    });

    // The app a redeploy replaces still has its row installed, and its
    // resources are not the new specification's to compete with.
    it('counts installed apps without the one it is replacing', async () => {
      const appsResources = sinon.stub().resolves({
        status: 'success',
        data: { appsCpusLocked: 0, appsRamLocked: 0, appsHddLocked: 0 },
      });
      const hwRequirementsReplacing = proxyquire('../../ZelBack/src/services/appRequirements/hwRequirements', {
        '../serviceHelper': serviceHelperStub,
        '../benchmarkService': {
          getBenchmarks: sinon.stub().resolves({ status: 'success', data: { cpucores: 8, ram: 16000, ssd: 880 } }),
        },
        '../generalService': { nodeTier: sinon.stub().resolves('stratus') },
        '../appQuery/resourceQueryService': { appsResources },
        '../../lib/log': logStub,
        config: {
          fluxapps: { hddFileSystemMinimum: 10, defaultSwap: 2 },
          fluxSpecifics: {
            cpu: { cumulus: 2, nimbus: 4, stratus: 8 },
            ram: { cumulus: 4000, nimbus: 8000, stratus: 16000 },
            hdd: { cumulus: 220, nimbus: 440, stratus: 880 },
          },
          lockedSystemResources: {
            cpu: 0, ram: 0, hdd: 0, extrahdd: 0,
          },
        },
      });

      await hwRequirementsReplacing.checkAppHWRequirements({
        cpu: 1, hdd: 10, ram: 1000, version: 3,
      }, { replacing: 'explorer' });

      sinon.assert.calledOnceWithExactly(appsResources, { excludeApp: 'explorer' });
    });

    describe('the swap pool\'s disk beyond what is paid', () => {
      // 880 GB benchmarked leaves 836 for apps: 810 locked, and 10 more the swap
      // pool holds while it gives a chunk back. The app takes 22: its 10, and the 12
      // its volume and swap are counted at.
      function withPoolHolding(swapPoolHddHeld) {
        const appsResources = sinon.stub().resolves({
          status: 'success',
          data: {
            appsCpusLocked: 0, appsRamLocked: 0, appsHddLocked: 810, swapPoolHddHeld,
          },
        });
        return proxyquire('../../ZelBack/src/services/appRequirements/hwRequirements', {
          '../serviceHelper': serviceHelperStub,
          '../benchmarkService': {
            getBenchmarks: sinon.stub().resolves({ status: 'success', data: { cpucores: 8, ram: 16000, ssd: 880 } }),
          },
          '../generalService': { nodeTier: sinon.stub().resolves('stratus') },
          '../appQuery/resourceQueryService': { appsResources },
          '../../lib/log': logStub,
          config: {
            fluxapps: { hddFileSystemMinimum: 10, defaultSwap: 2 },
            fluxSpecifics: {
              cpu: { cumulus: 2, nimbus: 4, stratus: 8 },
              ram: { cumulus: 4000, nimbus: 8000, stratus: 16000 },
              hdd: { cumulus: 220, nimbus: 440, stratus: 880 },
            },
            lockedSystemResources: {
              cpu: 0, ram: 0, hdd: 0, extrahdd: 0,
            },
          },
        });
      }
      const app = {
        cpu: 1, hdd: 10, ram: 1000, version: 3,
      };

      it('refuses a new install the pool\'s held disk leaves no room for', async () => {
        const shortfall = await withPoolHolding(10).hwShortfall(app);

        expect(shortfall).to.equal('Insufficient space on Flux Node to spawn an application');
      });

      it('admits the same install once the pool holds nothing beyond what is paid', async () => {
        expect(await withPoolHolding(0).hwShortfall(app)).to.equal(null);
      });

      it('admits an update in the room the pool holds, as an update refused here removes the app', async () => {
        expect(await withPoolHolding(10).hwShortfall(app, { replacing: 'explorer' })).to.equal(null);
      });

      it('counts the pool\'s disk for an install that names itself, as a first install does', async () => {
        const shortfall = await withPoolHolding(10).hwShortfall(app, { replacing: 'explorer', newInstall: true });

        expect(shortfall).to.equal('Insufficient space on Flux Node to spawn an application');
      });
    });

    it('asks what the swap pool holds with a new install\'s components arriving, and an update\'s not', async () => {
      const appsResources = sinon.stub().resolves({
        status: 'success',
        data: { appsCpusLocked: 0, appsRamLocked: 0, appsHddLocked: 0 },
      });
      const node = proxyquire('../../ZelBack/src/services/appRequirements/hwRequirements', {
        '../serviceHelper': serviceHelperStub,
        '../benchmarkService': {
          getBenchmarks: sinon.stub().resolves({ status: 'success', data: { cpucores: 8, ram: 16000, ssd: 880 } }),
        },
        '../generalService': { nodeTier: sinon.stub().resolves('stratus') },
        '../appQuery/resourceQueryService': { appsResources },
        '../../lib/log': logStub,
        config: {
          fluxapps: { hddFileSystemMinimum: 10, defaultSwap: 2 },
          lockedSystemResources: {
            cpu: 0, ram: 0, hdd: 0, extrahdd: 0,
          },
        },
      });
      const twoComponents = { version: 8, compose: [1, 1].map((hdd) => ({ cpu: 1, ram: 100, hdd })) };

      await node.hwShortfall(twoComponents);
      await node.hwShortfall(twoComponents, { replacing: 'explorer' });

      expect(appsResources.firstCall.args[0]).to.deep.equal({ excludeApp: undefined, arrivingComponents: 2 });
      expect(appsResources.secondCall.args[0]).to.deep.equal({ excludeApp: 'explorer' });
    });

    describe('the disk an app is compared by', () => {
      // 880 GB benchmarked leaves 836 for apps.
      const onNode = (usage) => proxyquire('../../ZelBack/src/services/appRequirements/hwRequirements', {
        '../serviceHelper': serviceHelperStub,
        '../benchmarkService': {
          getBenchmarks: sinon.stub().resolves({ status: 'success', data: { cpucores: 8, ram: 16000, ssd: 880 } }),
        },
        '../generalService': { nodeTier: sinon.stub().resolves('stratus') },
        '../appQuery/resourceQueryService': {
          appsResources: sinon.stub().resolves({ status: 'success', data: { appsCpusLocked: 0, appsRamLocked: 0, ...usage } }),
        },
        '../../lib/log': logStub,
        config: {
          fluxapps: { hddFileSystemMinimum: 10, defaultSwap: 2 },
          lockedSystemResources: {
            cpu: 0, ram: 0, hdd: 0, extrahdd: 0,
          },
        },
      });
      const threeComponents = (hdd) => ({
        version: 8,
        compose: [hdd, 10, 10].map((each) => ({ cpu: 1, ram: 100, hdd: each })),
      });
      const tooBig = 'Insufficient space on Flux Node to spawn an application';

      it('is what it is counted at once admitted, each component\'s overhead included', async () => {
        const node = onNode({ appsHddLocked: 0 });

        expect(await node.hwShortfall(threeComponents(836 - 36 - 20))).to.equal(null);
        expect(await node.hwShortfall(threeComponents(836 - 36 - 20 + 1))).to.equal(tooBig);
      });

      it('never leaves an installed app short of the disk it holds, on a node over its limit', async () => {
        const node = onNode({ appsHddLocked: 800, excludedHdd: 66 });

        expect(await node.hwShortfall(threeComponents(10), { replacing: 'explorer' })).to.equal(null);
      });

      it('refuses an installed app a specification that takes more than it holds and does not fit', async () => {
        const node = onNode({ appsHddLocked: 800, excludedHdd: 66 });

        expect(await node.hwShortfall(threeComponents(11), { replacing: 'explorer' })).to.equal(tooBig);
      });
    });

    it('should throw error if there would be insufficient space on node for the app', async () => {
      const hwRequirementsWithLimitedSpace = proxyquire('../../ZelBack/src/services/appRequirements/hwRequirements', {
        '../serviceHelper': serviceHelperStub,
        '../benchmarkService': {
          getBenchmarks: sinon.stub().resolves({
            status: 'success',
            data: {
              cpucores: 10,
              ram: 20,
              ssd: 90,
            },
          }),
        },
        '../generalService': {
          nodeTier: sinon.stub().resolves('cumulus'),
        },
        '../geolocationService': {
          isStaticIP: sinon.stub().returns(true),
          getNodeGeolocation: sinon.stub().returns('US-NY'),
        },
        '../fluxNetworkHelper': {
          getFluxNodeCount: sinon.stub().resolves(1000),
        },
        '../appDatabase/registryManager': {
          availableApps: sinon.stub().resolves([]),
        },
        '../appQuery/appQueryService': {
          installedApps: sinon.stub().resolves({
            status: 'success',
            data: [
              {
                version: 3,
                tiered: true,
                cpu: 1000,
                ram: 256000,
                hdd: 100000,
                cpucumulus: 2000,
                ramcumulus: 100000,
                hddcumulus: 200000,
              },
            ],
          }),
        },
        '../appQuery/resourceQueryService': {
          appsResources: sinon.stub().resolves({
            status: 'success',
            data: {
              appsCpusLocked: 0,
              appsRamLocked: 0,
              appsHddLocked: 0,
            },
          }),
        },
        '../../lib/log': logStub,
        os: {
          cpus: sinon.stub().returns(new Array(4)),
          totalmem: sinon.stub().returns(8000 * 1024 * 1024),
        },
        config: {
          fluxapps: { hddFileSystemMinimum: 10, defaultSwap: 2 },
          fluxSpecifics: {
            cpu: {
              cumulus: 2,
              nimbus: 4,
              stratus: 8,
            },
            ram: {
              cumulus: 4000,
              nimbus: 8000,
              stratus: 16000,
            },
            hdd: {
              cumulus: 220,
              nimbus: 440,
              stratus: 880,
            },
          },
          lockedSystemResources: {
            cpu: 0,
            ram: 0,
            hdd: 0,
            extrahdd: 0,
          },
        },
      });

      const appSpecs = {
        cpu: 256000,
        hdd: 100,
        ram: 50,
        version: 3,
      };

      try {
        await hwRequirementsWithLimitedSpace.checkAppHWRequirements(appSpecs);
        expect.fail('Should have thrown error');
      } catch (err) {
        expect(err.message).to.include('Insufficient');
      }
      // the same shortfall, answered rather than thrown
      expect(await hwRequirementsWithLimitedSpace.hwShortfall(appSpecs)).to.include('Insufficient');
    });

    it('should throw error if there would be insufficient cpu power on node for the app', async () => {
      const hwRequirementsWithLimitedCpu = proxyquire('../../ZelBack/src/services/appRequirements/hwRequirements', {
        '../serviceHelper': serviceHelperStub,
        '../benchmarkService': {
          getBenchmarks: sinon.stub().resolves({
            status: 'success',
            data: {
              cpucores: 10,
              ram: 20,
              ssd: 2000000,
            },
          }),
        },
        '../generalService': {
          nodeTier: sinon.stub().resolves('cumulus'),
        },
        '../geolocationService': {
          isStaticIP: sinon.stub().returns(true),
          getNodeGeolocation: sinon.stub().returns('US-NY'),
        },
        '../fluxNetworkHelper': {
          getFluxNodeCount: sinon.stub().resolves(1000),
        },
        '../appDatabase/registryManager': {
          availableApps: sinon.stub().resolves([]),
        },
        '../appQuery/appQueryService': {
          installedApps: sinon.stub().resolves({
            status: 'success',
            data: [
              {
                version: 3,
                tiered: true,
                cpu: 1000,
                ram: 256000,
                hdd: 100000,
                cpucumulus: 2000,
                ramcumulus: 100000,
                hddcumulus: 200000,
              },
            ],
          }),
        },
        '../appQuery/resourceQueryService': {
          appsResources: sinon.stub().resolves({
            status: 'success',
            data: {
              appsCpusLocked: 0,
              appsRamLocked: 0,
              appsHddLocked: 0,
            },
          }),
        },
        '../../lib/log': logStub,
        os: {
          cpus: sinon.stub().returns(new Array(4)),
          totalmem: sinon.stub().returns(8000 * 1024 * 1024),
        },
        config: {
          fluxapps: { hddFileSystemMinimum: 10, defaultSwap: 2 },
          fluxSpecifics: {
            cpu: {
              cumulus: 2,
              nimbus: 4,
              stratus: 8,
            },
            ram: {
              cumulus: 4000,
              nimbus: 8000,
              stratus: 16000,
            },
            hdd: {
              cumulus: 220,
              nimbus: 440,
              stratus: 880,
            },
          },
          lockedSystemResources: {
            cpu: 0,
            ram: 0,
            hdd: 0,
            extrahdd: 0,
          },
        },
      });

      const appSpecs = {
        cpu: 256000,
        hdd: 100,
        ram: 50,
        version: 3,
      };

      try {
        await hwRequirementsWithLimitedCpu.checkAppHWRequirements(appSpecs);
        expect.fail('Should have thrown error');
      } catch (err) {
        expect(err.message).to.include('Insufficient');
      }
    });

    it('should throw error if there would be insufficient ram on node for the app', async () => {
      const hwRequirementsWithLimitedRam = proxyquire('../../ZelBack/src/services/appRequirements/hwRequirements', {
        '../serviceHelper': serviceHelperStub,
        '../benchmarkService': {
          getBenchmarks: sinon.stub().resolves({
            status: 'success',
            data: {
              cpucores: 10000,
              ram: 50,
              ssd: 2000000,
            },
          }),
        },
        '../generalService': {
          nodeTier: sinon.stub().resolves('cumulus'),
        },
        '../geolocationService': {
          isStaticIP: sinon.stub().returns(true),
          getNodeGeolocation: sinon.stub().returns('US-NY'),
        },
        '../fluxNetworkHelper': {
          getFluxNodeCount: sinon.stub().resolves(1000),
        },
        '../appDatabase/registryManager': {
          availableApps: sinon.stub().resolves([]),
        },
        '../appQuery/appQueryService': {
          installedApps: sinon.stub().resolves({
            status: 'success',
            data: [
              {
                version: 3,
                tiered: true,
                cpu: 1000,
                ram: 256000,
                hdd: 100000,
                cpucumulus: 2000,
                ramcumulus: 100000,
                hddcumulus: 200000,
              },
            ],
          }),
        },
        '../appQuery/resourceQueryService': {
          appsResources: sinon.stub().resolves({
            status: 'success',
            data: {
              appsCpusLocked: 0,
              appsRamLocked: 0,
              appsHddLocked: 0,
            },
          }),
        },
        '../../lib/log': logStub,
        os: {
          cpus: sinon.stub().returns(new Array(4)),
          totalmem: sinon.stub().returns(8000 * 1024 * 1024),
        },
        config: {
          fluxapps: { hddFileSystemMinimum: 10, defaultSwap: 2 },
          fluxSpecifics: {
            cpu: {
              cumulus: 2,
              nimbus: 4,
              stratus: 8,
            },
            ram: {
              cumulus: 4000,
              nimbus: 8000,
              stratus: 16000,
            },
            hdd: {
              cumulus: 220,
              nimbus: 440,
              stratus: 880,
            },
          },
          lockedSystemResources: {
            cpu: 0,
            ram: 0,
            hdd: 0,
            extrahdd: 0,
          },
        },
      });

      const appSpecs = {
        cpu: 4000,
        hdd: 100,
        ram: 50,
        version: 3,
      };

      try {
        await hwRequirementsWithLimitedRam.checkAppHWRequirements(appSpecs);
        expect.fail('Should have thrown error');
      } catch (err) {
        expect(err.message).to.include('Insufficient');
      }
    });

    it('should return true if all reqs are met', async () => {
      const hwRequirementsWithGoodResources = proxyquire('../../ZelBack/src/services/appRequirements/hwRequirements', {
        '../serviceHelper': serviceHelperStub,
        '../benchmarkService': {
          getBenchmarks: sinon.stub().resolves({
            status: 'success',
            data: {
              cpucores: 10000,
              ram: 256000,
              ssd: 2000000,
            },
          }),
        },
        '../generalService': {
          nodeTier: sinon.stub().resolves('cumulus'),
        },
        '../geolocationService': {
          isStaticIP: sinon.stub().returns(true),
          getNodeGeolocation: sinon.stub().returns('US-NY'),
        },
        '../fluxNetworkHelper': {
          getFluxNodeCount: sinon.stub().resolves(1000),
        },
        '../appDatabase/registryManager': {
          availableApps: sinon.stub().resolves([]),
        },
        '../appQuery/appQueryService': {
          installedApps: sinon.stub().resolves({
            status: 'success',
            data: [],
          }),
        },
        '../appQuery/resourceQueryService': {
          appsResources: sinon.stub().resolves({
            status: 'success',
            data: {
              appsCpusLocked: 0,
              appsRamLocked: 0,
              appsHddLocked: 0,
            },
          }),
        },
        '../../lib/log': logStub,
        os: {
          cpus: sinon.stub().returns(new Array(4)),
          totalmem: sinon.stub().returns(8000 * 1024 * 1024),
        },
        config: {
          fluxapps: { hddFileSystemMinimum: 10, defaultSwap: 2 },
          fluxSpecifics: {
            cpu: {
              cumulus: 2,
              nimbus: 4,
              stratus: 8,
            },
            ram: {
              cumulus: 4000,
              nimbus: 8000,
              stratus: 16000,
            },
            hdd: {
              cumulus: 220,
              nimbus: 440,
              stratus: 880,
            },
          },
          lockedSystemResources: {
            cpu: 0,
            ram: 0,
            hdd: 0,
            extrahdd: 0,
          },
        },
      });

      const appSpecs = {
        cpu: 0.5,
        hdd: 100,
        ram: 50,
        version: 3,
      };

      const result = await hwRequirementsWithGoodResources.checkAppHWRequirements(appSpecs);

      expect(result).to.equal(true);
    });
  });

  describe('checkAppCpuBurstHeadroom tests', () => {
    // Build a fresh hwRequirements module with plugable cpu/lock/app values.
    // Formula: freeCoresAfterInstall = cpuCores - lockedSystemResources.cpu/10
    //   - appsCpusLocked - appHWrequirements.cpu
    // Throws when freeCoresAfterInstall <= 4.
    function buildHw({ cpucores, appsCpusLocked, lockedCpuTenths = 10, appsResourcesStatus = 'success' }) {
      return proxyquire('../../ZelBack/src/services/appRequirements/hwRequirements', {
        '../serviceHelper': serviceHelperStub,
        '../benchmarkService': {
          getBenchmarks: sinon.stub().resolves({
            status: 'success',
            data: { cpucores, ram: 8000, ssd: 1000 },
          }),
        },
        '../generalService': {
          nodeTier: sinon.stub().resolves('stratus'),
        },
        '../geolocationService': {
          isStaticIP: sinon.stub().returns(true),
          getNodeGeolocation: sinon.stub().returns('US-NY'),
        },
        '../fluxNetworkHelper': {
          getFluxNodeCount: sinon.stub().resolves(1000),
        },
        '../appDatabase/registryManager': {
          availableApps: sinon.stub().resolves([]),
        },
        '../appQuery/appQueryService': {
          installedApps: sinon.stub().resolves({ status: 'success', data: [] }),
        },
        '../appQuery/resourceQueryService': {
          appsResources: sinon.stub().resolves({
            status: appsResourcesStatus,
            data: { appsCpusLocked, appsRamLocked: 0, appsHddLocked: 0 },
          }),
        },
        '../../lib/log': logStub,
        os: {
          cpus: sinon.stub().returns(new Array(cpucores)),
          totalmem: sinon.stub().returns(8000 * 1024 * 1024),
        },
        config: {
          fluxapps: { hddFileSystemMinimum: 10, defaultSwap: 2 },
          fluxSpecifics: {
            cpu: { cumulus: 2, nimbus: 4, stratus: 8 },
            ram: { cumulus: 4000, nimbus: 8000, stratus: 16000 },
            hdd: { cumulus: 220, nimbus: 440, stratus: 880 },
          },
          lockedSystemResources: {
            cpu: lockedCpuTenths, ram: 0, hdd: 0, extrahdd: 0,
          },
        },
      });
    }

    it('passes when remaining free cores after install are > 4', async () => {
      // 16 cores - 1 (system) - 3 (locked) - 2 (this app) = 10 > 4 → ok
      const hw = buildHw({ cpucores: 16, appsCpusLocked: 3 });
      const result = await hw.checkAppCpuBurstHeadroom({ version: 3, cpu: 2, ram: 10, hdd: 10 });
      expect(result).to.equal(true);
    });

    it('throws when remaining free cores would be exactly 4 (boundary)', async () => {
      // 10 cores - 1 - 3 - 2 = 4 → throw (rule is strict <=)
      const hw = buildHw({ cpucores: 10, appsCpusLocked: 3 });
      try {
        await hw.checkAppCpuBurstHeadroom({ version: 3, cpu: 2, ram: 10, hdd: 10 });
        expect.fail('should have thrown');
      } catch (err) {
        expect(err.message).to.include('CPU burst headroom');
      }
    });

    it('passes at 5 free cores (just above the boundary)', async () => {
      // 10 cores - 1 - 3 - 1 = 5 > 4 → ok
      const hw = buildHw({ cpucores: 10, appsCpusLocked: 3 });
      const result = await hw.checkAppCpuBurstHeadroom({ version: 3, cpu: 1, ram: 10, hdd: 10 });
      expect(result).to.equal(true);
    });

    it('throws when remaining free cores would be negative (over-subscribed)', async () => {
      // 8 cores - 1 - 5 - 4 = -2 → throw
      const hw = buildHw({ cpucores: 8, appsCpusLocked: 5 });
      try {
        await hw.checkAppCpuBurstHeadroom({ version: 3, cpu: 4, ram: 10, hdd: 10 });
        expect.fail('should have thrown');
      } catch (err) {
        expect(err.message).to.include('CPU burst headroom');
      }
    });

    it('throws when appsResources cannot be read', async () => {
      const hw = buildHw({ cpucores: 16, appsCpusLocked: 0, appsResourcesStatus: 'error' });
      try {
        await hw.checkAppCpuBurstHeadroom({ version: 3, cpu: 1, ram: 10, hdd: 10 });
        expect.fail('should have thrown');
      } catch (err) {
        expect(err.message).to.include('locked system resources');
      }
    });

    it('sums cpu across compose components for v4+ apps', async () => {
      // 10 cores - 1 - 0 - (3+3) = 0 → throw (compose summed)
      const hw = buildHw({ cpucores: 10, appsCpusLocked: 0 });
      const appSpecs = {
        version: 4,
        compose: [
          { name: 'c1', cpu: 3, ram: 10, hdd: 10 },
          { name: 'c2', cpu: 3, ram: 10, hdd: 10 },
        ],
      };
      try {
        await hw.checkAppCpuBurstHeadroom(appSpecs);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err.message).to.include('CPU burst headroom');
      }
    });
  });

  describe('appGeolocationVerdict, for a node the table places', () => {
    const geoNode = {
      ip: '203.0.113.10', continentCode: 'EU', countryCode: 'FI', regionName: 'Uusimaa',
    };

    // vocabulary defaults to empty: a node holding no region-name vocabulary is
    // the state every node is in until a baseline carrying one arrives
    function gateWith(lookupResult, regionNames = {}) {
      return proxyquire('../../ZelBack/src/services/appRequirements/hwRequirements', {
        '../geolocationService': { getNodeGeolocation: sinon.stub().resolves(geoNode) },
        '../fluxNetworkHelper': { getLocalSocketAddress: sinon.stub().resolves('203.0.113.10:16127') },
        '../appPlacement/ipLocationStore': {
          lookup: lookupResult instanceof Error
            ? sinon.stub().rejects(lookupResult)
            : sinon.stub().resolves(lookupResult),
          regionCodeForName: (cc, name) => regionNames[`${cc}|${name}`] ?? null,
          isStoreUnavailable: () => false,
        },
        '../../lib/log': logStub,
      });
    }
    const verdictOf = (lookupResult, geolocation, regionNames) => gateWith(lookupResult, regionNames)
      .appGeolocationVerdict({ version: 7, geolocation });
    const NOT_MATCHING = 'App specs of geolocation set is not matching to run on node geolocation. Aborting.';
    const FORBIDDEN = 'App specs of geolocation set is forbidden to run on node geolocation. Aborting.';
    const failOn = (source, reason) => ({ verdict: GeoVerdict.FAIL, source, reason });
    const UNPROVEN = { verdict: GeoVerdict.UNKNOWN, source: null, reason: NOT_MATCHING };

    const inRegion = {
      org: 'aabbccddeeff', countryCode: 'FI', continentCode: 'EU', region: 'FI-18',
    };
    const otherRegion = { ...inRegion, region: 'FI-11' };
    const regionUnknown = { ...inRegion, region: null };
    const otherCountry = {
      org: 'aabbccddeeff', countryCode: 'FR', continentCode: 'EU', region: 'FR-GES',
    };

    // Bavaria is DE-BY, and until the artifact carries that a node cannot know
    // it. The vocabulary is what lets an entry written the way ip-api names
    // regions be answered at region granularity instead of country.
    const finnishNames = { 'FI|Uusimaa': 'FI-18', 'FI|Pirkanmaa': 'FI-11' };

    it('fails a country pin on the table when the table places the node in another country', async () => {
      // the node reports FI; the table places its address in FR
      expect(await verdictOf(otherCountry, ['acEU_FI'])).to.deep.equal(failOn(GeoSource.TABLE, NOT_MATCHING));
    });

    it('passes a country pin the table places the node in, whatever the node reports', async () => {
      expect(await verdictOf(otherCountry, ['acEU_FR'])).to.deep.equal({ verdict: GeoVerdict.PASS, source: null, reason: null });
    });

    it('resolves a named region allow through the vocabulary', async () => {
      expect((await verdictOf(inRegion, ['acEU_FI_Uusimaa'], finnishNames)).verdict).to.equal(GeoVerdict.PASS);
    });

    it('fails a named region allow on the table when the table places the node elsewhere', async () => {
      // the node calls itself Uusimaa; the table puts its address in FI-11, and
      // a resolved entry is decided on the table region alone, so the
      // self-reported name buys no eligibility the table refused
      expect(await verdictOf(otherRegion, ['acEU_FI_Uusimaa'], finnishNames)).to.deep.equal(failOn(GeoSource.TABLE, NOT_MATCHING));
    });

    it('applies a named region deny through the vocabulary, on the table', async () => {
      expect(await verdictOf(inRegion, ['a!cEU_FI_Uusimaa'], finnishNames)).to.deep.equal(failOn(GeoSource.TABLE, FORBIDDEN));
    });

    it('applies a named region deny by the self-reported name too, resting on the self-report', async () => {
      // The node calls itself Uusimaa; the table puts its address in FI-11. A ban
      // is written for a reason the network cannot see, so the self-reported
      // name still catches it - and what caught it is the node's own report.
      expect(await verdictOf(otherRegion, ['a!cEU_FI_Uusimaa'], finnishNames)).to.deep.equal(failOn(GeoSource.SELF, FORBIDDEN));
    });

    it('is UNKNOWN for a named region pin when the table knows the country but not the region', async () => {
      expect(await verdictOf(regionUnknown, ['acEU_FI_Uusimaa'], finnishNames)).to.deep.equal(UNPROVEN);
    });

    it('falls back to the self-reported name when the vocabulary cannot resolve', async () => {
      expect((await verdictOf(regionUnknown, ['acEU_FI_Uusimaa'])).verdict).to.equal(GeoVerdict.PASS);
    });

    it('fails an unresolvable region pin the self-reported name misses, on the self-report', async () => {
      expect(await verdictOf(regionUnknown, ['acEU_FI_Pirkanmaa'])).to.deep.equal(failOn(GeoSource.SELF, NOT_MATCHING));
    });

    it('passes an ISO region allow when the table places this node in it', async () => {
      expect((await verdictOf(inRegion, ['acEU_FI_FI-18'])).verdict).to.equal(GeoVerdict.PASS);
    });

    it('fails an ISO region allow on the table when the table places this node elsewhere', async () => {
      expect(await verdictOf(otherRegion, ['acEU_FI_FI-18'])).to.deep.equal(failOn(GeoSource.TABLE, NOT_MATCHING));
    });

    it('is UNKNOWN for an ISO region allow when its own region is unknown - a pin needs proof', async () => {
      expect(await verdictOf(regionUnknown, ['acEU_FI_FI-18'])).to.deep.equal(UNPROVEN);
    });

    it('treats an unreadable store exactly like an unknown region', async () => {
      const err = new Error('iplocation store unavailable: no database connection');
      err.code = 'IPLOCATION_STORE_UNAVAILABLE';
      expect(await verdictOf(err, ['acEU_FI_FI-18'])).to.deep.equal(UNPROVEN);
    });

    it('fails a country pin on the self-report when the store is unreadable', async () => {
      const err = new Error('iplocation store unavailable: no database connection');
      err.code = 'IPLOCATION_STORE_UNAVAILABLE';
      expect(await verdictOf(err, ['acEU_FR'])).to.deep.equal(failOn(GeoSource.SELF, NOT_MATCHING));
    });

    it('is UNKNOWN, not a table FAIL, when an unproven region pin sits beside pins the table rules out', async () => {
      expect(await verdictOf(regionUnknown, ['acEU_DE', 'acEU_FI_FI-18'])).to.deep.equal(UNPROVEN);
    });

    it('applies an ISO region deny only on proof', async () => {
      expect(await verdictOf(inRegion, ['acEU', 'a!cEU_FI_FI-18'])).to.deep.equal(failOn(GeoSource.TABLE, FORBIDDEN));
      expect((await verdictOf(otherRegion, ['acEU', 'a!cEU_FI_FI-18'])).verdict).to.equal(GeoVerdict.PASS);
      expect((await verdictOf(regionUnknown, ['acEU', 'a!cEU_FI_FI-18'])).verdict).to.equal(GeoVerdict.PASS);
    });

    it('keeps legacy name matching untouched alongside the table form', async () => {
      expect((await verdictOf(otherRegion, ['acEU_FI_Uusimaa'])).verdict).to.equal(GeoVerdict.PASS);
    });
  });

  describe('appGeolocationVerdict, for a node whose address has changed', () => {
    // The saved geolocation still describes the address the node left: the
    // table places that one in France, and ip-api last answered Finland.
    const OLD_IP = '203.0.113.10';
    const NEW_IP = '198.51.100.7';
    const finland = { countryCode: 'FI', continentCode: 'EU', region: 'FI-18' };
    const germany = { countryCode: 'DE', continentCode: 'EU', region: 'DE-BY' };
    const france = { countryCode: 'FR', continentCode: 'EU', region: 'FR-GES' };

    function gateAt(getLocalSocketAddress, tableAtNewIp = finland) {
      const lookup = sinon.stub().resolves(null);
      lookup.withArgs(OLD_IP).resolves(france);
      lookup.withArgs(NEW_IP).resolves(tableAtNewIp);
      const gate = proxyquire('../../ZelBack/src/services/appRequirements/hwRequirements', {
        '../geolocationService': {
          getNodeGeolocation: sinon.stub().resolves({
            ip: OLD_IP, continentCode: 'EU', countryCode: 'FI', regionName: 'Uusimaa',
          }),
        },
        '../fluxNetworkHelper': { getLocalSocketAddress },
        '../appPlacement/ipLocationStore': { lookup, regionCodeForName: () => null },
        '../../lib/log': logStub,
      });
      return { gate, lookup };
    }
    const NOT_MATCHING = 'App specs of geolocation set is not matching to run on node geolocation. Aborting.';
    const atNewIp = () => sinon.stub().resolves(`${NEW_IP}:16127`);

    it('passes an app the table admits at the current address, whatever it says of the old one', async () => {
      const { gate } = gateAt(atNewIp());

      const result = await gate.appGeolocationVerdict({ version: 7, geolocation: ['acEU_FI'] });

      expect(result).to.deep.equal({ verdict: GeoVerdict.PASS, source: null, reason: null });
    });

    it('fails on the table for the current address', async () => {
      const { gate } = gateAt(atNewIp(), germany);

      const result = await gate.appGeolocationVerdict({ version: 7, geolocation: ['acEU_FI'] });

      expect(result).to.deep.equal({ verdict: GeoVerdict.FAIL, source: GeoSource.TABLE, reason: NOT_MATCHING });
    });

    it('rests on the self-report when the node cannot name its address', async () => {
      const { gate, lookup } = gateAt(sinon.stub().resolves(null));

      const result = await gate.appGeolocationVerdict({ version: 7, geolocation: ['acEU_DE'] });

      expect(result).to.deep.equal({ verdict: GeoVerdict.FAIL, source: GeoSource.SELF, reason: NOT_MATCHING });
      sinon.assert.notCalled(lookup);
    });

    it('rests on the self-report when reading the address throws', async () => {
      const { gate } = gateAt(sinon.stub().rejects(new Error('fluxd unreachable')));

      const result = await gate.appGeolocationVerdict({ version: 7, geolocation: ['acEU_DE'] });

      expect(result).to.deep.equal({ verdict: GeoVerdict.FAIL, source: GeoSource.SELF, reason: NOT_MATCHING });
    });
  });

  describe('checkAppRequirements refuses on the geolocation verdict', () => {
    // Every other requirement passes: a four-core node with room to spare, no
    // static-IP, data-centre or node pin. Only the geolocation decides.
    const load = (lookupResult) => proxyquire('../../ZelBack/src/services/appRequirements/hwRequirements', {
      '../benchmarkService': {
        getBenchmarks: sinon.stub().resolves({ status: 'success', data: { ssd: 1000 } }),
      },
      '../generalService': { nodeTier: sinon.stub().resolves('cumulus') },
      '../appQuery/resourceQueryService': {
        appsResources: sinon.stub().resolves({
          status: 'success',
          data: { appsCpusLocked: 0, appsRamLocked: 0, appsHddLocked: 0 },
        }),
      },
      os: {
        cpus: sinon.stub().returns(new Array(4)),
        totalmem: sinon.stub().returns(8000 * 1024 * 1024),
      },
      '../geolocationService': {
        isStaticIP: sinon.stub().returns(true),
        getNodeGeolocation: sinon.stub().resolves({
          ip: '203.0.113.10', continentCode: 'EU', countryCode: 'FI', regionName: 'Uusimaa',
        }),
      },
      '../fluxNetworkHelper': { getLocalSocketAddress: sinon.stub().resolves('203.0.113.10:16127') },
      '../appPlacement/ipLocationStore': {
        lookup: sinon.stub().resolves(lookupResult),
        regionCodeForName: () => null,
      },
      '../../lib/log': logStub,
    });
    const app = (geolocation) => ({
      name: 'geoapp', version: 7, compose: [{ cpu: 0.5, ram: 500, hdd: 5 }], geolocation,
    });

    it('throws the verdict reason on a FAIL', async () => {
      const gate = load({ countryCode: 'FR', continentCode: 'EU', region: 'FR-GES' });
      await expect(gate.checkAppRequirements(app(['acEU_FI'])))
        .to.be.rejectedWith('App specs of geolocation set is not matching to run on node geolocation. Aborting.');
    });

    it('throws on an UNKNOWN as well: an install needs proof', async () => {
      const gate = load({ countryCode: 'FI', continentCode: 'EU', region: null });
      await expect(gate.checkAppRequirements(app(['acEU_FI_FI-18'])))
        .to.be.rejectedWith('App specs of geolocation set is not matching to run on node geolocation. Aborting.');
    });

    it('resolves on a PASS', async () => {
      const gate = load({ countryCode: 'FI', continentCode: 'EU', region: 'FI-18' });
      expect(await gate.checkAppRequirements(app(['acEU_FI_FI-18']))).to.equal(true);
    });
  });

  describe('exported functions', () => {
    it('should export requirement checking functions', () => {
      expect(hwRequirements.totalAppHWRequirements).to.be.a('function');
      expect(hwRequirements.checkAppHWRequirements).to.be.a('function');
      expect(hwRequirements.checkAppCpuBurstHeadroom).to.be.a('function');
      expect(hwRequirements.checkAppStaticIpRequirements).to.be.a('function');
      expect(hwRequirements.checkAppNodesRequirements).to.be.a('function');
      expect(hwRequirements.appGeolocationVerdict).to.be.a('function');
    });

    it('exports the verdict and its source as frozen enums', () => {
      expect(hwRequirements.GeoVerdict).to.deep.equal({ PASS: 'pass', FAIL: 'fail', UNKNOWN: 'unknown' });
      expect(hwRequirements.GeoSource).to.deep.equal({ TABLE: 'table', SELF: 'self' });
      expect(Object.isFrozen(hwRequirements.GeoVerdict)).to.equal(true);
      expect(Object.isFrozen(hwRequirements.GeoSource)).to.equal(true);
    });
  });

  describe('checkAppNodesRequirements tests', () => {
    const PINNED_ADDR = '10.0.0.1:16127';
    const OUTPOINT = 'a'.repeat(64) + ':0';

    const load = ({ collateral, localSocketAddr = PINNED_ADDR } = {}) => proxyquire(
      '../../ZelBack/src/services/appRequirements/hwRequirements',
      {
        '../generalService': {
          obtainNodeCollateralInformation: collateral instanceof Error
            ? sinon.stub().rejects(collateral)
            : sinon.stub().resolves(collateral),
        },
        '../fluxNetworkHelper': {
          getLocalSocketAddress: sinon.stub().resolves(localSocketAddr),
        },
        '../../lib/log': {
          info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
        },
      },
    );

    it('passes a spec that names this node by address, with the daemon unreachable', async () => {
      // The address needs no daemon. Refusing here aborts an install over a fact the spec
      // did not depend on, and the retry lands on a node whose daemon is still coming up.
      const hw = load({ collateral: new Error('daemon down') });
      expect(await hw.checkAppNodesRequirements({
        version: 8, name: 'app', nodes: [PINNED_ADDR],
      })).to.equal(true);
    });

    it('refuses a spec that names only other nodes, with the daemon unreachable', async () => {
      // The narrowing must not become a bypass: an unresolved outpoint matches nothing.
      const hw = load({ collateral: new Error('daemon down') });
      await expect(hw.checkAppNodesRequirements({
        version: 8, name: 'app', nodes: ['10.9.9.9:16127'],
      })).to.be.rejectedWith(/not allowed to run on this node/);
    });

    it('matches a collateral pin when the daemon answers', async () => {
      const hw = load({ collateral: { txhash: 'a'.repeat(64), txindex: 0 }, localSocketAddr: '10.5.5.5:16127' });
      expect(await hw.checkAppNodesRequirements({
        version: 8, name: 'app', nodes: [OUTPOINT],
      })).to.equal(true);
    });

    it('checks v8 as well as v7, so an install reached by any path is held to its pin', async () => {
      const hw = load({ collateral: { txhash: 'b'.repeat(64), txindex: 1 }, localSocketAddr: '10.5.5.5:16127' });
      for (const version of [7, 8]) {
        // eslint-disable-next-line no-await-in-loop
        await expect(hw.checkAppNodesRequirements({
          version, name: 'app', nodes: ['10.9.9.9:16127'],
        }), `v${version}`).to.be.rejectedWith(/not allowed to run on this node/);
      }
    });

    it('holds nothing to a pin it does not carry', async () => {
      const hw = load({ collateral: new Error('daemon down') });
      expect(await hw.checkAppNodesRequirements({ version: 8, name: 'app', nodes: [] })).to.equal(true);
      expect(await hw.checkAppNodesRequirements({ version: 8, name: 'app' })).to.equal(true);
    });
  });
});
