const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');

describe('imageReaper tests', () => {
  let imageReaper;
  let dockerService;
  let images;
  let containers;
  let removed;

  const OWN = 'ghcr.io/runonflux/flux-volume-tools:v1.7.0';
  const OWN_ID = 'sha256:own-amd64';
  const gone = () => Object.assign(new Error('no such image'), { statusCode: 404 });
  const inUse = () => Object.assign(new Error('image is being used by a stopped container'), { statusCode: 409 });

  beforeEach(() => {
    images = [];
    containers = [];
    removed = [];
    dockerService = {
      dockerListImages: sinon.stub().callsFake(async () => images),
      dockerListContainers: sinon.stub().callsFake(async () => containers),
      appDockerImageRemove: sinon.stub().callsFake(async (reference) => { removed.push(reference); }),
    };
    imageReaper = proxyquire('../../ZelBack/src/services/appLifecycle/imageReaper', {
      config: { fluxapps: { volumeOperations: { image: OWN, imageIds: { amd64: OWN_ID, arm64: 'sha256:own-arm64' }, indexId: 'sha256:own-index' } } },
      '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      '../dockerService': dockerService,
      '../utils/operationRegistry': operationRegistry,
      '../utils/fluxEventBus': { publish: sinon.stub() },
    });
  });

  afterEach(() => {
    operationRegistry.clear();
    sinon.restore();
  });

  describe('every image on the node', () => {
    it('removes a tagged image nothing uses by each of its tags, and an untagged one by its id', async () => {
      images = [
        { Id: 'sha256:a', RepoTags: ['org/a:1', 'org/a:latest'] },
        { Id: 'sha256:b', RepoTags: ['<none>:<none>'] },
      ];

      const outcome = await imageReaper.pruneUnusedImages();

      expect(removed).to.deep.equal(['org/a:1', 'org/a:latest', 'sha256:b']);
      expect(outcome).to.include({ removed: 2, kept: 0, deferred: 0 });
    });

    it('keeps an image a container runs or was created from, running or stopped, by the container\'s image id', async () => {
      images = [
        { Id: 'sha256:running', RepoTags: ['org/running:1'] },
        { Id: 'sha256:stopped', RepoTags: [] },
        { Id: 'sha256:retagged', RepoTags: ['org/retagged:1'] },
      ];
      containers = [
        { Image: 'org/running:1', ImageID: 'sha256:running' },
        { Image: 'sha256:stopped', ImageID: 'sha256:stopped', State: 'exited' },
        // created from a tag that now names another image
        { Image: 'org/retagged:1', ImageID: 'sha256:older' },
      ];

      const outcome = await imageReaper.pruneUnusedImages();

      expect(removed).to.deep.equal(['org/retagged:1']);
      expect(outcome.images).to.deep.equal([
        { id: 'sha256:running', outcome: imageReaper.Reaped.IN_USE },
        { id: 'sha256:stopped', outcome: imageReaper.Reaped.IN_USE },
        { id: 'sha256:retagged', outcome: imageReaper.Reaped.REMOVED },
      ]);
    });

    it('keeps an image holding the platform manifest a container was created from, and removes one holding another', async () => {
      images = [
        // the tag pulled again under a new index: another image, the same platform image
        { Id: 'sha256:index-new', RepoTags: ['org/app:1'], Manifests: [{ ID: 'sha256:platform' }, { ID: 'sha256:attestation' }] },
        { Id: 'sha256:index-old', RepoTags: [], Manifests: [{ ID: 'sha256:platform' }] },
        { Id: 'sha256:index-other', RepoTags: ['org/other:1'], Manifests: [{ ID: 'sha256:other-platform' }] },
      ];
      containers = [{ Image: 'sha256:index-old', ImageID: 'sha256:index-old', ImageManifestDescriptor: { digest: 'sha256:platform' } }];

      const outcome = await imageReaper.pruneUnusedImages();

      sinon.assert.calledWith(dockerService.dockerListImages, { manifests: true });
      expect(removed).to.deep.equal(['org/other:1']);
      expect(outcome.images).to.deep.equal([
        { id: 'sha256:index-new', outcome: imageReaper.Reaped.IN_USE },
        { id: 'sha256:index-old', outcome: imageReaper.Reaped.IN_USE },
        { id: 'sha256:index-other', outcome: imageReaper.Reaped.REMOVED },
      ]);
    });

    it('keeps FluxOS\'s own file-operation image by its reference and by its pinned id, and reclaims an older one', async () => {
      images = [
        { Id: 'sha256:tagged', RepoTags: [OWN] },
        { Id: OWN_ID, RepoTags: ['<none>:<none>'] },
        { Id: 'sha256:older', RepoTags: ['ghcr.io/runonflux/flux-volume-tools:v1.6.0'] },
      ];

      await imageReaper.pruneUnusedImages();

      expect(removed).to.deep.equal(['ghcr.io/runonflux/flux-volume-tools:v1.6.0']);
    });

    // eslint-disable-next-line no-restricted-syntax
    for (const type of ['install', 'redeploy', 'rebuild']) {
      it(`removes nothing while ${type === 'install' ? 'an' : 'a'} ${type} holds an app, and removes it once the ${type} has ended`, async () => {
        images = [{ Id: 'sha256:a', RepoTags: ['org/a:1'] }];
        const token = operationRegistry.acquire('someapp', type, 'test');

        const during = await imageReaper.pruneUnusedImages();
        operationRegistry.release('someapp', token);
        const after = await imageReaper.pruneUnusedImages();

        expect(during).to.include({ removed: 0, kept: 0, deferred: 1 });
        expect(after.removed).to.equal(1);
        expect(removed).to.deep.equal(['org/a:1']);
      });
    }

    it('removes images while an operation that builds nothing holds an app', async () => {
      images = [{ Id: 'sha256:a', RepoTags: ['org/a:1'] }];
      operationRegistry.acquire('someapp', 'backup', 'test');

      await imageReaper.pruneUnusedImages();

      expect(removed).to.deep.equal(['org/a:1']);
    });

    it('removes nothing while images are held, and removes them once the hold is let go', async () => {
      images = [{ Id: 'sha256:a', RepoTags: ['org/a:1'] }];
      const letGo = imageReaper.holdImages();

      await imageReaper.pruneUnusedImages();
      expect(removed, 'removed while held').to.deep.equal([]);
      letGo();
      letGo();
      await imageReaper.pruneUnusedImages();

      expect(removed).to.deep.equal(['org/a:1']);
    });

    it('removes nothing when the containers cannot be listed', async () => {
      images = [{ Id: 'sha256:a', RepoTags: ['org/a:1'] }];
      dockerService.dockerListContainers.rejects(new Error('docker did not answer'));

      const outcome = await imageReaper.pruneUnusedImages();

      expect(removed).to.deep.equal([]);
      expect(outcome.deferred).to.equal(1);
    });

    it('counts an image already gone as removed, and one docker says is in use as kept', async () => {
      images = [
        { Id: 'sha256:gone', RepoTags: ['org/gone:1'] },
        { Id: 'sha256:busy', RepoTags: ['org/busy:1'] },
      ];
      dockerService.appDockerImageRemove.withArgs('org/gone:1').rejects(gone());
      dockerService.appDockerImageRemove.withArgs('org/busy:1').rejects(inUse());

      const outcome = await imageReaper.pruneUnusedImages();

      expect(outcome).to.include({ removed: 1, kept: 1, deferred: 0 });
      expect(outcome.images.map((image) => image.outcome)).to.deep.equal([imageReaper.Reaped.REMOVED, imageReaper.Reaped.REFUSED]);
    });
  });

  describe('the images an app\'s containers ran', () => {
    it('removes an app\'s image nothing uses by each of its tags, and tells the caller', async () => {
      images = [{ Id: 'sha256:app', RepoTags: ['org/app:1', 'org/app:latest'] }];
      const report = sinon.stub();

      const outcome = await imageReaper.reclaimImages(['sha256:app', 'sha256:app'], { cause: 'uninstall', report });

      expect(removed).to.deep.equal(['org/app:1', 'org/app:latest']);
      expect(outcome.images).to.deep.equal([{ id: 'sha256:app', outcome: imageReaper.Reaped.REMOVED }]);
      sinon.assert.calledWith(report, 'Image org/app:1 removed');
    });

    it('keeps an app\'s image that holds the platform manifest another container was created from', async () => {
      images = [{ Id: 'sha256:index-new', RepoTags: ['org/app:1'], Manifests: [{ ID: 'sha256:platform' }] }];
      containers = [{ Image: 'sha256:index-old', ImageID: 'sha256:index-old', ImageManifestDescriptor: { digest: 'sha256:platform' } }];

      const outcome = await imageReaper.reclaimImages(['sha256:index-new'], { cause: 'redeploy' });

      sinon.assert.calledWith(dockerService.dockerListImages, { manifests: true });
      sinon.assert.notCalled(dockerService.appDockerImageRemove);
      expect(outcome.images).to.deep.equal([{ id: 'sha256:index-new', outcome: imageReaper.Reaped.IN_USE }]);
    });

    it('removes an untagged image by its id', async () => {
      images = [{ Id: 'sha256:old', RepoTags: [] }];

      await imageReaper.reclaimImages(['sha256:old'], { cause: 'redeploy' });

      expect(removed).to.deep.equal(['sha256:old']);
    });

    it('keeps an image a container runs without asking docker to remove it', async () => {
      images = [{ Id: 'sha256:shared', RepoTags: ['org/shared:1'] }];
      containers = [{ Image: 'org/shared:1', ImageID: 'sha256:shared' }];

      const outcome = await imageReaper.reclaimImages(['sha256:shared'], { cause: 'redeploy' });

      sinon.assert.notCalled(dockerService.appDockerImageRemove);
      expect(outcome.images).to.deep.equal([{ id: 'sha256:shared', outcome: imageReaper.Reaped.IN_USE }]);
    });

    it('offers nothing for an image no longer on the node, or one that could not be read', async () => {
      images = [{ Id: 'sha256:other', RepoTags: ['org/other:1'] }];

      const outcome = await imageReaper.reclaimImages(['sha256:gone', null], { cause: 'uninstall' });

      expect(removed).to.deep.equal([]);
      expect(outcome.images).to.deep.equal([]);
    });

    it('leaves an app\'s image for a later pass while another app is being installed', async () => {
      images = [{ Id: 'sha256:app', RepoTags: ['org/app:1'] }];
      operationRegistry.acquire('otherapp', 'install', 'test');

      const outcome = await imageReaper.reclaimImages(['sha256:app'], { cause: 'uninstall' });

      expect(removed).to.deep.equal([]);
      expect(outcome.images).to.deep.equal([{ id: 'sha256:app', outcome: imageReaper.Reaped.DEFERRED }]);
    });

    it('leaves the images for a later pass when the images cannot be listed', async () => {
      dockerService.dockerListImages.rejects(new Error('docker did not answer'));

      const outcome = await imageReaper.reclaimImages(['sha256:app'], { cause: 'uninstall' });

      expect(removed).to.deep.equal([]);
      expect(outcome.images).to.deep.equal([{ id: 'sha256:app', outcome: imageReaper.Reaped.DEFERRED }]);
    });
  });
});
