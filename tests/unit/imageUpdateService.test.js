// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const sinon = require('sinon');
const { expect } = require('chai');
const proxyquire = require('proxyquire').noCallThru();

const ImageMatch = Object.freeze({ SAME: 'same', DIFFERENT: 'different', ABSENT: 'absent' });
const SoftRedeployOutcome = Object.freeze({
  REDEPLOYED: 'redeployed', UNCHANGED: 'unchanged', NOT_STARTED: 'notStarted', FAILED: 'failed',
});

const dockerServiceStub = {
  dockerListContainers: sinon.stub(),
  dockerListImages: sinon.stub(),
  getDockerContainer: sinon.stub(),
  appDockerImageRemove: sinon.stub(),
  getAppIdentifier: sinon.stub(),
  containerImageMatch: sinon.stub(),
  ImageMatch,
};

const appQueryServiceStub = {
  installedApps: sinon.stub(),
  decryptEnterpriseApps: sinon.stub(),
};

const advancedWorkflowsStub = {
  softRedeployOntoTaggedImages: sinon.stub(),
  SoftRedeployOutcome,
};

const registryCredentialHelperStub = {
  getCredentials: sinon.stub(),
};

const appTurnsStub = {
  inForce: sinon.stub().returns(false),
  takesTurns: sinon.stub().resolves(true),
  decide: sinon.stub(),
  goingDown: sinon.stub().resolves(true),
  backUp: sinon.stub().resolves(1),
};

const serviceHelperStub = {
  delay: sinon.stub().resolves(),
};

const logStub = {
  info: sinon.stub(),
  warn: sinon.stub(),
  error: sinon.stub(),
  debug: sinon.stub(),
};

let mockVerifierParseError = false;
let mockVerifierError = false;
let mockVerifierErrorDetail = '';
let mockVerifierErrorMeta = null;
let mockDigestToReturn = null;

class MockImageVerifier {
  constructor(repotag, options) {
    this.repotag = repotag;
    this.options = options;
    this.parseError = mockVerifierParseError;
    this.error = mockVerifierError;
    this.errorDetail = mockVerifierErrorDetail;
    this.errorMeta = mockVerifierErrorMeta;
  }

  async fetchManifestDigestOnly() {
    if (this.parseError || this.error) return null;
    return mockDigestToReturn;
  }
}

const imageUpdateService = proxyquire('../../ZelBack/src/services/imageUpdateService', {
  '../lib/log': logStub,
  './dockerService': dockerServiceStub,
  './appQuery/appQueryService': appQueryServiceStub,
  './appLifecycle/advancedWorkflows': advancedWorkflowsStub,
  './utils/registryCredentialHelper': registryCredentialHelperStub,
  './utils/imageVerifier': { ImageVerifier: MockImageVerifier },
  './serviceHelper': serviceHelperStub,
  './appNeighbours/appTurns': appTurnsStub,
});

describe('imageUpdateService tests', () => {
  beforeEach(() => {
    Object.values(dockerServiceStub).forEach((stub) => stub.reset?.());
    appQueryServiceStub.installedApps.reset();
    appQueryServiceStub.decryptEnterpriseApps.reset();
    appQueryServiceStub.decryptEnterpriseApps.callsFake(async (apps) => ({ readable: apps, unreadable: [], inPlace: apps }));
    advancedWorkflowsStub.softRedeployOntoTaggedImages.reset();
    registryCredentialHelperStub.getCredentials.reset();
    serviceHelperStub.delay.reset();
    Object.values(logStub).forEach((stub) => stub.reset());

    mockVerifierParseError = false;
    mockVerifierError = false;
    mockVerifierErrorDetail = '';
    mockVerifierErrorMeta = null;
    mockDigestToReturn = null;
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('removeWatchtowerContainer tests', () => {
    it('should return false when no watchtower container exists', async () => {
      dockerServiceStub.dockerListContainers.resolves([
        { Names: ['/fluxMyApp'], Id: 'abc123', State: 'running' },
      ]);

      const result = await imageUpdateService.removeWatchtowerContainer();

      expect(result).to.equal(false);
      sinon.assert.calledOnce(dockerServiceStub.dockerListContainers);
      sinon.assert.calledWith(dockerServiceStub.dockerListContainers, true);
    });

    it('should stop and remove watchtower container when found running', async () => {
      const mockContainer = {
        stop: sinon.stub().resolves(),
        remove: sinon.stub().resolves(),
      };

      dockerServiceStub.dockerListContainers.resolves([
        { Names: ['/flux_watchtower'], Id: 'watchtower123', State: 'running' },
      ]);
      dockerServiceStub.getDockerContainer.returns(mockContainer);
      dockerServiceStub.dockerListImages.resolves([]);

      const result = await imageUpdateService.removeWatchtowerContainer();

      expect(result).to.equal(true);
      sinon.assert.calledOnce(mockContainer.stop);
      sinon.assert.calledOnce(mockContainer.remove);
    });

    it('should remove watchtower container when found stopped', async () => {
      const mockContainer = {
        stop: sinon.stub().resolves(),
        remove: sinon.stub().resolves(),
      };

      dockerServiceStub.dockerListContainers.resolves([
        { Names: ['/flux_watchtower'], Id: 'watchtower123', State: 'exited' },
      ]);
      dockerServiceStub.getDockerContainer.returns(mockContainer);
      dockerServiceStub.dockerListImages.resolves([]);

      const result = await imageUpdateService.removeWatchtowerContainer();

      expect(result).to.equal(true);
      sinon.assert.notCalled(mockContainer.stop);
      sinon.assert.calledOnce(mockContainer.remove);
    });

    it('should force remove container when stop fails', async () => {
      const mockContainer = {
        stop: sinon.stub().rejects(new Error('Container already stopped')),
        remove: sinon.stub().resolves(),
      };

      dockerServiceStub.dockerListContainers.resolves([
        { Names: ['/flux_watchtower'], Id: 'watchtower123', State: 'running' },
      ]);
      dockerServiceStub.getDockerContainer.returns(mockContainer);
      dockerServiceStub.dockerListImages.resolves([]);

      const result = await imageUpdateService.removeWatchtowerContainer();

      expect(result).to.equal(true);
      sinon.assert.calledWith(mockContainer.remove, { force: true });
    });

    it('should return false when dockerListContainers throws error', async () => {
      dockerServiceStub.dockerListContainers.rejects(new Error('Docker not available'));

      const result = await imageUpdateService.removeWatchtowerContainer();

      expect(result).to.equal(false);
      sinon.assert.calledOnce(logStub.error);
    });
  });


  describe('getRemoteManifestDigest tests', () => {
    it('should return digest for public image without auth', async () => {
      mockDigestToReturn = 'sha256:remote123';

      const result = await imageUpdateService.getRemoteManifestDigest('nginx:latest', null, 4, 'testApp');

      expect(result).to.deep.equal({ error: null, digest: 'sha256:remote123' });
    });

    it('should return null when image tag parse fails', async () => {
      mockVerifierParseError = true;
      mockVerifierErrorDetail = 'Invalid tag';

      const result = await imageUpdateService.getRemoteManifestDigest('invalid tag', null, 4, 'testApp');

      expect(result).to.deep.equal({ error: 'parse_error', digest: null });
    });

    it('should get credentials for authenticated repos', async () => {
      registryCredentialHelperStub.getCredentials.resolves({ username: 'user', password: 'pass' });
      mockDigestToReturn = 'sha256:auth123';

      const result = await imageUpdateService.getRemoteManifestDigest('private/image:v1', 'encrypted_auth', 7, 'privateApp');

      expect(result).to.deep.equal({ error: null, digest: 'sha256:auth123' });
      sinon.assert.calledOnceWithExactly(registryCredentialHelperStub.getCredentials, 'private/image:v1', 'encrypted_auth', 7, 'privateApp');
    });

    it('should return null when credentials fail', async () => {
      registryCredentialHelperStub.getCredentials.rejects(new Error('Decryption failed'));

      const result = await imageUpdateService.getRemoteManifestDigest('private/image:v1', 'bad_auth', 7, 'privateApp');

      expect(result).to.deep.equal({ error: 'credentials_failed', digest: null });
    });

    it('reports a rate limit as one', async () => {
      mockVerifierError = true;
      mockVerifierErrorMeta = { errorType: 'rate_limit' };

      const result = await imageUpdateService.getRemoteManifestDigest('nginx:latest', null, 4, 'testApp');

      expect(result).to.deep.equal({ error: 'rate_limited', digest: null });
    });
  });

  describe('digestReference tests', () => {
    const digest = `sha256:${'a'.repeat(64)}`;

    it('replaces the tag of a Docker Hub image', () => {
      expect(imageUpdateService.digestReference('nginx:latest', digest)).to.equal(`nginx@${digest}`);
    });

    it('keeps a registry host with a port', () => {
      expect(imageUpdateService.digestReference('fluxregistry:5000/team/app:v1', digest)).to.equal(`fluxregistry:5000/team/app@${digest}`);
    });

    it('takes an untagged repository as it is', () => {
      expect(imageUpdateService.digestReference('fluxregistry:5000/team/app', digest)).to.equal(`fluxregistry:5000/team/app@${digest}`);
    });

    it('replaces a pinned digest', () => {
      expect(imageUpdateService.digestReference(`runonflux/game@sha256:${'b'.repeat(64)}`, digest)).to.equal(`runonflux/game@${digest}`);
    });
  });

  describe('checkAppForUpdates tests', () => {
    const remote = `sha256:${'d'.repeat(64)}`;

    beforeEach(() => {
      dockerServiceStub.getAppIdentifier.callsFake((name) => `flux${name}`);
      mockDigestToReturn = remote;
    });

    it('asks docker whether the container runs the image the tag\'s digest names', async () => {
      dockerServiceStub.containerImageMatch.resolves(ImageMatch.SAME);

      await imageUpdateService.checkAppForUpdates({
        name: 'TestApp', version: 3, repotag: 'nginx:latest', repoauth: null,
      });

      sinon.assert.calledOnceWithExactly(dockerServiceStub.containerImageMatch, 'fluxTestApp', `nginx@${remote}`);
    });

    it('finds nothing to do when the container runs that image', async () => {
      dockerServiceStub.containerImageMatch.resolves(ImageMatch.SAME);

      const result = await imageUpdateService.checkAppForUpdates({
        name: 'GameApp', version: 8, compose: [{ name: 'game', repotag: 'runonflux/game-server:latest', repoauth: null }],
      });

      expect(result).to.deep.equal({ needsUpdate: false, components: [], rateLimited: false });
    });

    it('finds an update when no local image has the digest', async () => {
      dockerServiceStub.containerImageMatch.resolves(ImageMatch.ABSENT);

      const result = await imageUpdateService.checkAppForUpdates({
        name: 'TestApp', version: 3, repotag: 'nginx:latest', repoauth: null,
      });

      expect(result.needsUpdate).to.equal(true);
      expect(result.components).to.deep.equal([{ name: 'TestApp', repotag: 'nginx:latest', remoteDigest: remote }]);
    });

    it('finds an update when the digest names an image other than the one running', async () => {
      dockerServiceStub.containerImageMatch.resolves(ImageMatch.DIFFERENT);

      const result = await imageUpdateService.checkAppForUpdates({
        name: 'TestApp', version: 8, compose: [{ name: 'web', repotag: 'runonflux/game:latest', repoauth: null }],
      });

      expect(result.components).to.deep.equal([{ name: 'web', repotag: 'runonflux/game:latest', remoteDigest: remote }]);
    });

    it('checks every component of a composed app, each against its own container', async () => {
      dockerServiceStub.containerImageMatch.withArgs('fluxweb_ComposedApp').resolves(ImageMatch.ABSENT);
      dockerServiceStub.containerImageMatch.withArgs('fluxapi_ComposedApp').resolves(ImageMatch.SAME);

      const result = await imageUpdateService.checkAppForUpdates({
        name: 'ComposedApp',
        version: 4,
        compose: [
          { name: 'web', repotag: 'nginx:latest', repoauth: null },
          { name: 'api', repotag: 'node:18', repoauth: null },
        ],
      });

      expect(result.components.map((component) => component.name)).to.deep.equal(['web']);
      sinon.assert.calledWith(dockerServiceStub.containerImageMatch, 'fluxapi_ComposedApp', `node@${remote}`);
    });

    it('skips a container docker cannot compare', async () => {
      dockerServiceStub.containerImageMatch.rejects(new Error('Container fluxTestApp not found'));

      const result = await imageUpdateService.checkAppForUpdates({
        name: 'TestApp', version: 3, repotag: 'nginx:latest', repoauth: null,
      });

      expect(result.needsUpdate).to.equal(false);
    });

    it('asks docker nothing when the registry gives no digest', async () => {
      mockDigestToReturn = null;

      const result = await imageUpdateService.checkAppForUpdates({
        name: 'TestApp', version: 3, repotag: 'nginx:latest', repoauth: null,
      });

      expect(result.needsUpdate).to.equal(false);
      sinon.assert.notCalled(dockerServiceStub.containerImageMatch);
    });

    it('ends at a rate limit', async () => {
      mockVerifierError = true;
      mockVerifierErrorMeta = { errorType: 'rate_limit' };

      const result = await imageUpdateService.checkAppForUpdates({
        name: 'ComposedApp', version: 4, compose: [{ name: 'web', repotag: 'nginx:latest' }, { name: 'api', repotag: 'node:18' }],
      });

      expect(result.rateLimited).to.equal(true);
      sinon.assert.notCalled(dockerServiceStub.containerImageMatch);
    });

    it('should skip app with no compose array for v4+', async () => {
      const result = await imageUpdateService.checkAppForUpdates({ name: 'BrokenApp', version: 4, compose: null });

      expect(result.needsUpdate).to.equal(false);
      sinon.assert.calledOnce(logStub.warn);
    });
  });

  describe('triggerAppUpdate tests', () => {
    const appSpec = { name: 'TestApp', version: 3 };

    it('redeploys onto the images the tags name', async () => {
      advancedWorkflowsStub.softRedeployOntoTaggedImages.resolves(SoftRedeployOutcome.REDEPLOYED);

      const result = await imageUpdateService.triggerAppUpdate(appSpec);

      expect(result).to.equal(true);
      sinon.assert.calledOnceWithExactly(advancedWorkflowsStub.softRedeployOntoTaggedImages, appSpec.name);
    });

    it('counts nothing redeployed when the pulled images are the ones running', async () => {
      advancedWorkflowsStub.softRedeployOntoTaggedImages.resolves(SoftRedeployOutcome.UNCHANGED);

      expect(await imageUpdateService.triggerAppUpdate(appSpec)).to.equal(false);
    });

    it('counts a redeploy whose teardown failed, which took the app down', async () => {
      advancedWorkflowsStub.softRedeployOntoTaggedImages.resolves(SoftRedeployOutcome.FAILED);

      expect(await imageUpdateService.triggerAppUpdate(appSpec)).to.equal(true);
    });

    it('counts nothing redeployed when an image could not be had and the app was left as it was', async () => {
      advancedWorkflowsStub.softRedeployOntoTaggedImages.resolves(SoftRedeployOutcome.NOT_STARTED);

      expect(await imageUpdateService.triggerAppUpdate(appSpec)).to.equal(false);
    });

    it('leaves an app another operation holds for the next check', async () => {
      advancedWorkflowsStub.softRedeployOntoTaggedImages.resolves(null);

      expect(await imageUpdateService.triggerAppUpdate(appSpec)).to.equal(false);
    });

    it('should return false and log error when the redeploy throws', async () => {
      advancedWorkflowsStub.softRedeployOntoTaggedImages.rejects(new Error('Redeploy failed'));

      expect(await imageUpdateService.triggerAppUpdate(appSpec)).to.equal(false);
      sinon.assert.calledOnce(logStub.error);
    });
  });

  describe('checkForImageUpdates tests', () => {
    beforeEach(() => {
      dockerServiceStub.getAppIdentifier.callsFake((name) => `flux${name}`);
      mockDigestToReturn = `sha256:${'e'.repeat(64)}`;
    });

    it('redeploys only the apps whose tag names another image', async () => {
      appQueryServiceStub.installedApps.resolves({
        status: 'success',
        data: [
          { name: 'App1', version: 3, repotag: 'nginx:latest' },
          { name: 'App2', version: 3, repotag: 'redis:latest' },
        ],
      });
      dockerServiceStub.containerImageMatch.withArgs('fluxApp1').resolves(ImageMatch.SAME);
      dockerServiceStub.containerImageMatch.withArgs('fluxApp2').resolves(ImageMatch.ABSENT);
      advancedWorkflowsStub.softRedeployOntoTaggedImages.resolves(SoftRedeployOutcome.REDEPLOYED);

      await imageUpdateService.checkForImageUpdates();

      sinon.assert.calledOnce(advancedWorkflowsStub.softRedeployOntoTaggedImages);
      expect(advancedWorkflowsStub.softRedeployOntoTaggedImages.firstCall.args[0]).to.equal('App2');
    });

    it('should handle installedApps error gracefully', async () => {
      appQueryServiceStub.installedApps.resolves({ status: 'error', data: 'Database error' });

      await imageUpdateService.checkForImageUpdates();

      sinon.assert.calledWith(logStub.warn, 'Could not get installed apps list');
    });
  });

  describe('startImageUpdateService and stopImageUpdateService tests', () => {
    let clock;

    beforeEach(() => {
      clock = sinon.useFakeTimers();
    });

    afterEach(() => {
      clock.restore();
      imageUpdateService.stopImageUpdateService();
    });

    it('should start the service and log startup message', () => {
      imageUpdateService.startImageUpdateService();

      sinon.assert.calledWith(logStub.info, 'Starting native image update service');
      sinon.assert.calledWith(logStub.info, sinon.match(/Image update service started/));
    });

    it('should run initial check after delay', async () => {
      appQueryServiceStub.installedApps.resolves({ status: 'success', data: [] });

      imageUpdateService.startImageUpdateService();

      // Initial delay is random between 10-30 minutes, so advance by 30 minutes to ensure callback runs
      await clock.tickAsync(30 * 60 * 1000);

      sinon.assert.calledWith(logStub.info, 'Running initial image update check');
      sinon.assert.calledOnce(appQueryServiceStub.installedApps);
      sinon.assert.calledOnce(appQueryServiceStub.decryptEnterpriseApps);
    });

    it('should stop the service and clear interval', () => {
      imageUpdateService.startImageUpdateService();
      imageUpdateService.stopImageUpdateService();

      sinon.assert.calledWith(logStub.info, 'Image update service stopped');
    });

    it('should handle multiple start calls by clearing previous interval', () => {
      imageUpdateService.startImageUpdateService();
      imageUpdateService.startImageUpdateService();

      // Should still only have one active interval
      imageUpdateService.stopImageUpdateService();
      sinon.assert.calledWith(logStub.info, 'Image update service stopped');
    });
  });

  describe('updateApp, in this holder\'s turn', () => {
    const APP = { name: 'QuorumApp', version: 8 };
    const COMPONENTS = [{ name: 'etcd', remoteDigest: `sha256:${'a'.repeat(64)}` }, { name: 'pg', remoteDigest: `sha256:${'b'.repeat(64)}` }];
    let clock;

    beforeEach(() => {
      clock = sinon.useFakeTimers({ now: 1000000, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      Object.values(appTurnsStub).forEach((stub) => stub.resetHistory());
      appTurnsStub.inForce.returns(true);
      appTurnsStub.takesTurns.resolves(true);
      appTurnsStub.goingDown.resolves(true);
      appTurnsStub.decide.resolves({ go: true, why: 'clear', askAt: 2000000 });
      advancedWorkflowsStub.softRedeployOntoTaggedImages.reset();
      advancedWorkflowsStub.softRedeployOntoTaggedImages.resolves(SoftRedeployOutcome.REDEPLOYED);
    });

    afterEach(() => {
      imageUpdateService.stopImageUpdateService();
      clock.restore();
      appTurnsStub.inForce.returns(false);
    });

    it('names the images it moves onto the same way on every holder, whatever the order', () => {
      const operation = imageUpdateService.imageOperationOf(COMPONENTS);
      expect(imageUpdateService.imageOperationOf([...COMPONENTS].reverse())).to.equal(operation);
      expect(imageUpdateService.imageOperationOf([COMPONENTS[0], { ...COMPONENTS[1], remoteDigest: `sha256:${'c'.repeat(64)}` }])).to.not.equal(operation);
    });

    it('redeploys in its turn once a neighbour took its down, and then says it is up', async () => {
      expect(await imageUpdateService.updateApp(APP, COMPONENTS)).to.equal(true);
      sinon.assert.calledWith(appTurnsStub.decide, 'QuorumApp', 'short', imageUpdateService.imageOperationOf(COMPONENTS));
      sinon.assert.calledOnce(advancedWorkflowsStub.softRedeployOntoTaggedImages);
      sinon.assert.callOrder(appTurnsStub.goingDown, advancedWorkflowsStub.softRedeployOntoTaggedImages, appTurnsStub.backUp);
    });

    it('says it is up when the redeploy took nothing down', async () => {
      advancedWorkflowsStub.softRedeployOntoTaggedImages.resolves(SoftRedeployOutcome.NOT_STARTED);
      expect(await imageUpdateService.updateApp(APP, COMPONENTS)).to.equal(false);
      sinon.assert.calledOnce(appTurnsStub.backUp);
    });

    it('waits when refused, and asks again when the turn allows', async () => {
      appTurnsStub.decide.onFirstCall().resolves({ go: false, why: 'the cap on holders down is reached', askAt: 1060000 });
      expect(await imageUpdateService.updateApp(APP, COMPONENTS)).to.equal(false);
      sinon.assert.notCalled(advancedWorkflowsStub.softRedeployOntoTaggedImages);
      sinon.assert.notCalled(appTurnsStub.backUp);
      await clock.tickAsync(60000);
      sinon.assert.calledTwice(appTurnsStub.decide);
      sinon.assert.calledOnce(advancedWorkflowsStub.softRedeployOntoTaggedImages);
    });

    it('does not ask twice for the same images while it waits', async () => {
      appTurnsStub.decide.resolves({ go: false, why: 'not its group\'s turn', askAt: 5000000 });
      await imageUpdateService.updateApp(APP, COMPONENTS);
      await imageUpdateService.updateApp(APP, COMPONENTS);
      sinon.assert.calledOnce(appTurnsStub.decide);
    });

    it('stays up when no neighbour took its down', async () => {
      appTurnsStub.goingDown.resolves(false);
      expect(await imageUpdateService.updateApp(APP, COMPONENTS)).to.equal(false);
      sinon.assert.notCalled(advancedWorkflowsStub.softRedeployOntoTaggedImages);
    });

    it('redeploys at once while app neighbours are not in force, or the app takes no turns', async () => {
      appTurnsStub.inForce.returns(false);
      expect(await imageUpdateService.updateApp(APP, COMPONENTS)).to.equal(true);
      appTurnsStub.inForce.returns(true);
      appTurnsStub.takesTurns.resolves(false);
      expect(await imageUpdateService.updateApp(APP, COMPONENTS)).to.equal(true);
      sinon.assert.notCalled(appTurnsStub.decide);
      sinon.assert.calledTwice(advancedWorkflowsStub.softRedeployOntoTaggedImages);
    });
  });
});
