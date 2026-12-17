const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

const { Privilege, authOf } = require('../../ZelBack/src/services/utils/privileges');
const { RemovalOutcome } = require('../../ZelBack/src/services/utils/removalOutcome');
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');
const { folderStates: folderStateMap } = require('../../ZelBack/src/services/utils/globalState');
const {
  isContainerNotFound, isAppContainer, appNameOfContainer, publishedHostPorts, getBaseAppName,
} = require('../../ZelBack/src/services/dockerService');
const appController = require('../../ZelBack/src/services/appManagement/appController');

// What fluxCommunicationMessagesSender.signBroadcast answers for a message this node signed.
const signedOf = (data) => ({
  serialised: 'signed',
  message: {
    version: 1, timestamp: 1, pubKey: 'P', signature: 'S', data,
  },
});

describe('appUninstaller tests', () => {
  // The placement record is its own module with its own tests; here it is the
  // seam a removal writes through. Fresh per test.
  let appPlacementsStub;
  beforeEach(() => {
    appPlacementsStub = { removePlacement: sinon.stub().resolves() };
  });

  describe('cleanupPorts tests', () => {
    let appUninstallerPorts;
    let firewallStub;
    let upnpStub;
    let reconcilerStub;

    beforeEach(() => {
      firewallStub = {
        isFirewallActive: sinon.stub().resolves(true),
        deleteAppPortRules: sinon.stub().resolves({ failed: [], locked: false }),
      };
      upnpStub = { isUPNP: sinon.stub().returns(true) };
      reconcilerStub = { release: sinon.stub().resolves(true), forget: sinon.stub().resolves() };
      appUninstallerPorts = proxyquire('../../ZelBack/src/services/appLifecycle/appUninstaller', {
        './imageReaper': { reclaimImages: sinon.stub().resolves({ removed: 0, kept: 0, deferred: 0 }) },
        '../appManagement/appPlacements': appPlacementsStub,
        '../fluxNetworkHelper': firewallStub,
        '../upnpService': upnpStub,
        '../portReconciler': reconcilerStub,
        '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      });
    });

    afterEach(() => {
      sinon.restore();
    });

    it('removes app port mappings from the router and the ports\' rules from the host firewall, an earlier FluxOS\'s included', async () => {
      await appUninstallerPorts.cleanupPorts({ ports: [31000, 31001] }, 'myapp', null, 'myapp');

      expect(firewallStub.deleteAppPortRules.args).to.deep.equal([[[31000, 31001]]]);
      expect(reconcilerStub.release.calledWith(31000, 'Flux_App_myapp')).to.be.true;
      expect(reconcilerStub.release.calledWith(31001, 'Flux_App_myapp')).to.be.true;
    });

    it('removes a v1 app port mapping and the port\'s rules', async () => {
      await appUninstallerPorts.cleanupPorts({ port: 31000 }, 'myapp', null, 'myapp');

      expect(firewallStub.deleteAppPortRules.args).to.deep.equal([[[31000]]]);
      expect(reconcilerStub.release.calledWith(31000, 'Flux_App_myapp')).to.be.true;
    });

    it('forgets the app\'s ports without unmapping them on a node that is not UPnP', async () => {
      upnpStub.isUPNP.returns(false);

      await appUninstallerPorts.cleanupPorts({ ports: [31000, 31001] }, 'myapp', null, 'myapp');

      expect(firewallStub.deleteAppPortRules.args).to.deep.equal([[[31000, 31001]]]);
      expect(reconcilerStub.forget.args).to.deep.equal([[31000], [31001]]);
      sinon.assert.notCalled(reconcilerStub.release);
    });
  });

  let appUninstaller;
  let verificationHelperStub;
  let messageHelperStub;
  let logStub;
  let volumeServiceStub;
  let configStub;
  let globalStateStub;
  let announceCycle;
  let getLocalSocketAddressStub;
  let signStub;
  let sendToAllStub;
  let messageStoreStub;
  let canSendMessagesStub;
  let runCommandStub;
  let crontabStub;
  let crontabJobs;
  let dockerServiceStub;
  let imageReaperStub;
  let runtimeStateStub;

  beforeEach(() => {
    configStub = {
      database: {
        url: 'mongodb://localhost:27017',
        daemon: {
          collections: { scannedHeight: 'scannedHeight', appsHashes: 'appsHashes' },
          database: 'daemon',
        },
        appslocal: {
          collections: { appsInformation: 'localAppsInformation' },
          database: 'localapps',
        },
        appsglobal: {
          collections: {
            appsMessages: 'appsMessages',
            appsInformation: 'globalAppsInformation',
            appsTemporaryMessages: 'appsTemporaryMessages',
            appsLocations: 'appsLocations',
          },
          database: 'globalapps',
        },
      },
      // appConstants reads the record-expiry durations from here as well as the
      // collection names; absent keys fall back to the production defaults.
      fluxapps: {},
    };

    verificationHelperStub = {
      verifyPrivilege: sinon.stub(),
    };

    messageHelperStub = {
      createErrorMessage: sinon.stub(),
      errUnauthorizedMessage: sinon.stub(),
      createSuccessMessage: sinon.stub().returns({ status: 'success' }),
      // noCallThru: a key absent here is undefined, and the guard that calls it
      // throws into the catch rather than returning what it decided.
      createWarningMessage: sinon.stub().returns({ status: 'warning' }),
    };

    logStub = {
      error: sinon.stub(),
      info: sinon.stub(),
      warn: sinon.stub(),
    };

    const dbHelperStub = {
      databaseConnection: sinon.stub(),
      findOneInDatabase: sinon.stub(),
      findInDatabase: sinon.stub(),
    };

    volumeServiceStub = {
      getVolumeFilePath: sinon.stub().resolves({ path: null, conclusive: true }),
      removeUnfinishedVolume: sinon.stub().resolves(),
      isPathMounted: sinon.stub().resolves(false),
    };

    runCommandStub = sinon.stub().resolves({ error: null, stdout: '', stderr: '' });
    crontabJobs = [];
    crontabStub = {
      load: sinon.stub().callsFake((callback) => callback(null, { jobs: () => crontabJobs, remove: sinon.stub(), save: sinon.stub() })),
    };

    imageReaperStub = { reclaimImages: sinon.stub().resolves({ removed: 1, kept: 0, deferred: 0 }) };
    runtimeStateStub = {
      setRemovedByFluxOs: sinon.stub().resolves(),
      setVolumeImageRemovedByFluxOs: sinon.stub().resolves(),
      setVolumeOwed: sinon.stub().resolves(),
      remove: sinon.stub().resolves(),
    };
    dockerServiceStub = {
      appDockerStop: sinon.stub().resolves(),
      appDockerRemove: sinon.stub().resolves(),
      appDockerForceRemove: sinon.stub().resolves(),
      appDockerKill: sinon.stub().resolves(),
      appDockerImageRemove: sinon.stub().resolves(),
      dockerContainerInspect: sinon.stub().resolves({ Image: 'sha256:ran' }),
      removeFluxAppDockerNetwork: sinon.stub().resolves(),
      forceRemoveFluxAppDockerNetwork: sinon.stub().resolves(),
      getAppIdentifier: sinon.stub().returns('testapp'),
      isContainerNotFound,
    };

    appUninstaller = proxyquire('../../ZelBack/src/services/appLifecycle/appUninstaller', {
      crontab: crontabStub,
      './imageReaper': imageReaperStub,
      '../appManagement/appsRuntimeState': runtimeStateStub,
      '../appManagement/appPlacements': appPlacementsStub,
      config: configStub,
      '../verificationHelper': verificationHelperStub,
      '../messageHelper': messageHelperStub,
      '../utils/volumeService': volumeServiceStub,
      '../serviceHelper': {
        ensureString: sinon.stub().returnsArg(0),
        ensureNumber: sinon.stub().callsFake(Number),
        runCommand: runCommandStub,
        ensureBoolean: sinon.stub().returnsArg(0),
      },
      '../dbHelper': dbHelperStub,
      '../dockerService': dockerServiceStub,
      '../../lib/log': logStub,
      '../utils/appConstants': proxyquire('../../ZelBack/src/services/utils/appConstants', {
        config: configStub,
      }),
      './advancedWorkflows': {
        reindexGlobalAppsInformation: sinon.stub().resolves(),
        updateAppSpecsForRestoredNode: sinon.stub().resolves(),
        checkAndNotifyPeersOfRunningApps: sinon.stub().resolves(),
      },
      '../upnpService': {
        isUPNP: sinon.stub().returns(false),
      },
      '../fluxNetworkHelper': {
        closeConnection: sinon.stub().resolves(),
        deleteAppPortRules: sinon.stub().resolves({ failed: [], locked: false }),
        allowPort: sinon.stub().resolves(true),
      },
      '../fluxCommunicationMessagesSender': {
        broadcastMessageToOutgoing: sinon.stub().resolves(),
        broadcastMessageToIncoming: sinon.stub().resolves(),
      },
      '../appDatabase/registryManager': {
        availableApps: sinon.stub().resolves([]),
      },
      '../utils/enterpriseHelper': {
        checkAndDecryptAppSpecs: sinon.stub().returnsArg(0),
      },
      '../utils/appSpecHelpers': {
        specificationFormatter: sinon.stub().returnsArg(0),
      },
      '../appManagement/appInspector': {
        stopAppMonitoring: sinon.stub().resolves(),
      },
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('removeAppLocallyApi', () => {
    it('hands a global removal its share for this node, which runs in process', async () => {
      const req = { params: { appname: 'testapp', global: true }, query: {} };
      const res = { json: sinon.stub() };
      verificationHelperStub.verifyPrivilege.resolves(true);
      const globalCommand = sinon.stub(appController, 'executeAppGlobalCommand').resolves();

      await appUninstaller.removeAppLocallyApi(req, res);

      sinon.assert.calledOnceWithExactly(globalCommand, 'testapp', 'appremove', authOf(req), undefined, appUninstaller.removeHere);
    });

    it('should reject unauthorized users', async () => {
      const req = {
        params: { appname: 'testapp' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };

      verificationHelperStub.verifyPrivilege.resolves(false);
      messageHelperStub.errUnauthorizedMessage.returns({ status: 'error' });

      await appUninstaller.removeAppLocallyApi(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(verificationHelperStub.verifyPrivilege.called).to.be.true;
    });

    // The gate IS the policy: hosting an app is not owning it, so ending one is
    // the owner's call or the team's on their behalf. appownerorfluxteam admits
    // the app's owner and the flux team and refuses the node operator, so the
    // string asked for is the whole of what keeps them out, and asserting merely
    // that a privilege was checked leaves that free to change. What the privilege
    // admits is pinned in verificationHelperUtils.test.js ("FALSE for the node
    // operator, whom verifyAdminSession admits"); this pins the hop between them.
    it('gates an uninstall on the privilege that refuses the node operator', async () => {
      const req = {
        params: { appname: 'testapp' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };

      verificationHelperStub.verifyPrivilege.resolves(false);
      messageHelperStub.errUnauthorizedMessage.returns({ status: 'error' });

      await appUninstaller.removeAppLocallyApi(req, res);

      sinon.assert.calledOnceWithExactly(verificationHelperStub.verifyPrivilege, Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: 'testapp' });
    });

    // Asserting only that something was answered and something was logged cannot
    // separate the refusal from a crash: an omitted appname used to reach
    // appname.includes('_') and answer TypeError, which logs and responds exactly
    // as the refusal does. The message is what tells the two apart, so it is what
    // is pinned. Every sibling app-scoped route answers this same string.
    it('refuses a missing appname by name, rather than dereferencing it', async () => {
      const req = {
        params: {},
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };

      messageHelperStub.createErrorMessage.returns({ status: 'error' });

      await appUninstaller.removeAppLocallyApi(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(logStub.error.called).to.be.true;
      expect(messageHelperStub.createErrorMessage.firstCall.args[0]).to.equal('No Flux App specified');
      expect(messageHelperStub.createErrorMessage.firstCall.args[1]).to.not.equal('TypeError');
    });

    it('rejects a component name without dereferencing an absent appname first', async () => {
      const req = {
        params: { appname: 'component_app' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };

      messageHelperStub.createErrorMessage.returns({ status: 'error' });

      await appUninstaller.removeAppLocallyApi(req, res);

      expect(messageHelperStub.createErrorMessage.firstCall.args[0]).to.equal('Components cannot be removed manually');
      expect(verificationHelperStub.verifyPrivilege.called).to.be.false;
    });
  });

  describe('hardUninstallApplication tests', () => {
    it('should hard uninstall app, no ports passed', async () => {
      const appName = 'testapp';
      const appId = 1111;
      const appSpecifications = {
        name: appName,
        repotag: '/flux',
      };
      const res = {
        write: sinon.stub(),
        end: sinon.stub(),
      };

      await appUninstaller.hardUninstallApplication(appName, appId, appSpecifications, res);

      expect(res.write.called).to.be.true;
    });

    // An image whose location could not be established outlives the app's last
    // record of itself, so the removal is the one chance to say it is there.
    // The pair is deliberate: silence has to mean the disk is clear.
    it('reports a volume it could not locate rather than passing over it', async () => {
      volumeServiceStub.getVolumeFilePath.resolves({ path: null, conclusive: false });
      const res = { write: sinon.stub(), end: sinon.stub() };

      await appUninstaller.hardUninstallApplication('testapp', 3333, { name: 'testapp', repotag: '/flux' }, res);

      const said = (call) => String(call.args[0] && (call.args[0].status || call.args[0])).includes('could not be located');
      expect(logStub.warn.getCalls().some(said)).to.be.true;
      expect(res.write.getCalls().some(said)).to.be.true;
    });

    it('says nothing when the search was complete and there was no volume', async () => {
      volumeServiceStub.getVolumeFilePath.resolves({ path: null, conclusive: true });
      const res = { write: sinon.stub(), end: sinon.stub() };

      await appUninstaller.hardUninstallApplication('testapp', 4444, { name: 'testapp', repotag: '/flux' }, res);

      // the canary: the removal really did run
      expect(res.write.called).to.be.true;
      const said = (call) => String(call.args[0] && (call.args[0].status || call.args[0])).includes('could not be located');
      expect(logStub.warn.getCalls().some(said)).to.be.false;
      expect(res.write.getCalls().some(said)).to.be.false;
    });

    // The removal carries on either way, but only one of the two lines is
    // true, and the stream is the operator's only account of what is still on
    // the disk.
    it('does not report a volume cleaned when the removal failed', async () => {
      volumeServiceStub.getVolumeFilePath.resolves({ path: '/mnt/data/fluxtestappFLUXFSVOL', conclusive: true });
      runCommandStub.withArgs('rm').resolves({ error: new Error('Read-only file system'), stdout: '', stderr: '' });
      const res = { write: sinon.stub(), end: sinon.stub() };

      await appUninstaller.hardUninstallApplication('testapp', 5555, { name: 'testapp', repotag: '/flux' }, res);

      const said = (text) => (call) => String(call.args[0] && (call.args[0].status || call.args[0])).includes(text);
      // the canary: the failure really was reported, so the absence below is
      // an absence and not a path that never ran
      expect(res.write.getCalls().some(said('An error occured while cleaning'))).to.be.true;
      expect(res.write.getCalls().some(said('cleaned')), 'told the operator the volume was cleaned').to.be.false;
    });

    // The success line is written only when the unmount succeeded. Reporting
    // it off a command's stdout meant it was never written at all, so the
    // operator's account of a successful uninstall was silence.
    it('reports a volume unmounted when the unmount succeeded', async () => {
      const res = { write: sinon.stub(), end: sinon.stub() };

      await appUninstaller.hardUninstallApplication('testapp', 7777, { name: 'testapp', repotag: '/flux' }, res);

      const said = (text) => (call) => String(call.args[0] && (call.args[0].status || call.args[0])).includes(text);
      expect(res.write.getCalls().some(said('unmounted'))).to.be.true;
    });

    it('does not report a volume unmounted when the unmount failed', async () => {
      runCommandStub.withArgs('umount').resolves({ error: new Error('target is busy'), stdout: '', stderr: '' });
      const res = { write: sinon.stub(), end: sinon.stub() };

      await appUninstaller.hardUninstallApplication('testapp', 8888, { name: 'testapp', repotag: '/flux' }, res);

      const said = (text) => (call) => String(call.args[0] && (call.args[0].status || call.args[0])).includes(text);
      expect(res.write.getCalls().some(said('An error occured while unmounting'))).to.be.true;
      expect(res.write.getCalls().some(said('unmounted')), 'told the operator the volume was unmounted').to.be.false;
    });

    it('does not report data cleaned when the removal failed', async () => {
      runCommandStub.withArgs('rm').resolves({ error: new Error('Read-only file system'), stdout: '', stderr: '' });
      const res = { write: sinon.stub(), end: sinon.stub() };

      await appUninstaller.hardUninstallApplication('testapp', 6666, { name: 'testapp', repotag: '/flux' }, res);

      const said = (text) => (call) => String(call.args[0] && (call.args[0].status || call.args[0])).includes(text);
      expect(res.write.getCalls().some(said('An error occured while cleaning'))).to.be.true;
      expect(res.write.getCalls().some(said('Data of')), 'told the operator the data was cleaned').to.be.false;
    });

    it('should hard uninstall app, ports passed', async () => {
      const appName = 'testapp';
      const appId = 2222;
      const appSpecifications = {
        name: appName,
        repotag: '/flux',
        port: 111,
      };
      const res = {
        write: sinon.stub(),
        end: sinon.stub(),
      };

      await appUninstaller.hardUninstallApplication(appName, appId, appSpecifications, res);

      expect(res.write.called).to.be.true;
    });
  });

  describe('softUninstallApplication tests', () => {
    it('should soft uninstall app, no ports passed', async () => {
      const appName = 'testapp';
      const appId = 1111;
      const appSpecifications = {
        name: appName,
        repotag: '/flux',
      };
      const res = {
        write: sinon.stub(),
        end: sinon.stub(),
      };

      await appUninstaller.softUninstallApplication(appName, appId, appSpecifications, res);

      expect(res.write.called).to.be.true;
    });

    it('should soft uninstall app, ports passed', async () => {
      const appName = 'testapp';
      const appId = 2222;
      const appSpecifications = {
        name: appName,
        repotag: '/flux',
        port: 111,
      };
      const res = {
        write: sinon.stub(),
        end: sinon.stub(),
      };

      await appUninstaller.softUninstallApplication(appName, appId, appSpecifications, res);

      expect(res.write.called).to.be.true;
    });
  });

  // A component an update drops leaves the node with its data, and with it what
  // the node holds about it; the app and its other components stay.
  // A restart between the delete and the end of the teardown leaves a record
  // naming an image that is gone; the mark is what says FluxOS took it.
  describe('the record of a volume FluxOS deletes', () => {
    const image = '/mnt/data/fluxdb_testappFLUXFSVOL';
    const rmOf = (path) => runCommandStub.getCalls().find((call) => call.args[0] === 'rm' && call.args[1].params.includes(path));

    const firstOf = (command) => runCommandStub.getCalls().find((call) => call.args[0] === command);

    it('records the image deleted by FluxOS before it takes any of the volume down', async () => {
      volumeServiceStub.getVolumeFilePath.resolves({ path: image, conclusive: true });

      await appUninstaller.hardUninstallComponent('testapp', 'fluxdb_testapp', { name: 'db', repotag: 'repo/db:v1' }, null, null);

      sinon.assert.calledOnceWithExactly(runtimeStateStub.setVolumeImageRemovedByFluxOs, 'fluxdb_testapp', image, { owed: false });
      expect(rmOf(image), 'the image was deleted').to.exist;
      expect(runtimeStateStub.setVolumeImageRemovedByFluxOs.calledBefore(firstOf('umount')), 'unmounted first').to.be.true;
      expect(runtimeStateStub.setVolumeImageRemovedByFluxOs.calledBefore(firstOf('rm')), 'deleted the mount directory first').to.be.true;
    });

    it('records an image only the crontab names', async () => {
      volumeServiceStub.getVolumeFilePath.resolves({ path: null, conclusive: true });
      crontabJobs = [{
        comment: () => 'fluxdb_testapp',
        command: () => 'sudo mount -o loop /mnt/old/fluxdb_testappFLUXFSVOL /mnt/appdata/flux-apps/fluxdb_testapp',
        isValid: () => true,
      }];

      await appUninstaller.hardUninstallComponent('testapp', 'fluxdb_testapp', { name: 'db', repotag: 'repo/db:v1' }, null, null);

      sinon.assert.calledOnceWithExactly(runtimeStateStub.setVolumeImageRemovedByFluxOs, 'fluxdb_testapp', '/mnt/old/fluxdb_testappFLUXFSVOL', { owed: false });
    });

    it('records it for an app with no components too', async () => {
      volumeServiceStub.getVolumeFilePath.resolves({ path: '/mnt/data/fluxtestappFLUXFSVOL', conclusive: true });

      await appUninstaller.hardUninstallApplication('testapp', 'fluxtestapp', { name: 'testapp', repotag: '/flux' }, null);

      sinon.assert.calledOnceWithExactly(runtimeStateStub.setVolumeImageRemovedByFluxOs, 'fluxtestapp', '/mnt/data/fluxtestappFLUXFSVOL', { owed: false });
      expect(runtimeStateStub.setVolumeImageRemovedByFluxOs.calledBefore(firstOf('umount'))).to.be.true;
    });

    it('leaves the image and rejects when the mark cannot be written', async () => {
      volumeServiceStub.getVolumeFilePath.resolves({ path: image, conclusive: true });
      runtimeStateStub.setVolumeImageRemovedByFluxOs.rejects(new Error('db down'));

      const outcome = await appUninstaller.hardUninstallComponent('testapp', 'fluxdb_testapp', { name: 'db', repotag: 'repo/db:v1' }, null, null)
        .then(() => null, (error) => error);

      expect(outcome?.message).to.equal('db down');
      expect(firstOf('umount'), 'unmounted a volume the record does not cover').to.equal(undefined);
      expect(firstOf('rm'), 'deleted what the record does not cover').to.equal(undefined);
    });

    it('writes no mark when there is no image to delete', async () => {
      volumeServiceStub.getVolumeFilePath.resolves({ path: null, conclusive: true });

      await appUninstaller.hardUninstallComponent('testapp', 'fluxdb_testapp', { name: 'db', repotag: 'repo/db:v1' }, null, null);

      // the canary: the teardown reached the volume step
      sinon.assert.calledWith(volumeServiceStub.getVolumeFilePath, 'fluxdb_testapp');
      sinon.assert.notCalled(runtimeStateStub.setVolumeImageRemovedByFluxOs);
      sinon.assert.notCalled(runtimeStateStub.setVolumeOwed);
    });

    // The owed mark lands in the record of the delete: there is no point at which
    // the volume is owed and still whole.
    it('records the volume owed in the same write when it comes down for a new one', async () => {
      volumeServiceStub.getVolumeFilePath.resolves({ path: image, conclusive: true });

      await appUninstaller.hardUninstallComponent('testapp', 'fluxdb_testapp', { name: 'db', repotag: 'repo/db:v1' }, null, null, false, { owesVolume: true });

      sinon.assert.calledOnceWithExactly(runtimeStateStub.setVolumeImageRemovedByFluxOs, 'fluxdb_testapp', image, { owed: true });
      sinon.assert.notCalled(runtimeStateStub.setVolumeOwed);
      expect(runtimeStateStub.setVolumeImageRemovedByFluxOs.calledBefore(firstOf('umount')), 'unmounted first').to.be.true;
    });

    it('records it owed for an app with no components too', async () => {
      volumeServiceStub.getVolumeFilePath.resolves({ path: '/mnt/data/fluxtestappFLUXFSVOL', conclusive: true });

      await appUninstaller.hardUninstallApplication('testapp', 'fluxtestapp', { name: 'testapp', repotag: '/flux' }, null, null, false, { owesVolume: true });

      sinon.assert.calledOnceWithExactly(runtimeStateStub.setVolumeImageRemovedByFluxOs, 'fluxtestapp', '/mnt/data/fluxtestappFLUXFSVOL', { owed: true });
    });

    it('leaves the volume whole and not owed when the record of the delete cannot be written', async () => {
      volumeServiceStub.getVolumeFilePath.resolves({ path: image, conclusive: true });
      runtimeStateStub.setVolumeImageRemovedByFluxOs.rejects(new Error('db down'));

      const outcome = await appUninstaller.hardUninstallComponent('testapp', 'fluxdb_testapp', { name: 'db', repotag: 'repo/db:v1' }, null, null, false, { owesVolume: true })
        .then(() => null, (error) => error);

      expect(outcome?.message).to.equal('db down');
      sinon.assert.notCalled(runtimeStateStub.setVolumeOwed);
      expect(firstOf('umount'), 'unmounted a volume the record does not cover').to.equal(undefined);
      expect(firstOf('rm'), 'deleted what the record does not cover').to.equal(undefined);
    });

    it('records the volume owed on its own when there is no image to delete', async () => {
      volumeServiceStub.getVolumeFilePath.resolves({ path: null, conclusive: true });

      await appUninstaller.hardUninstallComponent('testapp', 'fluxdb_testapp', { name: 'db', repotag: 'repo/db:v1' }, null, null, false, { owesVolume: true });

      sinon.assert.calledOnceWithExactly(runtimeStateStub.setVolumeOwed, 'fluxdb_testapp');
      sinon.assert.notCalled(runtimeStateStub.setVolumeImageRemovedByFluxOs);
    });
  });

  describe('forgetting a component the app no longer has', () => {
    it('clears its runtime record and the reconciler\'s state for it', async () => {
      const forgotten = [];
      appUninstaller.setOnComponentRemoved((identifier) => forgotten.push(identifier));
      try {
        await appUninstaller.forgetComponent('testapp', 'db');
      } finally {
        appUninstaller.setOnComponentRemoved(null);
      }

      sinon.assert.calledOnceWithExactly(runtimeStateStub.remove, 'db_testapp');
      expect(forgotten).to.deep.equal(['db_testapp']);
    });

    it('takes nothing down', async () => {
      await appUninstaller.forgetComponent('testapp', 'db');

      sinon.assert.notCalled(dockerServiceStub.appDockerRemove);
      sinon.assert.notCalled(runCommandStub);
    });

    it('rejects when the record cannot be removed', async () => {
      runtimeStateStub.remove.rejects(new Error('db down'));

      const outcome = await appUninstaller.forgetComponent('testapp', 'db').then(() => null, (error) => error);

      expect(outcome?.message).to.equal('db down');
    });
  });

  // The image an uninstall offers the reaper is the one its container ran, read
  // before the container goes: the tag the spec names may since name another.
  describe('the image an uninstall hands to the reaper', () => {
    const component = { name: 'web', repotag: 'repo/web:v1' };
    const app = { name: 'testapp', repotag: 'repo/app:v1' };
    const handed = () => {
      sinon.assert.calledOnce(imageReaperStub.reclaimImages);
      const [ids, options] = imageReaperStub.reclaimImages.firstCall.args;
      expect(options.cause).to.equal('uninstall');
      return ids;
    };

    it('a soft uninstall of a component hands over the image its container ran, read before the removal', async () => {
      await appUninstaller.softUninstallComponent('testapp', 'fluxweb_testapp', component, null);

      expect(handed()).to.deep.equal(['sha256:ran']);
      sinon.assert.calledWith(dockerServiceStub.dockerContainerInspect, 'fluxweb_testapp');
      sinon.assert.callOrder(dockerServiceStub.dockerContainerInspect, dockerServiceStub.appDockerRemove);
    });

    it('a soft uninstall of an app hands over the image its container ran', async () => {
      await appUninstaller.softUninstallApplication('testapp', 'fluxtestapp', app, null);

      expect(handed()).to.deep.equal(['sha256:ran']);
    });

    it('a hard uninstall of a component hands over the image its container ran, read before the removal', async () => {
      await appUninstaller.hardUninstallComponent('testapp', 'fluxweb_testapp', component, null, null, true);

      expect(handed()).to.deep.equal(['sha256:ran']);
      sinon.assert.callOrder(dockerServiceStub.dockerContainerInspect, dockerServiceStub.appDockerForceRemove);
    });

    it('a hard uninstall of an app hands over the image its container ran', async () => {
      await appUninstaller.hardUninstallApplication('testapp', 'fluxtestapp', app, null);

      expect(handed()).to.deep.equal(['sha256:ran']);
    });

    it('hands over no image when the container\'s image cannot be read, and still removes the container', async () => {
      dockerServiceStub.dockerContainerInspect.rejects(new Error('docker did not answer'));

      await appUninstaller.softUninstallApplication('testapp', 'fluxtestapp', app, null);

      sinon.assert.calledOnce(dockerServiceStub.appDockerRemove);
      expect(handed().filter(Boolean)).to.deep.equal([]);
    });

    it('offers no image when a hard uninstall could not remove the container', async () => {
      dockerServiceStub.appDockerRemove.rejects(new Error('(HTTP code 500) server error'));

      await appUninstaller.hardUninstallApplication('testapp', 'fluxtestapp', app, null);

      sinon.assert.notCalled(imageReaperStub.reclaimImages);
    });
  });

  // A redeploy stopped part way leaves its app with no container; the next soft
  // uninstall finds none to remove and goes on. The image that container ran is
  // not known, so it is left to the reaper's pass.
  describe('a soft uninstall of a container that is not there', () => {
    const goneError = () => Object.assign(new Error('(HTTP code 404) no such container'), { statusCode: 404 });
    const component = { name: 'web', repotag: 'repo/web:v1' };

    it('takes a component with no container as removed, with no image to hand over', async () => {
      dockerServiceStub.dockerContainerInspect.rejects(goneError());
      dockerServiceStub.appDockerRemove.rejects(goneError());

      await appUninstaller.softUninstallComponent('testapp', 'fluxweb_testapp', component, null);

      sinon.assert.calledOnce(imageReaperStub.reclaimImages);
      expect(imageReaperStub.reclaimImages.firstCall.args[0].filter(Boolean)).to.deep.equal([]);
    });

    it('takes an app with no container as removed, with no image to hand over', async () => {
      dockerServiceStub.dockerContainerInspect.rejects(goneError());
      dockerServiceStub.appDockerRemove.rejects(goneError());

      await appUninstaller.softUninstallApplication('testapp', 'fluxtestapp', { name: 'testapp', repotag: 'repo/app:v1' }, null);

      sinon.assert.calledOnce(imageReaperStub.reclaimImages);
      expect(imageReaperStub.reclaimImages.firstCall.args[0].filter(Boolean)).to.deep.equal([]);
    });

    const failure = (promise) => promise.then(() => null, (error) => error);

    it('fails a component uninstall whose remove fails for another reason', async () => {
      dockerServiceStub.appDockerRemove.rejects(new Error('(HTTP code 409) removal of container is already in progress'));

      const error = await failure(appUninstaller.softUninstallComponent('testapp', 'fluxweb_testapp', component, null));

      expect(error?.message).to.include('already in progress');
      sinon.assert.notCalled(imageReaperStub.reclaimImages);
    });

    it('fails an app uninstall whose remove fails for another reason', async () => {
      dockerServiceStub.appDockerRemove.rejects(new Error('(HTTP code 409) removal of container is already in progress'));

      const error = await failure(appUninstaller.softUninstallApplication('testapp', 'fluxtestapp', { name: 'testapp', repotag: 'repo/app:v1' }, null));

      expect(error?.message).to.include('already in progress');
      sinon.assert.notCalled(imageReaperStub.reclaimImages);
    });
  });

  // FluxOS records each container it takes down before it sends the removal, so
  // the reconciler never reads its own removal as tampering.
  describe('the record of a removal', () => {
    const component = { name: 'web', repotag: 'repo/web:v1' };
    const failure = (promise) => promise.then(() => null, (error) => error);

    it('records a soft uninstall\'s removal before sending it', async () => {
      await appUninstaller.softUninstallComponent('testapp', 'fluxweb_testapp', component, null);

      sinon.assert.calledOnceWithExactly(runtimeStateStub.setRemovedByFluxOs, 'fluxweb_testapp', true);
      sinon.assert.callOrder(runtimeStateStub.setRemovedByFluxOs, dockerServiceStub.appDockerRemove);
    });

    it('records a hard uninstall\'s removal before sending it', async () => {
      await appUninstaller.hardUninstallApplication('testapp', 'fluxtestapp', { name: 'testapp', repotag: 'repo/app:v1' }, null, null, true);

      sinon.assert.calledOnceWithExactly(runtimeStateStub.setRemovedByFluxOs, 'fluxtestapp', true);
      sinon.assert.callOrder(runtimeStateStub.setRemovedByFluxOs, dockerServiceStub.appDockerForceRemove);
    });

    it('sends no removal it could not record', async () => {
      runtimeStateStub.setRemovedByFluxOs.rejects(new Error('db unavailable'));

      const error = await failure(appUninstaller.softUninstallComponent('testapp', 'fluxweb_testapp', component, null));

      expect(error?.message).to.equal('db unavailable');
      sinon.assert.notCalled(dockerServiceStub.appDockerRemove);
    });

    it('keeps the record of a removal docker did not answer in time', async () => {
      const timedOut = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'AbortError', code: 'ABORT_ERR' });
      dockerServiceStub.appDockerRemove.rejects(timedOut);

      const error = await failure(appUninstaller.softUninstallComponent('testapp', 'fluxweb_testapp', component, null));

      expect(error).to.equal(timedOut);
      sinon.assert.calledOnceWithExactly(runtimeStateStub.setRemovedByFluxOs, 'fluxweb_testapp', true);
    });
  });

  describe('removeAppLocally tests', () => {
    it('should throw error if app name is not specified', async () => {
      const res = {
        write: sinon.stub(),
        end: sinon.stub(),
      };

      await appUninstaller.removeAppLocally(undefined, res);

      expect(res.write.called).to.be.true;
      expect(res.end.called).to.be.true;
    });

    it('should handle app not found case', async () => {
      const appUninstallerWithDb = proxyquire('../../ZelBack/src/services/appLifecycle/appUninstaller', {
        './imageReaper': { reclaimImages: sinon.stub().resolves({ removed: 0, kept: 0, deferred: 0 }) },
        '../appManagement/appPlacements': appPlacementsStub,
        config: configStub,
        '../verificationHelper': verificationHelperStub,
        '../messageHelper': messageHelperStub,
        '../utils/volumeService': { getVolumeFilePath: sinon.stub().resolves({ path: null, conclusive: true }), isPathMounted: sinon.stub().resolves(false), removeUnfinishedVolume: sinon.stub().resolves() },
        '../serviceHelper': {
          ensureString: sinon.stub().returnsArg(0),
          ensureNumber: sinon.stub().callsFake(Number),
          runCommand: sinon.stub().resolves({ error: null, stdout: '', stderr: '' }),
          ensureBoolean: sinon.stub().returnsArg(0),
          delay: sinon.stub().resolves(),
        },
        '../dbHelper': {
          databaseConnection: sinon.stub(),
          findOneInDatabase: sinon.stub().resolves(undefined),
          findInDatabase: sinon.stub().resolves([]),
          removeDocumentFromDatabase: sinon.stub().resolves(),
        },
        '../dockerService': {
          dockerContainerInspect: sinon.stub().resolves({ Image: 'sha256:ran' }),
          isContainerNotFound,
          appDockerStop: sinon.stub().resolves(),
          appDockerRemove: sinon.stub().resolves(),
          appDockerImageRemove: sinon.stub().resolves(),
          getAppIdentifier: sinon.stub().returns('testapp'),
          getBaseAppName: sinon.stub().returnsArg(0),
        },
        '../../lib/log': logStub,
        '../utils/appConstants': proxyquire('../../ZelBack/src/services/utils/appConstants', {
          config: configStub,
        }),
        './advancedWorkflows': {
          reindexGlobalAppsInformation: sinon.stub().resolves(),
          updateAppSpecsForRestoredNode: sinon.stub().resolves(),
          checkAndNotifyPeersOfRunningApps: sinon.stub().resolves(),
        },
        '../upnpService': {
        },
        '../fluxNetworkHelper': {
          closeConnection: sinon.stub().resolves(),
          deleteAppPortRules: sinon.stub().resolves({ failed: [], locked: false }),
          allowPort: sinon.stub().resolves(true),
        },
        '../fluxCommunicationMessagesSender': {
          broadcastMessageToOutgoing: sinon.stub().resolves(),
          broadcastMessageToIncoming: sinon.stub().resolves(),
        },
        '../appDatabase/registryManager': {
          availableApps: sinon.stub().resolves([]),
        },
        '../utils/enterpriseHelper': {
          checkAndDecryptAppSpecs: sinon.stub().returnsArg(0),
        },
        '../utils/appSpecHelpers': {
          specificationFormatter: sinon.stub().returnsArg(0),
        },
        '../appManagement/appInspector': {
          stopAppMonitoring: sinon.stub().resolves(),
        },
      });

      const res = {
        write: sinon.stub(),
        end: sinon.stub(),
      };
      const appName = 'FoldingAtHomeB';
      const force = true;

      await appUninstallerWithDb.removeAppLocally(appName, res, force);

      expect(res.write.called).to.be.true;
      expect(res.end.called).to.be.true;
    });

    it('stops a backup of the app and waits for its release before removing it', async () => {
      const appUninstallerWithDb = proxyquire('../../ZelBack/src/services/appLifecycle/appUninstaller', {
        './imageReaper': { reclaimImages: sinon.stub().resolves({ removed: 0, kept: 0, deferred: 0 }) },
        '../appManagement/appPlacements': appPlacementsStub,
        config: configStub,
        '../verificationHelper': verificationHelperStub,
        '../messageHelper': messageHelperStub,
        '../utils/volumeService': { getVolumeFilePath: sinon.stub().resolves({ path: null, conclusive: true }), isPathMounted: sinon.stub().resolves(false), removeUnfinishedVolume: sinon.stub().resolves() },
        '../serviceHelper': {
          ensureString: sinon.stub().returnsArg(0),
          ensureNumber: sinon.stub().callsFake(Number),
          runCommand: sinon.stub().resolves({ error: null, stdout: '', stderr: '' }),
          ensureBoolean: sinon.stub().returnsArg(0),
          delay: sinon.stub().resolves(),
        },
        '../dbHelper': {
          databaseConnection: sinon.stub(),
          findOneInDatabase: sinon.stub().resolves(undefined),
          findInDatabase: sinon.stub().resolves([]),
          removeDocumentFromDatabase: sinon.stub().resolves(),
        },
        '../dockerService': {
          dockerContainerInspect: sinon.stub().resolves({ Image: 'sha256:ran' }),
          isContainerNotFound,
          appDockerStop: sinon.stub().resolves(),
          appDockerRemove: sinon.stub().resolves(),
          appDockerImageRemove: sinon.stub().resolves(),
          getAppIdentifier: sinon.stub().returns('testapp'),
          getBaseAppName: sinon.stub().returnsArg(0),
        },
        '../../lib/log': logStub,
        '../utils/appConstants': proxyquire('../../ZelBack/src/services/utils/appConstants', {
          config: configStub,
        }),
        './advancedWorkflows': {
          reindexGlobalAppsInformation: sinon.stub().resolves(),
          updateAppSpecsForRestoredNode: sinon.stub().resolves(),
          checkAndNotifyPeersOfRunningApps: sinon.stub().resolves(),
        },
        '../upnpService': {
        },
        '../fluxNetworkHelper': {
          closeConnection: sinon.stub().resolves(),
          deleteAppPortRules: sinon.stub().resolves({ failed: [], locked: false }),
          allowPort: sinon.stub().resolves(true),
        },
        '../fluxCommunicationMessagesSender': {
          broadcastMessageToOutgoing: sinon.stub().resolves(),
          broadcastMessageToIncoming: sinon.stub().resolves(),
        },
        '../appDatabase/registryManager': {
          availableApps: sinon.stub().resolves([]),
        },
        '../utils/enterpriseHelper': {
          checkAndDecryptAppSpecs: sinon.stub().returnsArg(0),
        },
        '../utils/appSpecHelpers': {
          specificationFormatter: sinon.stub().returnsArg(0),
        },
        '../appManagement/appInspector': {
          stopAppMonitoring: sinon.stub().resolves(),
        },
      });

      const res = {
        write: sinon.stub(),
        end: sinon.stub(),
      };
      const appName = 'FoldingAtHomeB';
      const token = operationRegistry.acquire(appName, 'backup', 'test');
      const signal = operationRegistry.signalOf(appName, token);
      let removed = false;

      const removing = appUninstallerWithDb.removeAppLocally(appName, res, true).then((outcome) => { removed = true; return outcome; });
      // eslint-disable-next-line no-await-in-loop
      while (!removed && !signal.aborted) await new Promise((resolve) => { setImmediate(resolve); });
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(removed).to.equal(false);
      expect(signal.reason).to.be.instanceOf(operationRegistry.OperationPreemptedError);
      sinon.assert.calledWith(logStub.warn, `Stopping the backup of ${appName} for its removal`);
      operationRegistry.release(appName, token);

      await removing;
      expect(operationRegistry.isHeld(appName)).to.equal(false);
    });

    it('should remove app locally if app name is specified and app in DB', async () => {
      const appUninstallerWithDbApp = proxyquire('../../ZelBack/src/services/appLifecycle/appUninstaller', {
        './imageReaper': { reclaimImages: sinon.stub().resolves({ removed: 0, kept: 0, deferred: 0 }) },
        '../appManagement/appPlacements': appPlacementsStub,
        config: configStub,
        '../verificationHelper': verificationHelperStub,
        '../messageHelper': messageHelperStub,
        '../utils/volumeService': { getVolumeFilePath: sinon.stub().resolves({ path: null, conclusive: true }), isPathMounted: sinon.stub().resolves(false), removeUnfinishedVolume: sinon.stub().resolves() },
        '../serviceHelper': {
          ensureString: sinon.stub().returnsArg(0),
          ensureNumber: sinon.stub().callsFake(Number),
          runCommand: sinon.stub().resolves({ error: null, stdout: '', stderr: '' }),
          ensureBoolean: sinon.stub().returnsArg(0),
        },
        '../dbHelper': {
          databaseConnection: sinon.stub(),
          findOneInDatabase: sinon.stub().resolves({
            version: 2,
            name: 'testapp',
            description: 'testapp',
            repotag: 'yurinnick/testapp',
            owner: '1K6nyw2VjV6jEN1f1CkbKn9htWnYkQabbR',
            tiered: true,
            ports: [30000],
            containerPorts: [7396],
            domains: [''],
            cpu: 0.5,
            ram: 500,
            hdd: 5,
          }),
          findInDatabase: sinon.stub(),
        },
        '../dockerService': {
          dockerContainerInspect: sinon.stub().resolves({ Image: 'sha256:ran' }),
          isContainerNotFound,
          appDockerStop: sinon.stub().resolves(),
          appDockerRemove: sinon.stub().resolves(),
          getAppIdentifier: sinon.stub().returns('testapp'),
          getBaseAppName: sinon.stub().returnsArg(0),
        },
        '../../lib/log': logStub,
        '../utils/appConstants': proxyquire('../../ZelBack/src/services/utils/appConstants', {
          config: configStub,
        }),
        './advancedWorkflows': {
          reindexGlobalAppsInformation: sinon.stub().resolves(),
          updateAppSpecsForRestoredNode: sinon.stub().resolves(),
          checkAndNotifyPeersOfRunningApps: sinon.stub().resolves(),
        },
        '../upnpService': {
        },
        '../fluxNetworkHelper': {
          closeConnection: sinon.stub().resolves(),
          deleteAppPortRules: sinon.stub().resolves({ failed: [], locked: false }),
          allowPort: sinon.stub().resolves(true),
        },
        '../fluxCommunicationMessagesSender': {
          broadcastMessageToOutgoing: sinon.stub().resolves(),
          broadcastMessageToIncoming: sinon.stub().resolves(),
        },
        '../appDatabase/registryManager': {
          availableApps: sinon.stub().resolves([]),
        },
        '../utils/enterpriseHelper': {
          checkAndDecryptAppSpecs: sinon.stub().returnsArg(0),
        },
        '../utils/appSpecHelpers': {
          specificationFormatter: sinon.stub().returnsArg(0),
        },
        '../appManagement/appInspector': {
          stopAppMonitoring: sinon.stub().resolves(),
        },
      });

      const res = {
        write: sinon.stub(),
        end: sinon.stub(),
      };
      const appName = 'testapp';
      const force = true;

      await appUninstallerWithDbApp.removeAppLocally(appName, res, force);

      expect(res.write.called).to.be.true;
      expect(res.end.called).to.be.true;
    });
  });

  describe('component-removed seam (controller-state cleanup)', () => {
    // Contract: when a component is removed locally, ALL its node-local controller
    // state dies with it - the durable runtime state (appsRuntimeState.remove,
    // already wired) AND the reconciler's in-memory controllerDesired verdict.
    // The verdict clear flows through a callback seam (setOnComponentRemoved,
    // wired in serviceManager) because appReconciler already requires
    // appUninstaller - a back-require would capture a stale partial export.
    // The seam fires over exactly the identifier list the uninstaller computes:
    // after successful teardown only (failed removals clear nothing), on forced
    // and unforced paths alike.
    let runtimeStateStub;
    let appSliceStub;
    let swapPoolStub;

    function buildUninstaller(spec, constantOverrides = {}, dbOverrides = {}) {
      runtimeStateStub = {
        remove: sinon.stub().resolves(),
        setRemovedByFluxOs: sinon.stub().resolves(),
        setVolumeImageRemovedByFluxOs: sinon.stub().resolves(),
      };
      appSliceStub = { release: sinon.stub().resolves() };
      swapPoolStub = { reconcile: sinon.stub().resolves() };
      // The REAL departing tracker, taken fresh per test rather than
      // reimplemented here: a fake that counts differently from the module
      // would pass this suite over the defect the counting exists to prevent.
      // proxyquire restores the require cache after loading, so the fresh copy
      // is this suite's alone - evicting the entry instead would hand another
      // object to every module loaded after it, and globalState is a singleton
      // whose flags decide whether an operation may start at all.
      const {
        departingApps, unconfirmedApps, keptApps, announceCycle: realAnnounceCycle,
      } = proxyquire('../../ZelBack/src/services/utils/globalState', {});
      announceCycle = realAnnounceCycle;
      getLocalSocketAddressStub = sinon.stub().resolves(null);
      signStub = sinon.stub().callsFake(async (data) => signedOf(data));
      sendToAllStub = sinon.stub().resolves();
      messageStoreStub = {
        APP_STATE_EVENT_TYPES: { APPREMOVED: 'appremoved' },
        storeAppStateEvent: sinon.stub().resolves(),
        storeAppRemovedMessage: sinon.stub().resolves(true),
      };
      canSendMessagesStub = sinon.stub().returns(true);
      globalStateStub = {
        departingApps,
        unconfirmedApps,
        keptApps,
        announceCycle,
        runningAppsCache: new Set(),
        receiveOnlySyncthingAppsCache: new Map(),
        seedMarks: new Map(),
      };
      return proxyquire('../../ZelBack/src/services/appLifecycle/appUninstaller', {
        // A node's crontab with no jobs.
        crontab: { load: (callback) => callback(null, { jobs: () => [], remove: () => {}, save: (done) => done?.() }) },
        './appSwapPoolService': swapPoolStub,
        './imageReaper': { reclaimImages: sinon.stub().resolves({ removed: 0, kept: 0, deferred: 0 }) },
        '../appManagement/appPlacements': appPlacementsStub,
        '../utils/globalState': globalStateStub,
        // runs the step again after a moment until it succeeds, as the real one does after its wait
        '../utils/untilSucceeds': {
          BOOT_STEP_RETRY_MS: 15000,
          untilSucceeds: async (what, step) => {
            for (;;) {
              try {
                return await step(); // eslint-disable-line no-await-in-loop
              } catch {
                await new Promise((resolve) => { setTimeout(resolve, 10); }); // eslint-disable-line no-await-in-loop
              }
            }
          },
        },
        config: configStub,
        '../verificationHelper': verificationHelperStub,
        '../messageHelper': messageHelperStub,
        '../utils/volumeService': { getVolumeFilePath: sinon.stub().resolves({ path: null, conclusive: true }), isPathMounted: sinon.stub().resolves(false), removeUnfinishedVolume: sinon.stub().resolves() },
        '../serviceHelper': {
          ensureString: sinon.stub().returnsArg(0),
          runCommand: sinon.stub().resolves({ error: null, stdout: '', stderr: '' }),
          ensureBoolean: sinon.stub().returnsArg(0),
          ensureNumber: sinon.stub().returnsArg(0),
          delay: sinon.stub().resolves(),
        },
        '../dbHelper': {
          databaseConnection: sinon.stub().returns({ db: sinon.stub().returns({}) }),
          findOneInDatabase: sinon.stub().resolves(spec),
          findInDatabase: sinon.stub().resolves([]),
          findOneAndDeleteInDatabase: sinon.stub().resolves(),
          ...dbOverrides,
        },
        '../dockerService': {
          dockerContainerInspect: sinon.stub().resolves({ Image: 'sha256:ran' }),
          isContainerNotFound,
          appDockerKill: sinon.stub().resolves(),
          appDockerStop: sinon.stub().resolves(),
          appDockerRemove: sinon.stub().resolves(),
          appDockerForceRemove: sinon.stub().resolves(),
          appDockerImageRemove: sinon.stub().resolves(),
          getAppIdentifier: sinon.stub().callsFake((id) => `flux${id}`),
          getBaseAppName: sinon.stub().callsFake((id) => id),
          removeFluxAppDockerNetwork: sinon.stub().resolves(),
          forceRemoveFluxAppDockerNetwork: sinon.stub().resolves(),
        },
        '../../lib/log': logStub,
        '../utils/appConstants': {
          // Spread from the real module, so only the named value differs and every
          // other constant stays whatever the module actually computes.
          ...proxyquire('../../ZelBack/src/services/utils/appConstants', { config: configStub }),
          ...constantOverrides,
        },
        './advancedWorkflows': {
          reindexGlobalAppsInformation: sinon.stub().resolves(),
          updateAppSpecsForRestoredNode: sinon.stub().resolves(),
          checkAndNotifyPeersOfRunningApps: sinon.stub().resolves(),
          stopSyncthingApp: sinon.stub().resolves(),
        },
        '../upnpService': {
          isUPNP: sinon.stub().returns(false),
        },
        '../fluxNetworkHelper': {
          closeConnection: sinon.stub().resolves(),
          deleteAppPortRules: sinon.stub().resolves({ failed: [], locked: false }),
          allowPort: sinon.stub().resolves(true),
          deleteAllowPortRule: sinon.stub().resolves(true),
          getLocalSocketAddress: getLocalSocketAddressStub,
        },
        '../fluxCommunicationMessagesSender': {
          broadcastMessageToOutgoing: sinon.stub().resolves(),
          broadcastMessageToIncoming: sinon.stub().resolves(),
          signBroadcast: signStub,
          sendToAll: sendToAllStub,
        },
        '../appMessaging/messageStore': messageStoreStub,
        '../nodeConfirmationService': { canSendMessages: canSendMessagesStub },
        '../appDatabase/registryManager': {
          availableApps: sinon.stub().resolves([]),
        },
        '../utils/enterpriseHelper': {
          checkAndDecryptAppSpecs: sinon.stub().returnsArg(0),
        },
        '../utils/appSpecHelpers': {
          specificationFormatter: sinon.stub().returnsArg(0),
        },
        '../appManagement/appInspector': {
          stopAppMonitoring: sinon.stub().resolves(),
        },
        '../appManagement/appsRuntimeState': runtimeStateStub,
        './appSlice': appSliceStub,
      });
    }

    const v2Spec = {
      version: 2,
      name: 'testapp',
      repotag: 'test/app',
      ports: [30000],
      containerPorts: [7396],
      domains: [''],
      cpu: 0.5,
      ram: 500,
      hdd: 5,
    };

    const composedSpec = {
      version: 6,
      name: 'testapp',
      compose: [
        {
          name: 'comp1', repotag: 'test/one', ports: [30001], containerPorts: [3001], domains: [''], cpu: 0.5, ram: 500, hdd: 5,
        },
        {
          name: 'comp2', repotag: 'test/two', ports: [30002], containerPorts: [3002], domains: [''], cpu: 0.5, ram: 500, hdd: 5,
        },
      ],
    };

    const res = null; // exercised without a response stream

    it('reconciles the swap pool once the app\'s row is deleted', async () => {
      const deleteRow = sinon.stub().resolves();
      const uninstaller = buildUninstaller(composedSpec, {}, { findOneAndDeleteInDatabase: deleteRow });

      await uninstaller.removeAppLocally('testapp', res, true);

      sinon.assert.calledOnce(deleteRow);
      sinon.assert.calledOnce(swapPoolStub.reconcile);
      sinon.assert.callOrder(deleteRow, swapPoolStub.reconcile);
    });

    describe('a cleanup step that fails after the containers are gone', () => {
      // The app is part removed: it is held as departing - never started, never
      // announced - and its removal runs again until it finishes, which tells the network.
      const settle = async (done) => {
        for (let i = 0; i < 200 && !done(); i += 1) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => { setTimeout(resolve, 10); });
        }
      };

      it('fails the removal, holds the app, and finishes the removal once the row can be deleted', async () => {
        const deleteRow = sinon.stub().resolves();
        deleteRow.onFirstCall().rejects(new Error('connection timed out'));
        let heldWhileFinishing = null;
        deleteRow.onSecondCall().callsFake(async () => {
          heldWhileFinishing = globalStateStub.departingApps.has('testapp');
        });
        const uninstaller = buildUninstaller(v2Spec, {}, { findOneAndDeleteInDatabase: deleteRow });

        const outcome = await uninstaller.removeAppLocally('testapp', res, true);
        await settle(() => !globalStateStub.departingApps.has('testapp') && deleteRow.calledTwice);

        expect(outcome).to.equal('failed');
        expect(heldWhileFinishing, 'the part-removed app was not held while its removal was run again').to.be.true;
        sinon.assert.calledTwice(deleteRow);
        expect(globalStateStub.departingApps.has('testapp'), 'the hold outlived the removal').to.be.false;
        sinon.assert.calledOnce(getLocalSocketAddressStub);
      });

      // A hard redeploy tells the network once its reinstall fails, and the cleanup
      // that stopped part way is finished afterwards: that message is the one sent.
      it('finishes a removal without telling the network again when it was told meanwhile', async () => {
        const deleteRow = sinon.stub().resolves();
        deleteRow.onFirstCall().rejects(new Error('connection timed out'));
        const uninstaller = buildUninstaller(v2Spec, {}, { findOneAndDeleteInDatabase: deleteRow });
        getLocalSocketAddressStub.resolves('10.0.0.1:16127');

        await uninstaller.removeAppLocally('testapp', res, true);
        await uninstaller.announceRemoval('testapp');
        await settle(() => deleteRow.calledTwice && !globalStateStub.departingApps.has('testapp'));

        sinon.assert.calledTwice(deleteRow);
        sinon.assert.calledOnce(signStub);
      });

      it('holds its app as a removal while it runs, and not once it ends', async () => {
        let holderWhileRemoving = null;
        const deleteRow = sinon.stub().callsFake(async () => { holderWhileRemoving = operationRegistry.get('testapp'); });
        const uninstaller = buildUninstaller(v2Spec, {}, { findOneAndDeleteInDatabase: deleteRow });

        await uninstaller.removeAppLocally('testapp', res, true);

        expect(holderWhileRemoving, 'the removal ran without holding its app').to.deep.include({ type: 'remove' });
        expect(operationRegistry.isHeld('testapp'), 'the hold outlived the removal').to.equal(false);
      });

      // A caller with no one watching does not wait behind another operation: the
      // removal stays sent and runs once the app is free.
      it('answers pending while another operation holds the app, and removes it once the app is free', async () => {
        const deleteRow = sinon.stub().resolves();
        const uninstaller = buildUninstaller(v2Spec, {}, { findOneAndDeleteInDatabase: deleteRow });
        const token = operationRegistry.acquire('testapp', 'backup', 'test');

        const outcome = await uninstaller.removeAppLocally('testapp', null, true, false, false);

        expect(outcome).to.equal('pending');
        sinon.assert.notCalled(deleteRow);
        operationRegistry.release('testapp', token);
        await settle(() => deleteRow.calledOnce && !operationRegistry.isHeld('testapp'));
        sinon.assert.calledOnce(deleteRow);
      });

      it('joins a second removal sent while the first waits: one removal runs', async () => {
        const deleteRow = sinon.stub().resolves();
        const uninstaller = buildUninstaller(v2Spec, {}, { findOneAndDeleteInDatabase: deleteRow });
        const token = operationRegistry.acquire('testapp', 'backup', 'test');

        const first = await uninstaller.removeAppLocally('testapp', null, true, false, false);
        const second = await uninstaller.removeAppLocally('testapp', null, true, false, false);

        expect([first, second]).to.deep.equal(['pending', 'pending']);
        operationRegistry.release('testapp', token);
        await settle(() => deleteRow.calledOnce && !operationRegistry.isHeld('testapp'));
        sinon.assert.calledOnce(deleteRow);
      });

      it('tells the network for a removal that stopped waiting, when the removal it joined did not', async () => {
        const deleteRow = sinon.stub().resolves();
        const uninstaller = buildUninstaller(v2Spec, {}, { findOneAndDeleteInDatabase: deleteRow });
        getLocalSocketAddressStub.resolves('10.0.0.1:16127');
        const token = operationRegistry.acquire('testapp', 'backup', 'test');

        await uninstaller.removeAppLocally('testapp', null, true, false, false);
        await uninstaller.removeAppLocally('testapp', null, true, false, true);
        operationRegistry.release('testapp', token);
        await settle(() => signStub.called);

        sinon.assert.calledOnce(deleteRow);
        sinon.assert.calledOnce(signStub);
      });

      it('waits for the outcome when the removal streams to a caller', async () => {
        const deleteRow = sinon.stub().resolves();
        const uninstaller = buildUninstaller(v2Spec, {}, { findOneAndDeleteInDatabase: deleteRow });
        const token = operationRegistry.acquire('testapp', 'backup', 'test');

        const stream = { write: sinon.stub(), flush: sinon.stub(), end: sinon.stub() };
        const removal = uninstaller.removeAppLocally('testapp', stream, true);
        await new Promise((resolve) => { setImmediate(resolve); });
        operationRegistry.release('testapp', token);

        expect(await removal).to.equal('removed');
      });

      it('runs one removal for two removals of the app asked at once, and answers both with its outcome', async () => {
        const deleteRow = sinon.stub().resolves();
        const uninstaller = buildUninstaller(v2Spec, {}, { findOneAndDeleteInDatabase: deleteRow });

        const outcomes = await Promise.all([
          uninstaller.removeAppLocally('testapp', res, true),
          uninstaller.removeAppLocally('testapp', res, true),
        ]);

        expect(outcomes).to.deep.equal(['removed', 'removed']);
        sinon.assert.calledOnce(deleteRow);
      });

      it('tells the network for a removal that joins one that does not', async () => {
        const uninstaller = buildUninstaller(v2Spec);
        getLocalSocketAddressStub.resolves('10.0.0.1:16127');

        await Promise.all([
          uninstaller.removeAppLocally('testapp', res, true, false, false),
          uninstaller.removeAppLocally('testapp', res, true, false, true),
        ]);

        sinon.assert.calledOnce(signStub);
      });

      it('a canary: a removal joining one that tells the network does not tell it again', async () => {
        const uninstaller = buildUninstaller(v2Spec);
        getLocalSocketAddressStub.resolves('10.0.0.1:16127');

        await Promise.all([
          uninstaller.removeAppLocally('testapp', res, true, false, true),
          uninstaller.removeAppLocally('testapp', res, true, false, true),
        ]);

        sinon.assert.calledOnce(signStub);
      });

      it('a canary: the same removal told nothing meanwhile tells the network once it finishes', async () => {
        const deleteRow = sinon.stub().resolves();
        deleteRow.onFirstCall().rejects(new Error('connection timed out'));
        const uninstaller = buildUninstaller(v2Spec, {}, { findOneAndDeleteInDatabase: deleteRow });
        getLocalSocketAddressStub.resolves('10.0.0.1:16127');

        await uninstaller.removeAppLocally('testapp', res, true);
        await settle(() => deleteRow.calledTwice && !globalStateStub.departingApps.has('testapp'));

        sinon.assert.calledOnce(signStub);
      });

      it('holds an app the network was already told of, and does not tell it twice', async () => {
        const deleteRow = sinon.stub().resolves();
        deleteRow.onFirstCall().rejects(new Error('connection timed out'));
        let heldWhileFinishing = null;
        deleteRow.onSecondCall().callsFake(async () => {
          heldWhileFinishing = globalStateStub.departingApps.has('testapp');
        });
        const uninstaller = buildUninstaller(v2Spec, {}, { findOneAndDeleteInDatabase: deleteRow });

        await uninstaller.removeAppLocally('testapp', res, true, true, true);
        await settle(() => !globalStateStub.departingApps.has('testapp') && deleteRow.calledTwice);

        expect(heldWhileFinishing, 'the part-removed app was not held while its removal was run again').to.be.true;
        sinon.assert.calledOnce(getLocalSocketAddressStub);
      });

      it('removes the whole app when the removal of one of its components stops part way', async () => {
        let heldWhileFinishing = null;
        const deleteRow = sinon.stub().callsFake(async () => {
          heldWhileFinishing = globalStateStub.departingApps.has('testapp');
        });
        const uninstaller = buildUninstaller(composedSpec, {}, { findOneAndDeleteInDatabase: deleteRow });
        runtimeStateStub.remove.onFirstCall().rejects(new Error('connection timed out'));

        const outcome = await uninstaller.removeAppLocally('comp1_testapp', res, true);
        await settle(() => deleteRow.called && !globalStateStub.departingApps.has('testapp'));

        expect(outcome).to.equal('failed');
        sinon.assert.calledOnce(deleteRow);
        expect(heldWhileFinishing, 'the app was not held while it was removed whole').to.be.true;
      });

      it('fails the removal, before the row, when the runtime state cannot be removed, and finishes it', async () => {
        const deleteRow = sinon.stub().resolves();
        const uninstaller = buildUninstaller(v2Spec, {}, { findOneAndDeleteInDatabase: deleteRow });
        runtimeStateStub.remove.onFirstCall().rejects(new Error('connection timed out'));

        const outcome = await uninstaller.removeAppLocally('testapp', res, true);
        expect(outcome).to.equal('failed');
        await settle(() => deleteRow.called);

        sinon.assert.calledOnce(deleteRow);
      });

      it('runs one removal again for an app however often it is handed over', async () => {
        let finishRow;
        const deleteRow = sinon.stub().resolves();
        deleteRow.onFirstCall().rejects(new Error('connection timed out'));
        deleteRow.onSecondCall().returns(new Promise((resolve) => { finishRow = resolve; }));
        const uninstaller = buildUninstaller(v2Spec, {}, { findOneAndDeleteInDatabase: deleteRow });

        await uninstaller.removeAppLocally('testapp', res, true);
        await settle(() => deleteRow.calledTwice);
        uninstaller.finishRemoval('testapp', true, true);
        finishRow();
        await settle(() => !globalStateStub.departingApps.has('testapp'));
        // time for a second run, had one been started, to reach the row
        await new Promise((resolve) => { setTimeout(resolve, 100); });

        sinon.assert.calledTwice(deleteRow);
      });
    });

    it('takes a forced removal\'s spec from the app\'s newest stored message, read by its name', async () => {
      const messages = sinon.stub().resolves([{ height: 900, appSpecifications: v2Spec }]);
      const uninstaller = buildUninstaller(null, {}, { findInDatabase: messages });
      const onRemoved = sinon.stub();
      uninstaller.setOnComponentRemoved(onRemoved);

      await uninstaller.removeAppLocally('testapp', res, true);

      sinon.assert.calledWithExactly(
        messages,
        sinon.match.any,
        'appsMessages',
        { 'appSpecifications.name': 'testapp' },
        { projection: { _id: 0 }, sort: { height: -1, timestamp: -1 }, limit: 1 },
      );
      sinon.assert.calledOnceWithExactly(onRemoved, 'testapp');
    });

    it('notifies the seam with the bare name for a v1-3 app', async () => {
      const uninstaller = buildUninstaller(v2Spec);
      const onRemoved = sinon.stub();
      uninstaller.setOnComponentRemoved(onRemoved);

      await uninstaller.removeAppLocally('testapp', res, true);

      sinon.assert.calledOnceWithExactly(onRemoved, 'testapp');
    });

    it('notifies the seam once per component for a whole composed app', async () => {
      const uninstaller = buildUninstaller(composedSpec);
      const onRemoved = sinon.stub();
      uninstaller.setOnComponentRemoved(onRemoved);

      await uninstaller.removeAppLocally('testapp', res, true);

      sinon.assert.calledTwice(onRemoved);
      sinon.assert.calledWithExactly(onRemoved, 'comp1_testapp');
      sinon.assert.calledWithExactly(onRemoved, 'comp2_testapp');
    });

    it('releases the app\'s slice once the whole app is torn down', async () => {
      const uninstaller = buildUninstaller(composedSpec);

      await uninstaller.removeAppLocally('testapp', res, true);

      sinon.assert.calledOnceWithExactly(appSliceStub.release, 'testapp');
    });

    it('keeps the app\'s slice when one component is removed', async () => {
      const uninstaller = buildUninstaller(composedSpec);
      const onRemoved = sinon.stub();
      uninstaller.setOnComponentRemoved(onRemoved);

      await uninstaller.removeAppLocally('comp1_testapp', res, true);

      // the canary: the component was torn down
      sinon.assert.calledOnceWithExactly(onRemoved, 'comp1_testapp');
      sinon.assert.notCalled(appSliceStub.release);
    });

    it('scopes the seam to the one component on a component-scoped removal', async () => {
      const uninstaller = buildUninstaller(composedSpec);
      const onRemoved = sinon.stub();
      uninstaller.setOnComponentRemoved(onRemoved);

      await uninstaller.removeAppLocally('comp1_testapp', res, true);

      sinon.assert.calledOnceWithExactly(onRemoved, 'comp1_testapp');
    });

    // Peers rank which copy seeds on what each node claims to hold, and a claim
    // kept past the removal offers a volume this node no longer has - outranking
    // a node that still holds the app, and seeding an empty folder in its place.
    it('drops the published holding when the data is deleted', async () => {
      const uninstaller = buildUninstaller(composedSpec);
      // Keyed by the app IDENTIFIER, which is what the folder id and the cleanup
      // both use - not the component name the removal is asked for.
      folderStateMap.set('fluxcomp1_testapp', { state: 'measured', bytes: 5821604997, newestModified: 200 });
      folderStateMap.set('otherapp', { state: 'measured', bytes: 4096, newestModified: 100 });
      globalStateStub.seedMarks.set('fluxcomp1_testapp', { stage: 'intent', bytes: 5821604997, newestModified: 200 });
      globalStateStub.seedMarks.set('otherapp', { stage: 'intent', bytes: 4096, newestModified: 100 });

      await uninstaller.removeAppLocally('comp1_testapp', res, true);

      expect(folderStateMap.has('fluxcomp1_testapp'), 'a removed app still claims to hold its data').to.equal(false);
      expect(globalStateStub.seedMarks.has('fluxcomp1_testapp'), 'a removed app still offers to seed').to.equal(false);
      expect(globalStateStub.seedMarks.has('otherapp')).to.equal(true);
      // Scoped to what was removed - a component-scoped removal is not a clear of
      // everything this node has answered for.
      expect(folderStateMap.has('otherapp')).to.equal(true);
    });

    it('pairs the seam with the durable runtime-state clear (same identifiers)', async () => {
      const uninstaller = buildUninstaller(composedSpec);
      const onRemoved = sinon.stub();
      uninstaller.setOnComponentRemoved(onRemoved);

      await uninstaller.removeAppLocally('testapp', res, true);

      expect(runtimeStateStub.remove.args.map((a) => a[0])).to.deep.equal(onRemoved.args.map((a) => a[0]));
    });

    // The record follows the app's volume: a removal that deletes the volume
    // deletes it, and one that keeps the volume keeps it.
    describe('the placement record', () => {
      it('goes with the app\'s volume', async () => {
        const uninstaller = buildUninstaller(composedSpec);

        const outcome = await uninstaller.removeAppLocally('testapp', res, true, false, true);

        expect(outcome).to.equal(RemovalOutcome.REMOVED);
        sinon.assert.calledOnceWithExactly(appPlacementsStub.removePlacement, 'testapp');
      });

      it('a record that cannot be deleted leaves the removal standing', async () => {
        const uninstaller = buildUninstaller(composedSpec);
        appPlacementsStub.removePlacement.rejects(new Error('mongo went away'));

        const outcome = await uninstaller.removeAppLocally('testapp', res, true, false, true);

        expect(outcome).to.equal(RemovalOutcome.REMOVED);
        expect(logStub.warn.calledWithMatch(/placement record of testapp was not removed: mongo went away/)).to.equal(true);
      });

      it('stays when one component is removed and the app with it is not', async () => {
        const uninstaller = buildUninstaller(composedSpec);

        await uninstaller.removeAppLocally('comp1_testapp', res, true);

        sinon.assert.notCalled(appPlacementsStub.removePlacement);
      });
    });

    it('completes removal when no seam callback is registered', async () => {
      const uninstaller = buildUninstaller(v2Spec);

      await uninstaller.removeAppLocally('testapp', res, true);

      sinon.assert.calledOnceWithExactly(runtimeStateStub.remove, 'testapp');
      sinon.assert.notCalled(logStub.error);
    });

    // Boot holds an app whose location record it could not read until a check
    // decides it, and an app it kept until its record lapses. An uninstall ends
    // either hold, and an install of the same name afterwards is another app.
    describe('the boot hold', () => {
      it('ends when the app is uninstalled', async () => {
        const uninstaller = buildUninstaller(v2Spec);
        globalStateStub.unconfirmedApps.set('testapp', Symbol('testapp'));

        await uninstaller.removeAppLocally('testapp', res, true, true, false);

        expect(
          globalStateStub.unconfirmedApps.has('testapp'),
          'still held after its uninstall, so boot\'s check would decide an install that came after it',
        ).to.be.false;
      });

      it('ends the hold of an app boot kept when the app is uninstalled', async () => {
        const uninstaller = buildUninstaller(v2Spec);
        globalStateStub.keptApps.set('testapp', Symbol('testapp'));

        await uninstaller.removeAppLocally('testapp', res, true, true, false);

        expect(
          globalStateStub.keptApps.has('testapp'),
          'still kept after its uninstall, so its lapse would remove an install that came after it',
        ).to.be.false;
      });

      it('holds the app while its teardown runs', async () => {
        const uninstaller = buildUninstaller(v2Spec);
        globalStateStub.unconfirmedApps.set('testapp', Symbol('testapp'));
        let heldDuring = null;
        uninstaller.setOnComponentRemoved(() => {
          heldDuring = globalStateStub.unconfirmedApps.has('testapp');
        });

        await uninstaller.removeAppLocally('testapp', res, true, true, false);

        expect(heldDuring, 'released part way through its teardown, so it could be started or announced').to.be.true;
      });

    });

    // A node stops claiming an app when it decides to hand it back, not when the
    // container happens to die. The app stays installed until the removal ends, so
    // without the mark the announcement built in that window re-creates the
    // location row the removal message had just cleared.
    describe('the departing mark', () => {
      it('marks the app while a broadcast removal runs, and clears it when the removal ends', async () => {
        const uninstaller = buildUninstaller(v2Spec);
        let markedDuring = null;
        uninstaller.setOnComponentRemoved(() => {
          markedDuring = globalStateStub.departingApps.has('testapp');
        });

        await uninstaller.removeAppLocally('testapp', res, true, true, true);

        expect(markedDuring, 'still claimed the app while removing it').to.be.true;
        expect(globalStateStub.departingApps.has('testapp'), 'left the mark behind, silencing the app for good').to.be.false;
      });

      // A holder that counts this copy while its volume is being deleted could hand
      // its own back beside it.
      it('tells the network before it tears the app down', async () => {
        const uninstaller = buildUninstaller(v2Spec);
        getLocalSocketAddressStub.resolves('10.0.0.1:16127');
        let toldBeforeGone = null;
        uninstaller.setOnComponentRemoved(() => {
          toldBeforeGone = signStub.called;
        });

        await uninstaller.removeAppLocally('testapp', res, true, true, true);

        expect(toldBeforeGone, 'told the network only once the app was gone').to.be.true;
        sinon.assert.calledOnce(signStub);
      });

      it('does not mark a removal the network is never told about', async () => {
        const uninstaller = buildUninstaller(v2Spec);
        let markedDuring = null;
        uninstaller.setOnComponentRemoved(() => {
          markedDuring = globalStateStub.departingApps.has('testapp');
        });

        await uninstaller.removeAppLocally('testapp', res, true, true, false);

        expect(
          markedDuring,
          'a redeploy keeps announcing - stop, and its row lapses and the app is placed a second time',
        ).to.be.false;
      });

      it('releases only the mark this call took, so a refused duplicate cannot unmark a live removal', async () => {
        const uninstaller = buildUninstaller(v2Spec);
        globalStateStub.departingApps.enter('testapp');
        await uninstaller.removeAppLocally('testapp', res, false, true, true);

        expect(
          globalStateStub.departingApps.has('testapp'),
          'unmarked an app whose real removal is still running',
        ).to.be.true;
      });

      // WHAT A REMOVAL ANSWERS IS A CONTRACT, and the sweep is the caller that acts on
      // it: "refused" read as "removed" leaves a blocked application running, and "not
      // here" read as "it failed" asks again forever about an application that is gone.
      describe('what the removal answers', () => {
        it('answers REMOVED when it removed the app', async () => {
          const uninstaller = buildUninstaller(v2Spec);

          const outcome = await uninstaller.removeAppLocally('testapp', res, true, true, true);

          expect(outcome).to.equal(RemovalOutcome.REMOVED);
        });

        it('answers NOT_INSTALLED when the node holds no specification for it', async () => {
          const uninstaller = buildUninstaller(null);

          const outcome = await uninstaller.removeAppLocally('testapp', res, false, true, true);

          expect(outcome).to.equal(RemovalOutcome.NOT_INSTALLED);
        });

        it('answers NOT_INSTALLED when a forced removal can find it nowhere', async () => {
          const uninstaller = buildUninstaller(null);

          const outcome = await uninstaller.removeAppLocally('testapp', res, true, true, true);

          expect(outcome).to.equal(RemovalOutcome.NOT_INSTALLED);
        });

        // The other side of that branch: anything else the removal threw leaves the
        // application possibly still here, whole or in part.
        it('answers FAILED when the removal threw for any other reason', async () => {
          const uninstaller = buildUninstaller(v2Spec);

          const outcome = await uninstaller.removeAppLocally(undefined, res, true, true, true);

          expect(outcome).to.equal(RemovalOutcome.FAILED);
        });
      });

      // The announcement and a broadcast removal must not cross. A cycle that took
      // its list before this removal marked the app still names it, so the removal
      // waits for that cycle to send - the claim lands first and this clears it.
      it('does not announce a removal while an announcement cycle is still sending', async () => {
        const uninstaller = buildUninstaller(v2Spec);
        await announceCycle.enable();

        const removal = uninstaller.removeAppLocally('testapp', res, true, true, true);
        const raced = await Promise.race([
          removal.then(() => 'announced'),
          new Promise((resolve) => { setTimeout(() => resolve('waiting'), 100); }),
        ]);
        expect(raced, 'announced the removal over the top of a cycle already sending').to.equal('waiting');
        expect(
          getLocalSocketAddressStub.called,
          'built the removal message before the cycle had sent',
        ).to.be.false;

        announceCycle.disable();
        await removal;
        // The canary: without this the assertion above passes for a removal that
        // never got as far as the wait.
        expect(getLocalSocketAddressStub.called, 'the removal never reached its broadcast').to.be.true;
      });

      it('tells the network nothing while peers would not accept this node\'s messages', async () => {
        const uninstaller = buildUninstaller(v2Spec);
        getLocalSocketAddressStub.resolves('10.0.0.1:16127');
        canSendMessagesStub.returns(false);

        await uninstaller.removeAppLocally('testapp', res, true, true, true);

        sinon.assert.called(canSendMessagesStub);
        sinon.assert.notCalled(signStub);
      });

      describe('a removal peers would not accept now', () => {
        const ADDRESS = '10.0.0.1:16127';
        let updateOneStub;
        const rowsHere = (rows) => sinon.stub().callsFake(async (database, collection) => (collection === 'appsLocations' ? rows : []));

        // the node at ADDRESS, and peers not accepting its messages; set once the
        // uninstaller is built, which makes these stubs afresh
        const cannotSend = (uninstaller) => {
          getLocalSocketAddressStub.resolves(ADDRESS);
          canSendMessagesStub.returns(false);
          return uninstaller;
        };

        beforeEach(() => {
          configStub.database.local = { database: 'local', collections: { unannouncedRemovals: 'unannouncedRemovals' } };
          updateOneStub = sinon.stub().resolves();
        });

        afterEach(() => {
          delete configStub.database.local;
        });

        it('is kept until this node\'s own row of the app expires', async () => {
          const expireAt = new Date(Date.now() + 600000);
          const uninstaller = cannotSend(buildUninstaller(v2Spec, {}, { findInDatabase: rowsHere([{ expireAt }]), updateOneInDatabase: updateOneStub }));

          await uninstaller.removeAppLocally('testapp', res, true, true, true);

          sinon.assert.called(canSendMessagesStub);
          sinon.assert.notCalled(signStub);
          const keeps = updateOneStub.getCalls().filter((call) => call.args[1] === 'unannouncedRemovals');
          expect(keeps.map((call) => call.args.slice(2))).to.deep.equal([[{ appName: 'testapp' }, { $set: { appName: 'testapp' }, $max: { expireAt } }, { upsert: true }]]);
        });

        it('is not kept when no unexpired row of the app is left on this node to cancel', async () => {
          const findStub = rowsHere([{ expireAt: new Date(Date.now() - 1000) }]);
          const uninstaller = cannotSend(buildUninstaller(v2Spec, {}, { findInDatabase: findStub, updateOneInDatabase: updateOneStub }));

          await uninstaller.removeAppLocally('testapp', res, true, true, true);

          // the canary: the row of the app on this node was read
          sinon.assert.calledWithMatch(findStub, sinon.match.any, 'appsLocations', { name: 'testapp', ip: ADDRESS });
          expect(updateOneStub.getCalls().filter((call) => call.args[1] === 'unannouncedRemovals')).to.have.length(0);
          sinon.assert.notCalled(signStub);
        });

        // the node at ADDRESS, peers accepting its messages, and its own record of the removal failing
        it('is kept, and not sent, when this node cannot record it, to be announced on a later cycle', async () => {
          const expireAt = new Date(Date.now() + 600000);
          const uninstaller = buildUninstaller(v2Spec, {}, { findInDatabase: rowsHere([{ expireAt }]), updateOneInDatabase: updateOneStub });
          getLocalSocketAddressStub.resolves(ADDRESS);
          messageStoreStub.storeAppStateEvent.rejects(new Error('database unavailable'));

          await uninstaller.removeAppLocally('testapp', res, true, true, true);

          sinon.assert.called(messageStoreStub.storeAppStateEvent);
          sinon.assert.notCalled(sendToAllStub);
          const keeps = updateOneStub.getCalls().filter((call) => call.args[1] === 'unannouncedRemovals');
          expect(keeps.map((call) => call.args[2])).to.deep.equal([{ appName: 'testapp' }]);
        });

        it('is kept when signing it fails', async () => {
          const expireAt = new Date(Date.now() + 600000);
          const uninstaller = buildUninstaller(v2Spec, {}, { findInDatabase: rowsHere([{ expireAt }]), updateOneInDatabase: updateOneStub });
          getLocalSocketAddressStub.resolves(ADDRESS);
          signStub.rejects(new Error('signing failed'));

          await uninstaller.removeAppLocally('testapp', res, true, true, true);

          sinon.assert.called(signStub);
          const keeps = updateOneStub.getCalls().filter((call) => call.args[1] === 'unannouncedRemovals');
          expect(keeps.map((call) => call.args[2])).to.deep.equal([{ appName: 'testapp' }]);
        });

        it('is kept, and neither recorded nor sent, when this node cannot sign its removal', async () => {
          const expireAt = new Date(Date.now() + 600000);
          const uninstaller = buildUninstaller(v2Spec, {}, { findInDatabase: rowsHere([{ expireAt }]), updateOneInDatabase: updateOneStub });
          getLocalSocketAddressStub.resolves(ADDRESS);
          signStub.resolves(null);

          await uninstaller.removeAppLocally('testapp', res, true, true, true);

          sinon.assert.called(signStub);
          sinon.assert.notCalled(messageStoreStub.storeAppStateEvent);
          sinon.assert.notCalled(messageStoreStub.storeAppRemovedMessage);
          sinon.assert.notCalled(sendToAllStub);
          const keeps = updateOneStub.getCalls().filter((call) => call.args[1] === 'unannouncedRemovals');
          expect(keeps.map((call) => call.args[2])).to.deep.equal([{ appName: 'testapp' }]);
        });

        // A peer records a removal in its event log and deletes the sender's row of the
        // app; the sender does both to itself, before the message leaves.
        it('records its removal as a peer does, in its event log and its own location table, before sending it', async () => {
          const uninstaller = buildUninstaller(v2Spec, {}, { findInDatabase: rowsHere([{ expireAt: new Date(Date.now() + 600000) }]), updateOneInDatabase: updateOneStub });
          getLocalSocketAddressStub.resolves(ADDRESS);

          await uninstaller.removeAppLocally('testapp', res, true, true, true);

          const message = signStub.firstCall.args[0];
          expect(message).to.deep.include({ type: 'fluxappremoved', apps: ['testapp'], ip: ADDRESS });
          sinon.assert.calledOnceWithExactly(messageStoreStub.storeAppStateEvent, 'appremoved', {
            message,
            envelope: {
              version: 1, timestamp: 1, pubKey: 'P', signature: 'S',
            },
          });
          sinon.assert.calledOnceWithExactly(messageStoreStub.storeAppRemovedMessage, message);
          sinon.assert.calledOnceWithExactly(sendToAllStub, 'signed');
          sinon.assert.callOrder(messageStoreStub.storeAppStateEvent, messageStoreStub.storeAppRemovedMessage, sendToAllStub);
        });

        it('is not kept when its send succeeds', async () => {
          const uninstaller = buildUninstaller(v2Spec, {}, { findInDatabase: rowsHere([{ expireAt: new Date(Date.now() + 600000) }]), updateOneInDatabase: updateOneStub });
          getLocalSocketAddressStub.resolves(ADDRESS);

          await uninstaller.removeAppLocally('testapp', res, true, true, true);

          sinon.assert.called(signStub);
          expect(updateOneStub.getCalls().filter((call) => call.args[1] === 'unannouncedRemovals')).to.have.length(0);
        });
      });

      describe('announcing the removals kept', () => {
        const ADDRESS = '10.0.0.2:16127';
        let removeStub;
        const kept = (rows) => sinon.stub().callsFake(async (database, collection) => (collection === 'unannouncedRemovals' ? rows : []));

        beforeEach(() => {
          configStub.database.local = { database: 'local', collections: { unannouncedRemovals: 'unannouncedRemovals' } };
          removeStub = sinon.stub().resolves();
        });

        afterEach(() => {
          delete configStub.database.local;
        });

        it('sends each from this node\'s address now, and forgets every one, the expired and the installed again unsent', async () => {
          const future = new Date(Date.now() + 600000);
          const uninstaller = buildUninstaller(v2Spec, {}, {
            findInDatabase: kept([{ appName: 'gone', expireAt: future }, { appName: 'lapsed', expireAt: new Date(Date.now() - 1000) }, { appName: 'back', expireAt: future }]),
            removeDocumentsFromCollection: removeStub,
          });

          await uninstaller.announceKeptRemovals(new Set(['back']), ADDRESS);

          sinon.assert.calledOnceWithMatch(signStub, { type: 'fluxappremoved', apps: ['gone'], ip: ADDRESS });
          expect(removeStub.getCalls().map((call) => call.args[2].appName)).to.deep.equal(['gone', 'lapsed', 'back']);
        });

        it('records each it sends as a peer does, in its event log and its own location table', async () => {
          const uninstaller = buildUninstaller(v2Spec, {}, {
            findInDatabase: kept([{ appName: 'gone', expireAt: new Date(Date.now() + 600000) }]),
            removeDocumentsFromCollection: removeStub,
          });

          await uninstaller.announceKeptRemovals(new Set(), ADDRESS);

          const message = signStub.firstCall.args[0];
          expect(message).to.deep.include({ type: 'fluxappremoved', apps: ['gone'], ip: ADDRESS });
          sinon.assert.calledOnceWithMatch(messageStoreStub.storeAppStateEvent, 'appremoved', { message });
          sinon.assert.calledOnceWithExactly(messageStoreStub.storeAppRemovedMessage, message);
          sinon.assert.callOrder(messageStoreStub.storeAppRemovedMessage, sendToAllStub);
        });

        it('sends and forgets nothing while peers would not accept this node\'s messages', async () => {
          const findStub = kept([{ appName: 'gone', expireAt: new Date(Date.now() + 600000) }]);
          const uninstaller = buildUninstaller(v2Spec, {}, { findInDatabase: findStub, removeDocumentsFromCollection: removeStub });
          canSendMessagesStub.returns(false);

          await uninstaller.announceKeptRemovals(new Set(), ADDRESS);

          sinon.assert.notCalled(signStub);
          sinon.assert.notCalled(removeStub);
        });

        it('keeps every one a message naming them all could not send', async () => {
          const future = new Date(Date.now() + 600000);
          const uninstaller = buildUninstaller(v2Spec, {}, {
            findInDatabase: kept([{ appName: 'first', expireAt: future }, { appName: 'second', expireAt: future }]),
            removeDocumentsFromCollection: removeStub,
          });
          signStub.rejects(new Error('signing failed'));

          await uninstaller.announceKeptRemovals(new Set(), ADDRESS);

          sinon.assert.notCalled(removeStub);
        });

        it('sends every one in one message', async () => {
          const future = new Date(Date.now() + 600000);
          const uninstaller = buildUninstaller(v2Spec, {}, {
            findInDatabase: kept([{ appName: 'first', expireAt: future }, { appName: 'second', expireAt: future }]),
            removeDocumentsFromCollection: removeStub,
          });

          await uninstaller.announceKeptRemovals(new Set(), ADDRESS);

          sinon.assert.calledOnceWithMatch(signStub, {
            type: 'fluxappremoved', version: 2, apps: ['first', 'second'], ip: ADDRESS,
          });
          expect(removeStub.getCalls().map((call) => call.args[2].appName)).to.deep.equal(['first', 'second']);
        });
      });

      // Removals announced while one is being sent share the next message.
      describe('announcing removals together', () => {
        const ADDRESS = '10.0.0.3:16127';

        async function announceThreeWhileTheFirstIsSent(uninstaller) {
          const first = Promise.withResolvers();
          signStub.onFirstCall().returns(first.promise);
          const announced = [uninstaller.announceRemoval('a')];
          await new Promise((resolve) => { setImmediate(resolve); });
          announced.push(uninstaller.announceRemoval('b'), uninstaller.announceRemoval('c'));
          first.resolve(signedOf({}));
          await Promise.all(announced);
          return signStub.getCalls().map((call) => call.args[0]);
        }

        it('names the removals asked while one is sent in the next message', async () => {
          const uninstaller = buildUninstaller(v2Spec);
          getLocalSocketAddressStub.resolves(ADDRESS);

          const sent = await announceThreeWhileTheFirstIsSent(uninstaller);

          expect(sent.map(({ version, apps }) => [version, apps])).to.deep.equal([[2, ['a']], [2, ['b', 'c']]]);
        });
      });

      // Whether the node can be heard is read as the message goes out, not when
      // the removal starts: a removal can wait for a cycle, and the answer changes.
      it('tells the network once this node can be heard by the time the message goes out', async () => {
        const uninstaller = buildUninstaller(v2Spec);
        getLocalSocketAddressStub.resolves('10.0.0.1:16127');
        canSendMessagesStub.returns(false);
        await announceCycle.enable();

        const removal = uninstaller.removeAppLocally('testapp', res, true, true, true);
        await new Promise((resolve) => { setTimeout(resolve, 50); });
        canSendMessagesStub.returns(true);
        announceCycle.disable();
        await removal;

        sinon.assert.calledOnceWithMatch(signStub, { type: 'fluxappremoved', apps: ['testapp'] });
      });

      // A redeploy tells the network nothing, so it contradicts no announcement and
      // must not queue behind one - every spec change on the node would pay for it.
      it('does not wait for a cycle when the removal says nothing to the network', async () => {
        const uninstaller = buildUninstaller(v2Spec);
        await announceCycle.enable();

        const removal = uninstaller.removeAppLocally('testapp', res, true, true, false);
        const raced = await Promise.race([
          removal.then(() => 'removed'),
          new Promise((resolve) => { setTimeout(() => resolve('waited'), 100); }),
        ]);

        expect(raced, 'a silent removal queued behind an announcement it cannot contradict').to.equal('removed');
        announceCycle.disable();
      });

      it('a removal that finishes does not unmark an overlapping one still running', async () => {
        const uninstaller = buildUninstaller(v2Spec);
        // A second broadcast removal of this app, already under way. Force skips
        // the single-removal guard, so a surplus trim and an expiry removal - or an
        // app and one of its components, which share this name - both get here.
        globalStateStub.departingApps.enter('testapp');

        await uninstaller.removeAppLocally('testapp', res, true, true, true);

        expect(
          globalStateStub.departingApps.has('testapp'),
          'the removal that finished first handed the announcement back to the one still running',
        ).to.be.true;
      });
    });
  });

  describe('removing an orphan app', () => {
    const container = (name, labels) => ({ Names: [`/${name}`], ...(labels ? { Labels: labels } : {}) });
    const appLabels = (app, component) => ({
      'runonflux.role': 'app', 'runonflux.app': app, 'runonflux.component': component, 'runonflux.owner': 'owner',
    });
    const bindings = (...ports) => ({
      HostConfig: { PortBindings: Object.fromEntries(ports.map((port) => [`${port}/tcp`, [{ HostPort: String(port) }]])) },
      Image: 'sha256:ran',
    });

    let docker;
    let firewall;
    let reconciler;
    let usedPorts;
    let claimed;
    let runCommand;
    let localRow;
    let signStub;
    let runtimeState;
    let placements;

    function buildUninstaller(containers, inspects = {}) {
      docker = {
        dockerListContainers: sinon.stub().resolves(containers),
        dockerContainerInspect: sinon.stub().callsFake(async (id) => inspects[id] ?? bindings()),
        isAppContainer,
        appNameOfContainer,
        publishedHostPorts,
        getBaseAppName,
        isContainerNotFound,
        appDockerKill: sinon.stub().resolves(),
        appDockerStop: sinon.stub().resolves(),
        appDockerForceRemove: sinon.stub().resolves(),
        appDockerRemove: sinon.stub().resolves(),
        forceRemoveFluxAppDockerNetwork: sinon.stub().resolves(),
        removeFluxAppDockerNetwork: sinon.stub().resolves(),
        getAppIdentifier: sinon.stub().callsFake((id) => `flux${id}`),
      };
      firewall = {
        deleteAppPortRules: sinon.stub().resolves({ failed: [], locked: false }),
        getLocalSocketAddress: sinon.stub().resolves('10.0.0.3:16127'),
      };
      reconciler = { release: sinon.stub().resolves(true), forget: sinon.stub().resolves() };
      usedPorts = sinon.stub().resolves([]);
      claimed = sinon.stub().returns([]);
      runCommand = sinon.stub().resolves({ error: null, stdout: '', stderr: '' });
      localRow = sinon.stub().resolves(null);
      signStub = sinon.stub().callsFake(async (data) => signedOf(data));
      runtimeState = {
        remove: sinon.stub().resolves(),
        setRemovedByFluxOs: sinon.stub().resolves(),
        setVolumeImageRemovedByFluxOs: sinon.stub().resolves(),
      };
      placements = { removePlacement: sinon.stub().resolves() };
      return proxyquire('../../ZelBack/src/services/appLifecycle/appUninstaller', {
        './imageReaper': { reclaimImages: sinon.stub().resolves({ removed: 0, kept: 0, deferred: 0 }) },
        '../appManagement/appPlacements': placements,
        '../appManagement/appsRuntimeState': runtimeState,
        config: configStub,
        '../messageHelper': messageHelperStub,
        '../utils/volumeService': { getVolumeFilePath: sinon.stub().resolves({ path: null, conclusive: true }), removeUnfinishedVolume: sinon.stub().resolves() },
        '../serviceHelper': {
          ensureString: sinon.stub().returnsArg(0),
          ensureNumber: sinon.stub().callsFake(Number),
          runCommand,
          delay: sinon.stub().resolves(),
        },
        '../dbHelper': {
          databaseConnection: sinon.stub().returns({ db: sinon.stub().returns({}) }),
          findOneInDatabase: localRow,
        },
        '../dockerService': docker,
        '../../lib/log': logStub,
        '../utils/appConstants': proxyquire('../../ZelBack/src/services/utils/appConstants', { config: configStub }),
        './advancedWorkflows': { stopSyncthingApp: sinon.stub().resolves() },
        '../upnpService': { isUPNP: sinon.stub().returns(false) },
        '../portReconciler': reconciler,
        '../appNetwork/portManager': { getAllUsedPorts: usedPorts },
        '../appNetwork/portClaims': { claimedPorts: claimed },
        '../fluxNetworkHelper': firewall,
        '../fluxCommunicationMessagesSender': { signBroadcast: signStub, sendToAll: sinon.stub().resolves() },
        '../appMessaging/messageStore': {
          APP_STATE_EVENT_TYPES: { APPREMOVED: 'appremoved' },
          storeAppStateEvent: sinon.stub().resolves(),
          storeAppRemovedMessage: sinon.stub().resolves(true),
        },
        '../nodeConfirmationService': { canSendMessages: sinon.stub().returns(true) },
        '../appManagement/appInspector': { stopAppMonitoring: sinon.stub() },
      });
    }

    afterEach(() => operationRegistry.clear());

    it('removes every container of the app, labelled or named, and nothing else', async () => {
      const uninstaller = buildUninstaller([
        container('fluxweb_orphan', appLabels('orphan', 'web')),
        container('fluxdb_orphan'),
        container('fluxweb_installedapp', appLabels('installedapp', 'web')),
        container('fluxtool_orphan', { 'runonflux.role': 'volume' }),
        container('postgres'),
      ]);

      const outcome = await uninstaller.removeOrphanApp('orphan');

      expect(outcome).to.equal(uninstaller.OrphanOutcome.REMOVED);
      expect(docker.appDockerForceRemove.args.map(([id]) => id)).to.deep.equal(['fluxweb_orphan', 'fluxdb_orphan']);
    });

    it("deletes each container's folder, the app's network and its placement record", async () => {
      const uninstaller = buildUninstaller([container('fluxweb_orphan', appLabels('orphan', 'web')), container('fluxdb_orphan')]);

      await uninstaller.removeOrphanApp('orphan');

      const removedFolders = runCommand.args
        .filter(([command, { params }]) => command === 'rm' && params[0] === '-rf')
        .map(([, { params }]) => params[1]);
      expect(removedFolders.map((folder) => folder.split('/').pop())).to.deep.equal(['fluxweb_orphan', 'fluxdb_orphan']);
      sinon.assert.calledOnceWithExactly(docker.forceRemoveFluxAppDockerNetwork, 'orphan');
      sinon.assert.calledOnceWithExactly(placements.removePlacement, 'orphan');
      expect(runtimeState.remove.args.map(([id]) => id)).to.deep.equal(['web_orphan', 'db_orphan']);
    });

    it('takes down an app of one container named for the app alone', async () => {
      const uninstaller = buildUninstaller([container('fluxorphan')]);

      await uninstaller.removeOrphanApp('orphan');

      sinon.assert.calledOnceWithExactly(docker.appDockerForceRemove, 'fluxorphan');
    });

    it('releases the host ports its containers publish that nothing installed holds', async () => {
      const uninstaller = buildUninstaller(
        [container('fluxweb_orphan', appLabels('orphan', 'web')), container('fluxdb_orphan', appLabels('orphan', 'db'))],
        { fluxweb_orphan: bindings(31000, 31001), fluxdb_orphan: bindings(31002) },
      );
      usedPorts.resolves([31001]);
      claimed.returns([31002]);

      await uninstaller.removeOrphanApp('orphan');

      expect(firewall.deleteAppPortRules.args.map(([ports]) => ports)).to.deep.equal([[31000], []]);
      expect(reconciler.forget.args.map(([port]) => port)).to.deep.equal([31000]);
    });

    it('releases no port when the ports the installed apps hold cannot be read', async () => {
      const uninstaller = buildUninstaller([container('fluxweb_orphan', appLabels('orphan', 'web'))], { fluxweb_orphan: bindings(31000) });
      usedPorts.rejects(new Error('1 of 3 application specifications could not be read'));

      const outcome = await uninstaller.removeOrphanApp('orphan');

      expect(outcome).to.equal(uninstaller.OrphanOutcome.REMOVED);
      expect(firewall.deleteAppPortRules.args.map(([ports]) => ports)).to.deep.equal([[]]);
      sinon.assert.notCalled(reconciler.forget);
    });

    it('removes nothing of an app the node holds by the time it runs', async () => {
      const uninstaller = buildUninstaller([container('fluxweb_orphan', appLabels('orphan', 'web'))]);
      localRow.resolves({ name: 'orphan' });

      const outcome = await uninstaller.removeOrphanApp('orphan');

      expect(outcome).to.equal(uninstaller.OrphanOutcome.INSTALLED);
      sinon.assert.notCalled(docker.appDockerForceRemove);
    });

    it('removes nothing of an app another operation holds', async () => {
      const uninstaller = buildUninstaller([container('fluxweb_orphan', appLabels('orphan', 'web'))]);
      const install = Promise.withResolvers();
      const installing = operationRegistry.submit('orphan', 'install', () => install.promise);

      const outcome = await uninstaller.removeOrphanApp('orphan');
      install.resolve();
      await installing;

      expect(outcome).to.equal(uninstaller.OrphanOutcome.BUSY);
      sinon.assert.notCalled(docker.appDockerForceRemove);
    });

    it('tells the network the node no longer holds the app when asked to', async () => {
      const uninstaller = buildUninstaller([container('fluxweb_orphan', appLabels('orphan', 'web'))]);

      await uninstaller.removeOrphanApp('orphan', { announce: true });

      sinon.assert.calledOnceWithMatch(signStub, { type: 'fluxappremoved', apps: ['orphan'] });
    });

    it('tells the network nothing when not asked to', async () => {
      const uninstaller = buildUninstaller([container('fluxweb_orphan', appLabels('orphan', 'web'))]);

      await uninstaller.removeOrphanApp('orphan');

      // the canary: the removal ran
      sinon.assert.calledOnce(docker.appDockerForceRemove);
      sinon.assert.notCalled(signStub);
    });
  });

  describe('exported functions', () => {
    it('should export all required functions', () => {
      expect(appUninstaller.hardUninstallComponent).to.be.a('function');
      expect(appUninstaller.hardUninstallApplication).to.be.a('function');
      expect(appUninstaller.softUninstallComponent).to.be.a('function');
      expect(appUninstaller.softUninstallApplication).to.be.a('function');
      expect(appUninstaller.removeAppLocally).to.be.a('function');
      expect(appUninstaller.removeAppLocallyApi).to.be.a('function');
    });
  });
});
