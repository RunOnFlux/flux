const chai = require('chai');
const chaiAsPromised = require('chai-as-promised').default;
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const os = require('node:os');
const nodePath = require('node:path');
const realFs = require('node:fs/promises');
const nodeCrypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Readable, Writable } = require('node:stream');

chai.use(chaiAsPromised);
const { expect } = chai;

describe('volumeExecutor tests', () => {
  const APPS_FOLDER = '/test/apps/folder/';
  const MOUNT = `${APPS_FOLDER}fluxcomp_myapp`;
  const IMAGE = 'ghcr.io/runonflux/flux-volume-tools:v1.0.0';
  // What the tag has to resolve to. The id is what a container is created from,
  // so it is what the assertions below look for.
  // A peer's response is a stream and is consumed once, so every ask needs its
  // own. Bytes rather than an empty stream: the transfer is bounded by what
  // arrives, and a stream that ends immediately would not exercise that.
  const peerArchive = () => Readable.from([Buffer.from('a docker image archive')]);

  /** Let whatever is in flight reach its next await. */
  const settleTick = () => new Promise((resolve) => { setImmediate(resolve); });

  // Two windows: the first records the mark, the second finds it unmoved.
  const PEER_SERVE_STALL_WINDOWS = 2;

  const IMAGE_ID = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
  // What a containerd-backed daemon reports instead: the digest of the INDEX
  // covering both architectures, rather than of this architecture's own config.
  const INDEX_ID = 'sha256:9999999999999999999999999999999999999999999999999999999999999999';

  let dockerServiceStub;
  let requireNodeFolders;
  let peerImageArchiveStub;
  let deviceHelperStub;
  let serviceHelperStub;
  let containerStub;
  let fsStub;
  let containerOutput;
  let pulled;
  let volumeSession;
  let volumeExecutor;

  let configStub;
  let nodeFsStub;
  let fluxNetworkHelperStub;
  let networkStateStub;

  // Rebuilt per test: a test that raises a limit to exercise something must not
  // leave it raised for the concurrency tests, which assert a refusal.
  const freshConfig = () => ({
    fluxapps: {
      dockerRequestTimeoutMs: 120000,
      volumeOperations: {
        image: IMAGE,
        imageIds: { amd64: IMAGE_ID, arm64: IMAGE_ID },
        indexId: INDEX_ID,
        prefetchWindowMs: 6 * 60 * 60 * 1000,
        maxConcurrentPerApp: 1,
        maxConcurrentPerNode: 2,
        stallTimeoutMs: 900000,
        minUploadBitsPerSecond: 64 * 1000,
        memoryBytes: 512 * 1024 * 1024,
        pidsLimit: 256,
        cpuCores: 1,
        cancelGraceSeconds: 15,
        progressIntervalMs: 50,
      },
    },
  });

  const appConstantsStub = {
    appsFolder: APPS_FOLDER,
    APP_NAME_REGEX: /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/,
    APP_NAME_REGEX_LEGACY: /^[a-zA-Z0-9]+$/,
  };

  const mountRow = (target) => ({
    source: '/dev/loop3', target, fstype: 'ext4', sizeBytes: 2e9, usedBytes: 1e9, availableBytes: 1e9, usePercent: 50,
  });

  const openSession = async () => volumeSession.openVolume({ params: { appname: 'myapp', component: 'comp' }, query: {} });

  // A container that exits 0 after ms, or 143 once it is stopped - what flux-op
  // returns for a stop that reaches it while its command is still running.
  const stoppableFor = (ms) => {
    let settle;
    const exit = new Promise((resolve) => { settle = resolve; });
    const timer = setTimeout(() => settle({ StatusCode: 0 }), ms);
    containerStub.stop = sinon.stub().callsFake(async () => {
      clearTimeout(timer);
      settle({ StatusCode: 143 });
    });
    return sinon.stub().returns(exit);
  };

  beforeEach(() => {
    configStub = freshConfig();
    deviceHelperStub = { listMountedFilesystems: sinon.stub().resolves([mountRow(MOUNT)]) };

    // What the command "writes". demuxStream is stubbed to push it into the
    // sinks the executor supplies, which is what dockerode's does after
    // stripping the stream framing.
    containerOutput = '';
    containerStub = {
      id: 'container-1',
      start: sinon.stub().resolves(),
      kill: sinon.stub().resolves(),
      stop: sinon.stub().resolves(),
      wait: sinon.stub().resolves({ StatusCode: 0 }),
      // attach and modem BOTH have to be here. The capture sits inside a try,
      // so either one missing means output is silently never collected and
      // every assertion about a failure message passes by testing nothing.
      attach: sinon.stub().resolves('raw-stream'),
      remove: sinon.stub().resolves(),
      modem: {
        demuxStream: sinon.stub().callsFake((stream, stdout) => {
          if (containerOutput) stdout.write(Buffer.from(containerOutput));
        }),
      },
    };

    pulled = true;
    dockerServiceStub = {
      createContainer: sinon.stub().resolves(containerStub),
      dockerListContainers: sinon.stub().resolves([]),
      appDockerForceRemove: sinon.stub().resolves(),
      // Present by default, so the tests that are not about fetching it do not
      // have to say so. A stub missing either of these resolves to undefined at
      // the CALL rather than at load, and the failure lands inside a try.
      imageExists: sinon.stub().callsFake(async () => pulled),
      pullImage: sinon.stub().callsFake(async () => { pulled = true; }),
      tagImage: sinon.stub().resolves(),
    };

    // What this node's own serve path produces: an archive addressed by id,
    // which declares no names at all.
    peerImageArchiveStub = { archiveNames: sinon.stub().resolves([]) };

    serviceHelperStub = {
      ensureString: sinon.stub().callsFake((v) => (typeof v === 'string' ? v : JSON.stringify(v))),
      runCommand: sinon.stub().resolves({ error: null, stdout: '', stderr: '' }),
      axiosGet: sinon.stub().rejects(new Error('no peer answered')),
      // The caller's deadline never resolves, so a test about what the fetch
      // does is decided by the fetch rather than by a race it did not mean to
      // run. Short waits inside the fetch - the gap between registry attempts -
      // are instant, because waiting for them is not what any test is about.
      delay: sinon.stub().callsFake((ms) => (ms >= 10000 ? new Promise(() => {}) : Promise.resolve())),
    };

    networkStateStub = {
      getRandomSocketAddress: sinon.stub().resolves(null),
      networkState: sinon.stub().returns([]),
      getFluxnodeBySocketAddress: sinon.stub().resolves(null),
    };

    // Deliberately WITHOUT a `stat`, so a walk that followed symlinks would
    // fail loudly here rather than silently leaving the volume.
    //
    // statfs is what running progress is read from - one syscall per tick
    // instead of a walk of the staging tree. Omitting it would make every byte
    // figure undefined at the CALL rather than at load, inside a try, which is
    // how five earlier stubs in this suite passed while exercising nothing.
    fsStub = {
      // Carries the code, because that is what every caller of it reads: an fs
      // rejection without one is a shape the filesystem never produces.
      lstat: sinon.stub().rejects(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
      readdir: sinon.stub().resolves([]),
      statfs: sinon.stub().resolves({ bsize: 4096, blocks: 1000, bfree: 1000 }),
      unlink: sinon.stub().resolves(),
      mkdir: sinon.stub().resolves(),
      // A peer's archive lands in a directory of its own, 0700, and the whole
      // directory goes afterwards. Answering a path keeps that shape without a
      // real disk, and rm is what the cleanup reaches for now.
      mkdtemp: sinon.stub().callsFake(async (prefix) => `${prefix}test`),
      rm: sinon.stub().resolves(),
    };

    // The peer fetch takes the archive to a file before anything reads it. That
    // file is incidental to every assertion here - what is being checked is that
    // the transfer is bounded by size and by silence and inspected before the
    // daemon sees it - so nothing touches a real disk: a full one, or a
    // permission, would fail these for a reason that is not the code. Where a
    // real archive IS the thing under test, it is peerImageArchive's
    // tests that use one.
    // Not the real bus: what these assert is what the module SAYS happened, and
    // a shared emitter would carry it between tests.

    // This node's own address, so a peer draw cannot come back as itself.
    fluxNetworkHelperStub = { getLocalSocketAddress: sinon.stub().resolves('31.200.0.1:16127') };

    nodeFsStub = {
      createWriteStream: sinon.stub().callsFake(() => new Writable({
        write(chunk, encoding, done) { done(); },
      })),
      createReadStream: sinon.stub().callsFake(() => Readable.from([])),
    };

    // the volume has the node's folders, unless a test says otherwise
    // eslint-disable-next-line global-require
    requireNodeFolders = sinon.stub(require('../../ZelBack/src/services/appSystem/volumeTopLevel'), 'requireNodeFolders').resolves();

    volumeSession = proxyquire('../../ZelBack/src/services/appSystem/volumeSession', {
      '../syncthingService': { getConfigFolders: sinon.stub().rejects(new Error('syncthing is not asked in a unit test')) },
      '../deviceHelper': deviceHelperStub,
      '../verificationHelper': { verifyPrivilege: sinon.stub().resolves(true) },
      '../IOUtils': { getFolderSize: sinon.stub(), getFileSize: sinon.stub() },
      '../utils/appConstants': appConstantsStub,
    });

    volumeExecutor = proxyquire('../../ZelBack/src/services/appSystem/volumeExecutor', {
      config: configStub,
      'node:fs/promises': fsStub,
      'node:fs': nodeFsStub,
      '../dockerService': dockerServiceStub,
      '../utils/peerImageArchive': peerImageArchiveStub,
      '../deviceHelper': deviceHelperStub,
      '../serviceHelper': serviceHelperStub,
      '../networkStateService': networkStateStub,
      '../../lib/log': {
        info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
      },
      '../utils/appConstants': appConstantsStub,
      '../fluxNetworkHelper': fluxNetworkHelperStub,
      './volumeSession': volumeSession,
    });
  });

  afterEach(() => {
    volumeExecutor.stopImagePrefetch();
    sinon.restore();
  });

  describe('run - container configuration', () => {
    it('binds only the app volume, and binds the mount the session resolved', async () => {
      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);

      const [options] = dockerServiceStub.createContainer.firstCall.args;
      expect(options.HostConfig.Binds).to.deep.equal([`${MOUNT}:/work`]);
      // The id, not the tag: the id is what was verified, and a tag is a local
      // name anything with docker access can move.
      expect(options.Image).to.equal(IMAGE_ID);
    });

    it('drops every capability except the three cp -a needs', async () => {
      // Without CHOWN, cp -a writes root-owned files and exits 0 - an app
      // running as a non-root user silently loses access to its own data.
      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);

      const [options] = dockerServiceStub.createContainer.firstCall.args;
      expect(options.HostConfig.CapDrop).to.deep.equal(['ALL']);
      expect(options.HostConfig.CapAdd).to.deep.equal(['CHOWN', 'FOWNER', 'DAC_OVERRIDE']);
    });

    it('runs read-only, without a network, and cannot escalate privilege', async () => {
      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);

      const { HostConfig } = dockerServiceStub.createContainer.firstCall.args[0];
      expect(HostConfig.ReadonlyRootfs).to.equal(true);
      expect(HostConfig.NetworkMode).to.equal('none');
      expect(HostConfig.SecurityOpt).to.deep.equal(['no-new-privileges']);
      expect(HostConfig.AutoRemove).to.equal(true);
    });

    it('bounds the processor and grants no swap, so four operations cannot starve the node', async () => {
      // The applications on the node are CPU-capped by their specs; an executor
      // with no bound outranks all of them. And Memory without MemorySwap is a
      // budget docker doubles in swap.
      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);

      const { HostConfig } = dockerServiceStub.createContainer.firstCall.args[0];
      expect(HostConfig.NanoCPUs).to.equal(1e9);
      expect(HostConfig.CpuShares).to.equal(256);
      expect(HostConfig.MemorySwap).to.equal(HostConfig.Memory);
    });

    it('never disables seccomp', async () => {
      // The change someone makes to "fix" a mystery permissions error, which
      // removes the syscall filter for every operation.
      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);

      const { SecurityOpt } = dockerServiceStub.createContainer.firstCall.args[0].HostConfig;
      expect(SecurityOpt.join(' ')).to.not.match(/seccomp/);
    });

    it('labels the container so the app sweeps cannot reach it', async () => {
      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);

      const [options] = dockerServiceStub.createContainer.firstCall.args;
      expect(options.Labels['runonflux.role']).to.equal('fileop');
    });

    it('runs at the volume root unless told otherwise', async () => {
      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);

      const [options] = dockerServiceStub.createContainer.firstCall.args;
      expect(options.WorkingDir).to.equal('/work');
    });

    it('runs where the caller asks, so an archiver stores the layout it should', async () => {
      const vol = await openSession();
      const dir = await vol.resolve('photos');
      await volumeExecutor.run(vol, ['true'], { workingDir: dir });

      const [options] = dockerServiceStub.createContainer.firstCall.args;
      expect(options.WorkingDir).to.equal('/work/photos');
    });

    it('refuses a working directory that did not come from the session', async () => {
      // The same discipline as the operands: a path that skipped the session's
      // checks must produce code that does not run, not a container pointed
      // somewhere nobody verified.
      const vol = await openSession();

      await expect(volumeExecutor.run(vol, ['true'], { workingDir: '/work/photos' }))
        .to.be.rejectedWith('workingDir must be a VolumePath');
    });
  });

  describe('run - fetching the executor image', () => {
    it('pulls the pinned image when the node does not have it', async () => {
      // Creating a container does not pull: docker 404s for an image it does
      // not hold. Without this the FIRST file operation on any node fails.
      pulled = false;

      const vol = await openSession();
      const lines = [];
      await volumeExecutor.run(vol, ['true'], { onProgress: (line) => lines.push(line) });

      expect(dockerServiceStub.pullImage.calledOnce).to.equal(true);
      expect(dockerServiceStub.pullImage.firstCall.args[0]).to.deep.equal({ repoTag: IMAGE });
      expect(lines).to.include('Fetching the file operation image...');
      expect(dockerServiceStub.pullImage.calledBefore(dockerServiceStub.createContainer)).to.equal(true);
    });

    it('does not pull an image the node already has', async () => {
      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);

      expect(dockerServiceStub.pullImage.called).to.equal(false);
    });

    it('fetches once for operations that start together', async () => {
      // A node whose image was just pruned can start several at once, and they
      // must not each download it.
      pulled = false;
      configStub.fluxapps.volumeOperations.maxConcurrentPerApp = 2;
      const waiters = [];
      // The pull is awaited through dockerService at the call, so a stub set up
      // here is the one that runs.
      dockerServiceStub.pullImage.callsFake(() => new Promise((resolve) => {
        waiters.push(() => { pulled = true; resolve(); });
      }));

      const vol = await openSession();
      const running = [
        volumeExecutor.run(vol, ['true']),
        volumeExecutor.run(vol, ['true']),
      ];
      await new Promise((resolve) => { setTimeout(resolve, 30); });
      expect(waiters.length, 'more than one download was started').to.equal(1);
      waiters[0]();
      await Promise.all(running);

      expect(dockerServiceStub.pullImage.callCount).to.equal(1);
    });

    it('fails clearly when the image cannot be fetched', async () => {
      dockerServiceStub.imageExists = sinon.stub().resolves(false);

      const vol = await openSession();
      await expect(volumeExecutor.run(vol, ['true']))
        .to.be.rejectedWith(/is being fetched/);
      expect(dockerServiceStub.createContainer.called).to.equal(false);
    });

    it('refuses when the pull reports success but leaves no image', async () => {
      // The pull reports the progress stream, not the outcome - a pull
      // can end on an error event and still call back without one.
      dockerServiceStub.imageExists = sinon.stub().resolves(false);
      dockerServiceStub.pullImage.callsFake(async () => {});

      const vol = await openSession();
      await expect(volumeExecutor.run(vol, ['true']))
        .to.be.rejectedWith(/is being fetched/);
      expect(dockerServiceStub.createContainer.called).to.equal(false);
    });
  });

  describe('the image is identified by what is in it', () => {
    it('refuses an image the registry resolves the tag to that is not the pinned one', async () => {
      // A tag is mutable, so a pull proves only that something arrived. What is
      // run is decided by the id, and a mismatch means the tag moved without
      // its ids - which every node refuses rather than half the fleet running
      // something else.
      dockerServiceStub.imageExists = sinon.stub().resolves(false);

      const vol = await openSession();
      // Refused as "on its way" rather than as a failure: the node is not
      // broken, and the background loop keeps trying.
      const error = await volumeExecutor.run(vol, ['true']).catch((thrown) => thrown);
      expect(error.kind).to.equal('busy');
    });

    it('accepts the image a containerd-backed daemon reports, which is the index', async () => {
      // Docker files an image under one of two content digests depending on how
      // it stores images. The classic store answers with THIS architecture's own
      // config digest; the containerd store - the default from Docker 29, and
      // 92% of the fleet - answers with the digest of the INDEX covering every
      // architecture. Pinning only the first left those nodes pulling the image
      // successfully and then refusing it, for good, because no retry can make
      // two different numbers agree. Every file operation on such a node failed,
      // including the three that used to be a local mkdir, mv and rm.
      pulled = false;
      dockerServiceStub.imageExists = sinon.stub().callsFake(async (id) => pulled && id === INDEX_ID);
      dockerServiceStub.pullImage.callsFake(async () => { pulled = true; });

      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);

      // And the container is created from the id this daemon actually resolves,
      // not from whichever one happens to be written down first.
      expect(dockerServiceStub.createContainer.firstCall.args[0].Image).to.equal(INDEX_ID);
    });

    it('refuses an image matching neither identifier it is pinned to', async () => {
      const stranger = 'sha256:4444444444444444444444444444444444444444444444444444444444444444';
      pulled = false;
      dockerServiceStub.imageExists = sinon.stub().callsFake(async (id) => pulled && id === stranger);
      dockerServiceStub.pullImage.callsFake(async () => { pulled = true; });

      const vol = await openSession();
      const error = await volumeExecutor.run(vol, ['true']).catch((thrown) => thrown);

      expect(error.kind).to.equal('busy');
      expect(dockerServiceStub.createContainer.called).to.equal(false);
    });

    it('takes the image from a peer when the registry cannot be reached', async () => {
      pulled = false;
      dockerServiceStub.pullImage.rejects(new Error('getaddrinfo ENOTFOUND ghcr.io'));
      dockerServiceStub.loadImage = sinon.stub().callsFake(async () => { pulled = true; return { ids: [IMAGE_ID], tags: [] }; });
      networkStateStub.getRandomSocketAddress.resolves('31.200.0.5:16127');
      serviceHelperStub.axiosGet.callsFake(async () => ({ data: peerArchive() }));

      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);

      expect(serviceHelperStub.axiosGet.firstCall.args[0])
        .to.equal(`http://31.200.0.5:16127/apps/fileoperationimage/${IMAGE_ID}`);
      sinon.assert.calledOnce(dockerServiceStub.loadImage);
    });

    it('takes a peer archive into a directory of its own, and removes it', async () => {
      // A shared temp directory is world-writable and holds everything else on
      // the box; this is an untrusted peer's bytes. mkdtemp gives it a 0700
      // directory created atomically, and the whole directory goes afterwards -
      // the directory rather than the file, so nothing is left if the name
      // inside it ever changes.
      pulled = false;
      dockerServiceStub.pullImage.rejects(new Error('getaddrinfo ENOTFOUND ghcr.io'));
      dockerServiceStub.loadImage = sinon.stub().callsFake(async () => { pulled = true; return { ids: [IMAGE_ID], tags: [] }; });
      networkStateStub.getRandomSocketAddress.resolves('31.200.0.5:16127');
      serviceHelperStub.axiosGet.callsFake(async () => ({ data: peerArchive() }));

      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);

      sinon.assert.calledOnce(fsStub.mkdtemp);
      const created = await fsStub.mkdtemp.firstCall.returnValue;
      sinon.assert.calledWith(fsStub.rm, created, sinon.match({ recursive: true }));
      // The base is created if missing, so pointing TMPDIR somewhere new is
      // enough on its own - the directory does not have to exist first.
      sinon.assert.calledWith(fsStub.mkdir, sinon.match.string, sinon.match({ recursive: true }));
    });

    // The serve side goes to trouble over an IPv4-mapped address and an IPv6
    // literal; the fetch side split on the first colon, which reads
    // ::ffff:1.2.3.4 as an EMPTY host and 2001:db8::1 as "2001" port "db8". Two
    // halves of one feature disagreeing about what an address is, is the trap -
    // and the mapped form is one the serve side strips precisely because it
    // occurs.
    //
    // One test per shape rather than a loop inside one: a node that has just
    // failed to acquire refuses the next caller without searching, so a second
    // pass in the same test asks nothing and would assert on the first.
    [
      ['31.200.0.5:16127', 'http://31.200.0.5:16127'],
      ['31.200.0.5', 'http://31.200.0.5:16127'],
      ['::ffff:31.200.0.5', 'http://31.200.0.5:16127'],
      ['2001:db8::1', 'http://[2001:db8::1]:16127'],
    ].forEach(([address, base]) => {
      it(`asks a peer known as ${address} at ${base}`, async () => {
        pulled = false;
        dockerServiceStub.pullImage.rejects(new Error('offline'));
        networkStateStub.getRandomSocketAddress.resolves(address);

        const vol = await openSession();
        await volumeExecutor.run(vol, ['true']).catch(() => {});

        expect(serviceHelperStub.axiosGet.firstCall.args[0])
          .to.equal(`${base}/apps/fileoperationimage/${IMAGE_ID}`);
      });
    });

    it('names the image it took from a peer by the reference it runs as', async () => {
      // A peer serves the archive by id, and the daemon writes no names for a
      // reference that has none - so what arrives is nameless until it is
      // tagged with the configured reference.
      pulled = false;
      dockerServiceStub.pullImage.rejects(new Error('getaddrinfo ENOTFOUND ghcr.io'));
      dockerServiceStub.loadImage = sinon.stub().callsFake(async () => { pulled = true; return { ids: [IMAGE_ID], tags: [] }; });
      networkStateStub.getRandomSocketAddress.resolves('31.200.0.5:16127');
      serviceHelperStub.axiosGet.callsFake(async () => ({ data: peerArchive() }));

      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);

      sinon.assert.calledOnceWithExactly(dockerServiceStub.tagImage, IMAGE_ID, IMAGE);
      // After the discard, never before: the name is this node's word for what
      // it verified, so it must not be applied to bytes still under suspicion.
      expect(dockerServiceStub.tagImage.calledAfter(dockerServiceStub.loadImage)).to.equal(true);
    });

    it('names the image under the identifier the archive actually delivered', async () => {
      // A containerd-backed daemon files the image under the index digest and
      // knows nothing about the config digest, so naming it by whichever id is
      // pinned first answers 404 and leaves the image nameless - the exact state
      // the naming exists to prevent, and one a prune then acts on.
      pulled = false;
      dockerServiceStub.pullImage.rejects(new Error('getaddrinfo ENOTFOUND ghcr.io'));
      dockerServiceStub.imageExists = sinon.stub().callsFake(async (id) => pulled && id === INDEX_ID);
      dockerServiceStub.loadImage = sinon.stub().callsFake(async () => { pulled = true; return { ids: [INDEX_ID], tags: [] }; });
      networkStateStub.getRandomSocketAddress.resolves('31.200.0.5:16127');
      serviceHelperStub.axiosGet.callsFake(async () => ({ data: peerArchive() }));

      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);

      sinon.assert.calledOnceWithExactly(dockerServiceStub.tagImage, INDEX_ID, IMAGE);
    });

    it('does not name an image a peer sent that is not the pinned one', async () => {
      const wrong = 'sha256:3333333333333333333333333333333333333333333333333333333333333333';
      dockerServiceStub.imageExists = sinon.stub().resolves(false);
      dockerServiceStub.pullImage.rejects(new Error('offline'));
      dockerServiceStub.loadImage = sinon.stub().resolves({ ids: [wrong], tags: [] });
      dockerServiceStub.appDockerImageRemove = sinon.stub().resolves();
      networkStateStub.getRandomSocketAddress.resolves('31.200.0.5:16127');
      serviceHelperStub.axiosGet.callsFake(async () => ({ data: peerArchive() }));

      const vol = await openSession();
      await expect(volumeExecutor.run(vol, ['true'])).to.be.rejected;

      expect(dockerServiceStub.tagImage.called, 'it named an image it had refused').to.equal(false);
    });

    it('refuses an archive that declares names, rather than repairing afterwards', async () => {
      // `docker load` APPLIES the names an archive declares, which takes them
      // off whatever this node had under them. A peer packing in the name of one
      // of this node's own app images renames it, and removing the stolen name
      // afterwards does not give it back - it leaves the real image nameless,
      // which is to say dangling, which is to say the next prune deletes it.
      //
      // This node's own serve path exports by id and so declares nothing. An
      // archive that declares anything is doing something we never do.
      dockerServiceStub.imageExists = sinon.stub().resolves(false);
      dockerServiceStub.pullImage.rejects(new Error('offline'));
      peerImageArchiveStub.archiveNames.resolves(['ghcr.io/someone/theirapp:v1']);
      dockerServiceStub.loadImage = sinon.stub().resolves({ ids: [IMAGE_ID], tags: [] });
      networkStateStub.getRandomSocketAddress.resolves('31.200.0.5:16127');
      // The fetch must SUCCEED for this to test anything: with the shared
      // default (axiosGet rejects), the transfer fails before archiveNames is
      // consulted and the assertion below holds with the guard deleted.
      serviceHelperStub.axiosGet.callsFake(async () => ({ data: peerArchive() }));

      const vol = await openSession();
      await expect(volumeExecutor.run(vol, ['true'])).to.be.rejected;

      expect(peerImageArchiveStub.archiveNames.called, 'the archive was never inspected').to.equal(true);
      expect(dockerServiceStub.loadImage.called, 'the daemon was given an archive that names things').to.equal(false);
    });

    it('stops taking from a peer that sends more than the ceiling', async () => {
      // Nothing is known about the bytes until they have all arrived, so the
      // ceiling is the only thing between a peer and this node's disk - the one
      // the tenants' applications are on. A check afterwards runs too late.
      dockerServiceStub.imageExists = sinon.stub().resolves(false);
      dockerServiceStub.pullImage.rejects(new Error('offline'));
      dockerServiceStub.loadImage = sinon.stub().resolves({ ids: [], tags: [] });
      networkStateStub.getRandomSocketAddress.resolves('31.200.0.5:16127');

      let sent = 0;
      const firehose = new Readable({
        read() {
          sent += 1024 * 1024;
          this.push(Buffer.alloc(1024 * 1024));
        },
      });
      serviceHelperStub.axiosGet.callsFake(async () => ({ data: firehose }));

      const vol = await openSession();
      await expect(volumeExecutor.run(vol, ['true'])).to.be.rejected;

      expect(dockerServiceStub.loadImage.called, 'an unbounded archive reached the daemon').to.equal(false);
      expect(sent, `took ${sent} bytes`).to.be.lessThan(512 * 1024 * 1024);
      expect(firehose.destroyed, 'the peer kept its socket after being refused').to.equal(true);
    });

    it('gives up on a peer that answers and then goes silent', async () => {
      // The one that froze a node until FluxOS restarted. axios settles a stream
      // request when the HEADERS arrive, so its timeout is spent by then and the
      // BODY had no bound at all: docker load waited on a body that never ended,
      // the shared acquisition promise never settled, no retry was scheduled,
      // the registry was never reached, and every file operation was refused for
      // as long as the process lived. No attacker needed - a NAT dropping the
      // connection mid-archive does it.
      dockerServiceStub.imageExists = sinon.stub().resolves(false);
      dockerServiceStub.pullImage.rejects(new Error('offline'));
      dockerServiceStub.loadImage = sinon.stub().resolves({ ids: [], tags: [] });
      networkStateStub.getRandomSocketAddress.resolves('31.200.0.5:16127');

      // Answers, sends one chunk, then nothing - ever.
      const silent = new Readable({ read() {} });
      silent.push(Buffer.from('the first chunk'));
      serviceHelperStub.axiosGet.callsFake(async () => ({ data: silent }));

      const clock = sinon.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 20 });
      try {
        const vol = await openSession();
        const running = expect(volumeExecutor.run(vol, ['true'])).to.be.rejected;
        await clock.tickAsync(90000);
        await running;
      } finally {
        clock.restore();
      }

      expect(silent.destroyed, 'the silent peer kept its socket').to.equal(true);
      expect(dockerServiceStub.loadImage.called, 'a body that never ended reached the daemon').to.equal(false);
    });

    it('removes what a peer sent when it is not the image that was asked for', async () => {
      // The archive names itself, so a peer saying "this is the image" proves
      // nothing. What arrived is checked, and anything else does not stay on
      // the disk.
      const wrong = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';
      dockerServiceStub.imageExists = sinon.stub().resolves(false);
      dockerServiceStub.pullImage.rejects(new Error('offline'));
      dockerServiceStub.loadImage = sinon.stub().resolves({ ids: [wrong], tags: [] });
      dockerServiceStub.appDockerImageRemove = sinon.stub().resolves();
      networkStateStub.getRandomSocketAddress.resolves('31.200.0.5:16127');
      serviceHelperStub.axiosGet.callsFake(async () => ({ data: peerArchive() }));

      const vol = await openSession();
      await expect(volumeExecutor.run(vol, ['true'])).to.be.rejected;

      sinon.assert.calledWith(dockerServiceStub.appDockerImageRemove, wrong);
    });

    it('removes the extras a peer packed in beside the image that was asked for', async () => {
      // This used to return the moment the wanted id was seen, before the
      // removal below it - so a peer answering with the right image AND three
      // others of its own got all four onto the node, permanently, since
      // nothing else ever looks at them again.
      const extra = 'sha256:4444444444444444444444444444444444444444444444444444444444444444';
      pulled = false;
      dockerServiceStub.pullImage.rejects(new Error('offline'));
      dockerServiceStub.loadImage = sinon.stub().callsFake(async () => {
        pulled = true;
        return { ids: [IMAGE_ID, extra], tags: [] };
      });
      dockerServiceStub.appDockerImageRemove = sinon.stub().resolves();
      networkStateStub.getRandomSocketAddress.resolves('31.200.0.5:16127');
      serviceHelperStub.axiosGet.callsFake(async () => ({ data: peerArchive() }));

      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);

      sinon.assert.calledWith(dockerServiceStub.appDockerImageRemove, extra);
      expect(dockerServiceStub.appDockerImageRemove.getCalls().map((call) => call.args[0]))
        .to.not.include(IMAGE_ID);
    });

    it('removes an image a peer sent under a name of its own choosing', async () => {
      // A tagged image is reported as "Loaded image: name:tag" and never as an
      // id, so reporting only ids left it on the disk with nothing that could
      // name it - carrying whatever tag the sender picked.
      const planted = 'runonflux/website:latest';
      pulled = false;
      dockerServiceStub.pullImage.rejects(new Error('offline'));
      dockerServiceStub.loadImage = sinon.stub().callsFake(async () => {
        pulled = true;
        return { ids: [IMAGE_ID], tags: [planted] };
      });
      dockerServiceStub.getImageId = sinon.stub().resolves('sha256:5555555555555555555555555555555555555555555555555555555555555555');
      dockerServiceStub.appDockerImageRemove = sinon.stub().resolves();
      networkStateStub.getRandomSocketAddress.resolves('31.200.0.5:16127');
      serviceHelperStub.axiosGet.callsFake(async () => ({ data: peerArchive() }));

      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);

      sinon.assert.calledWith(dockerServiceStub.appDockerImageRemove, planted);
    });

    it('keeps a tag that names the image that was asked for', async () => {
      // An archive may perfectly well deliver the wanted image WITH a tag on
      // it. Removing that tag deletes the image this just went and fetched, so
      // the tag is resolved before anything is done with it.
      pulled = false;
      dockerServiceStub.pullImage.rejects(new Error('offline'));
      dockerServiceStub.loadImage = sinon.stub().callsFake(async () => {
        pulled = true;
        return { ids: [IMAGE_ID], tags: ['flux-volume-tools:v1.0.0'] };
      });
      dockerServiceStub.getImageId = sinon.stub().resolves(IMAGE_ID);
      dockerServiceStub.appDockerImageRemove = sinon.stub().resolves();
      networkStateStub.getRandomSocketAddress.resolves('31.200.0.5:16127');
      serviceHelperStub.axiosGet.callsFake(async () => ({ data: peerArchive() }));

      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);

      expect(dockerServiceStub.appDockerImageRemove.called, 'the image it had just fetched was removed').to.equal(false);
    });

    it('asks four different peers rather than four times', async () => {
      // The draw is random, so counting draws lets a repeat stand in for a
      // peer - and on a small fleet that is the difference between asking the
      // node that has the image and never reaching it.
      pulled = false;
      dockerServiceStub.pullImage.rejects(new Error('offline'));
      dockerServiceStub.loadImage = sinon.stub().resolves({ ids: [], tags: [] });
      const drawn = ['31.200.0.5:16127', '31.200.0.5:16127', '31.200.0.6:16127',
        '31.200.0.5:16127', '31.200.0.7:16127', '31.200.0.8:16127'];
      let next = 0;
      networkStateStub.getRandomSocketAddress.callsFake(async () => drawn[next++] ?? null);
      serviceHelperStub.axiosGet.callsFake(async () => ({ data: peerArchive() }));

      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']).catch(() => {});

      const addresses = serviceHelperStub.axiosGet.getCalls().map((call) => call.args[0]);
      expect(new Set(addresses).size).to.equal(4);
    });
  });


  describe('taking the image before anything asks for it', () => {
    let originalAddress;

    // Derived here rather than read out of the module, so the derivation is
    // pinned rather than echoed back.
    const slotFor = (address) => nodeCrypto.createHash('sha256').update(address).digest()
      .readUInt32BE(0) % (6 * 60 * 60 * 1000);

    beforeEach(() => {
      originalAddress = globalThis.userconfig.initial.ipaddress;
      // A node that does not hold the image yet, with a peer to ask about it.
      pulled = false;
      networkStateStub.getRandomSocketAddress.resolves('31.200.0.5:16127');
    });

    afterEach(() => {
      globalThis.userconfig.initial.ipaddress = originalAddress;
    });

    it('asks peers straight away and the registry only at its own point in the window', async () => {
      // Asking peers costs one central place nothing, so a node that boots into
      // a fleet holding the image is done at once. The registry is the fetch
      // that herds, so it waits.
      const clock = sinon.useFakeTimers();
      try {
        globalThis.userconfig.initial.ipaddress = '31.200.0.7';

        await volumeExecutor.startImagePrefetch();

        expect(serviceHelperStub.axiosGet.called, 'peers were not asked at once').to.equal(true);
        expect(dockerServiceStub.pullImage.called, 'the registry was asked immediately').to.equal(false);

        await clock.tickAsync(slotFor('31.200.0.7') - 1);
        expect(dockerServiceStub.pullImage.called, 'the registry was asked before its slot').to.equal(false);

        await clock.tickAsync(1);
        expect(dockerServiceStub.pullImage.called, 'the registry was not asked at its slot').to.equal(true);
      } finally {
        clock.restore();
      }
    });

    it('asks at the same point on every restart', async () => {
      // A node drawing its slot at random picks a new one each boot, which
      // turns a restarting fleet back into the burst the window exists to
      // spread.
      const clock = sinon.useFakeTimers();
      try {
        globalThis.userconfig.initial.ipaddress = '31.200.0.7';
        const slot = slotFor('31.200.0.7');

        await volumeExecutor.startImagePrefetch();
        volumeExecutor.stopImagePrefetch();
        await volumeExecutor.startImagePrefetch();

        await clock.tickAsync(slot - 1);
        expect(dockerServiceStub.pullImage.called).to.equal(false);
        await clock.tickAsync(1);
        expect(dockerServiceStub.pullImage.called).to.equal(true);
      } finally {
        clock.restore();
      }
    });

    it('does not let a peers-only round answer for the registry', async () => {
      // The prefetch asks peers and nothing else, deliberately - the registry
      // fetch is the one that herds, so it waits for this node's slot. A round
      // that only asked peers has therefore learned nothing about the registry
      // and must not be able to answer for it.
      //
      // This is the cold-fleet case, which is the case the peer path exists
      // for: a new pin, where no peer holds it yet either. Every operation on
      // the node was refused for a minute while the one source that would have
      // worked went untried, and the prefetch's own registry attempt was hours
      // away.
      pulled = false;
      networkStateStub.getRandomSocketAddress.resolves(null);

      await volumeExecutor.startImagePrefetch();
      expect(dockerServiceStub.pullImage.called, 'the prefetch went to the registry').to.equal(false);

      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);

      expect(
        dockerServiceStub.pullImage.called,
        'the caller was refused without the registry being asked',
      ).to.equal(true);
    });

    describe('fetchImage', () => {
      it('answers at once on a node that holds the image, asking nobody', async () => {
        pulled = true;
        expect(await volumeExecutor.fetchImage()).to.equal(true);
        sinon.assert.notCalled(networkStateStub.getRandomSocketAddress);
        sinon.assert.notCalled(dockerServiceStub.pullImage);
      });

      it('waits for a slow pull past what an operation waits, and says the image is held', async () => {
        pulled = false;
        networkStateStub.getRandomSocketAddress.resolves(null);
        let finishPull;
        dockerServiceStub.pullImage.callsFake(() => new Promise((resolve) => { finishPull = () => { pulled = true; resolve(); }; }));
        serviceHelperStub.delay = sinon.stub().resolves(); // the wait of an operation runs out at once

        let answer = null;
        const fetching = volumeExecutor.fetchImage().then((held) => { answer = held; });
        while (!finishPull) await settleTick(); // eslint-disable-line no-await-in-loop
        const refused = await volumeExecutor.ensureImage().then(() => null, (error) => error);

        expect(refused?.kind, 'canary: an operation does not wait').to.equal('busy');
        expect(answer, 'answered before the pull ended').to.equal(null);
        finishPull();
        await fetching;
        expect(answer).to.equal(true);
        sinon.assert.calledOnce(dockerServiceStub.pullImage);
      });

      it('says so once peers and the registry were asked in vain, and does not search again for the next caller', async () => {
        pulled = false;
        networkStateStub.getRandomSocketAddress.resolves(null);
        dockerServiceStub.pullImage.rejects(new Error('offline'));
        serviceHelperStub.delay = sinon.stub().resolves();
        expect(await volumeExecutor.fetchImage()).to.equal(false);
        const asked = dockerServiceStub.pullImage.callCount;
        expect(asked).to.equal(2);
        expect(await volumeExecutor.fetchImage()).to.equal(false);
        expect(dockerServiceStub.pullImage.callCount).to.equal(asked);
      });
    });

    it('does not ask itself for the image', async () => {
      // Every other caller of getRandomSocketAddress passes its own address so
      // the draw can skip it; this passed null, which never matches, so a node
      // could spend one of only four attempts asking itself for an image it had
      // just established it does not hold. One draw in three on a fleet of
      // three.
      pulled = false;
      networkStateStub.getRandomSocketAddress.resolves(null);

      await volumeExecutor.startImagePrefetch();

      expect(
        networkStateStub.getRandomSocketAddress.firstCall.args[0],
        'the draw was not told which node it is running on',
      ).to.equal('31.200.0.1:16127');
    });


    it('does not let a caller inherit a refusal from sources it was allowed', async () => {
      // A caller allowed the registry, arriving while the prefetch's peers-only
      // round is still in flight, used to be handed that round's promise. It
      // therefore inherited a refusal from sources it had never asked - and the
      // round was thenRetry:false, so nothing was scheduled afterwards either.
      // The window is not short: four peers that blackhole take minutes.
      pulled = false;
      let releasePeers = null;
      const peersAnswering = new Promise((resolve) => { releasePeers = resolve; });
      networkStateStub.getRandomSocketAddress.callsFake(async () => {
        await peersAnswering;
        return null;
      });

      const prefetching = volumeExecutor.startImagePrefetch();
      await settleTick();
      expect(dockerServiceStub.pullImage.called, 'the prefetch went to the registry').to.equal(false);

      const vol = await openSession();
      const caller = volumeExecutor.run(vol, ['true']);
      releasePeers();
      await prefetching;
      await caller;

      expect(dockerServiceStub.pullImage.called, 'the caller inherited a peers-only refusal').to.equal(true);
    });

    it('puts a different address at a different point', async () => {
      // This node's slot is the later of the two, so reaching the other one
      // must not set it going.
      const clock = sinon.useFakeTimers();
      try {
        expect(slotFor('31.200.0.8')).to.be.greaterThan(slotFor('31.200.0.7'));
        globalThis.userconfig.initial.ipaddress = '31.200.0.8';

        await volumeExecutor.startImagePrefetch();
        await clock.tickAsync(slotFor('31.200.0.7'));

        expect(dockerServiceStub.pullImage.called, 'it went at another address\'s slot').to.equal(false);
      } finally {
        clock.restore();
      }
    });
  });

  describe('handing the image to a peer', () => {
    // A real EventEmitter, because every question here is about WHEN a
    // listener was attached relative to an event. A stubbed `on` cannot answer
    // it: however it is written, it delivers close to a listener that did not
    // exist yet - which is exactly the case that held a slot for ever.
    const responseFor = () => {
      const res = new EventEmitter();
      res.statusCode = null;
      res.headers = {};
      res.status = (code) => { res.statusCode = code; return res; };
      res.set = (key, value) => { res.headers[key] = value; return res; };
      res.end = sinon.stub();
      res.destroy = sinon.stub();
      res.headersSent = false;
      return res;
    };
    const requestFrom = (ip, imageid) => ({ socket: { remoteAddress: ip }, params: { imageid } });

    /** A docker export stream, which produces nothing unless it is piped. */
    const archiveStub = () => ({ on: sinon.stub(), pipe: sinon.stub(), destroy: sinon.stub() });

    /** Let the handler run on to whatever it is waiting for. */
    const settle = () => new Promise((resolve) => { setImmediate(resolve); });

    /** A peer this node will answer, holding the image it is pinned to. */
    const willServe = () => {
      networkStateStub.networkState.returns([{ ip: '31.200.0.5:16127' }]);
      dockerServiceStub.imageExists = sinon.stub().resolves(true);
    };

    it('does not walk the fleet list once per caller', async () => {
      // The endpoint is unauthenticated and the id it wants is public config, so
      // this ran before the caller had been shown to be anyone: a copy of the
      // whole ~13,000-entry network state and a split per entry, measured at
      // ~2.4ms of the event loop each. Roughly 400 a second saturates the one
      // core FluxOS has and stalls everything else on it.
      willServe();
      dockerServiceStub.exportImage = sinon.stub().resolves(archiveStub());

      for (let i = 0; i < 25; i += 1) {
        const res = responseFor();
        // eslint-disable-next-line no-await-in-loop
        await volumeExecutor.serveImageToPeer(requestFrom('31.200.9.9', IMAGE_ID), res);
        expect(res.statusCode, 'a stranger was not refused').to.equal(403);
      }

      expect(
        networkStateStub.networkState.callCount,
        `walked the fleet list ${networkStateStub.networkState.callCount} times for 25 callers`,
      ).to.equal(1);
    });

    it('serves only the id this node is pinned to', async () => {
      networkStateStub.networkState.returns([{ ip: '31.200.0.5:16127' }]);
      // A real stub, so "the export never ran" is an observation rather than
      // the shared stub object simply lacking the key.
      dockerServiceStub.exportImage = sinon.stub().resolves(archiveStub());
      const res = responseFor();

      await volumeExecutor.serveImageToPeer(
        requestFrom('31.200.0.5', 'sha256:3333333333333333333333333333333333333333333333333333333333333333'),
        res,
      );

      expect(res.statusCode).to.equal(404);
      sinon.assert.notCalled(dockerServiceStub.exportImage);
    });

    it('reads an IPv4-mapped address as the IPv4 address it is', async () => {
      // What a dual-stack listener hands over for an ordinary IPv4 peer.
      willServe();
      dockerServiceStub.exportImage = sinon.stub().resolves(archiveStub());
      const res = responseFor();

      const served = volumeExecutor.serveImageToPeer(requestFrom('::ffff:31.200.0.5', IMAGE_ID), res);
      await settle();
      res.emit('close');
      await served;

      expect(res.statusCode).to.not.equal(403);
    });

    it('does not read an IPv6 address as its last group', async () => {
      // Cutting to the LAST colon turns 2001:db8::1 into "1", so the network
      // state is asked about something that is not the caller. The fleet is
      // IPv4 only - validIpv4Address gates what can be registered - so this
      // address is refused either way; what is pinned here is that it is
      // refused for the right reason rather than by accident.
      networkStateStub.networkState.returns([{ ip: '1:16127' }]);
      dockerServiceStub.imageExists = sinon.stub().resolves(true);
      const res = responseFor();

      await volumeExecutor.serveImageToPeer(requestFrom('2001:db8::1', IMAGE_ID), res);

      expect(res.statusCode).to.equal(403);
    });

    it('answers only an address the network state knows', async () => {
      networkStateStub.networkState.returns([{ ip: '31.200.0.5:16127' }]);
      const res = responseFor();

      await volumeExecutor.serveImageToPeer(requestFrom('203.0.113.9', IMAGE_ID), res);

      expect(res.statusCode).to.equal(403);
    });

    it('matches a peer on its address, whatever api port it runs on', async () => {
      // A node's api port cannot be read off an inbound connection, and the
      // fleet does not all run on the default one.
      networkStateStub.networkState.returns([{ ip: '31.200.0.5:16187' }]);
      dockerServiceStub.imageExists = sinon.stub().resolves(true);
      dockerServiceStub.exportImage = sinon.stub().resolves(archiveStub());
      const res = responseFor();

      const served = volumeExecutor.serveImageToPeer(requestFrom('31.200.0.5', IMAGE_ID), res);
      await settle();
      res.emit('close');
      await served;

      sinon.assert.calledWith(dockerServiceStub.exportImage, IMAGE_ID);
    });

    it('gives the slot back when the caller hangs up while docker is packing', async () => {
      // The leak this covers. `close` fires once, and it used to be subscribed
      // to only AFTER the export - so a caller that went away while docker was
      // still packing was never noticed, the wait never settled, and the slot
      // was never returned. Two of those and this node serves no peer until
      // FluxOS restarts, which pushes everyone who asks it back onto the
      // registry - the load peer serving exists to avoid.
      willServe();

      const abandoned = [responseFor(), responseFor()];
      const archives = [];
      dockerServiceStub.exportImage = sinon.stub().callsFake(async () => {
        const archive = archiveStub();
        archives.push(archive);
        // The caller goes away mid-export, before there is anything to pipe to.
        abandoned[archives.length - 1].emit('close');
        return archive;
      });

      // Both slots, which is the whole limit.
      await volumeExecutor.serveImageToPeer(requestFrom('31.200.0.5', IMAGE_ID), abandoned[0]);
      await volumeExecutor.serveImageToPeer(requestFrom('31.200.0.5', IMAGE_ID), abandoned[1]);

      // The proof: a third caller is served rather than refused, which can only
      // happen if both slots came back.
      dockerServiceStub.exportImage = sinon.stub().resolves(archiveStub());
      const third = responseFor();
      const served = volumeExecutor.serveImageToPeer(requestFrom('31.200.0.5', IMAGE_ID), third);
      await settle();
      third.emit('close');
      await served;

      expect(third.statusCode, 'the third caller was refused, so a slot never came back').to.not.equal(503);
      // And the export nobody was waiting for was closed rather than left open.
      expect(archives[0].destroy.called, 'the abandoned export stream was left open').to.equal(true);
    });

    it('gives the slot back when the caller hangs up mid-stream', async () => {
      // The control for the test above. This window always released the slot,
      // so it has to keep doing so - otherwise that test could pass for a
      // reason that has nothing to do with when the listener was attached.
      willServe();
      dockerServiceStub.exportImage = sinon.stub().callsFake(async () => archiveStub());

      const hangUpAfterPiping = async () => {
        const res = responseFor();
        const served = volumeExecutor.serveImageToPeer(requestFrom('31.200.0.5', IMAGE_ID), res);
        await settle();
        res.emit('close');
        await served;
      };

      // Both slots, taken and released the way they always were.
      await hangUpAfterPiping();
      await hangUpAfterPiping();

      const third = responseFor();
      const served = volumeExecutor.serveImageToPeer(requestFrom('31.200.0.5', IMAGE_ID), third);
      await settle();
      third.emit('close');
      await served;

      expect(third.statusCode).to.not.equal(503);
    });

    it('refuses the caller past the ceiling while the rest are genuinely served', async () => {
      // The limit itself, which the fixes must not have loosened. Derived by
      // filling it rather than written down, so it stays true if the number
      // moves - which it has.
      willServe();
      dockerServiceStub.exportImage = sinon.stub().callsFake(async () => archiveStub());

      const open = [];
      const inFlight = [];
      let refused = null;
      for (let i = 0; i < 20 && !refused; i += 1) {
        const res = responseFor();
        const call = volumeExecutor.serveImageToPeer(requestFrom('31.200.0.5', IMAGE_ID), res);
        // eslint-disable-next-line no-await-in-loop
        await settle();
        if (res.statusCode === 503) refused = res;
        else { open.push(res); inFlight.push(call); }
      }

      expect(refused, 'the ceiling never refused anyone').to.not.equal(null);
      expect(refused.headers['Retry-After']).to.equal('30');
      expect(open.length, 'nothing was being served when the ceiling was reached').to.be.greaterThan(0);

      open.forEach((res) => res.emit('close'));
      await Promise.all(inFlight);
    });

    it('holds the ceiling against callers that arrive together', async () => {
      // The count was read, then an await ran, then the slot was taken - so
      // every request arriving in the same tick read the same count and all
      // passed. The ceiling bounded nothing at the one moment it was for.
      willServe();
      dockerServiceStub.exportImage = sinon.stub().callsFake(async () => archiveStub());

      const responses = Array.from({ length: 12 }, () => responseFor());
      const calls = responses.map((res) => volumeExecutor.serveImageToPeer(requestFrom('31.200.0.5', IMAGE_ID), res));
      await settle();
      await settle();

      const served = responses.filter((res) => res.statusCode !== 503);
      const turnedAway = responses.filter((res) => res.statusCode === 503);
      expect(turnedAway.length, 'every simultaneous caller got through the ceiling').to.be.greaterThan(0);
      expect(
        dockerServiceStub.exportImage.callCount,
        `${dockerServiceStub.exportImage.callCount} exports started at once`,
      ).to.equal(served.length);

      responses.forEach((res) => res.emit('close'));
      await Promise.all(calls);
    });

    it('answers HEAD without packing an archive for it', async () => {
      // Express answers HEAD from the GET route, and node throws away the body
      // of a HEAD response without applying backpressure - so a HEAD bought a
      // full export off the disk for one packet and no bandwidth.
      willServe();
      dockerServiceStub.exportImage = sinon.stub().callsFake(async () => archiveStub());

      const res = responseFor();
      const req = requestFrom('31.200.0.5', IMAGE_ID);
      req.method = 'HEAD';
      await volumeExecutor.serveImageToPeer(req, res);

      expect(res.statusCode).to.equal(405);
      expect(dockerServiceStub.exportImage.called, 'a HEAD packed an archive').to.equal(false);
    });

    it('stops serving a caller that takes nothing, and gives the slot back', async () => {
      // A slot came back only on disconnect, and a caller that neither
      // disconnects nor reads does neither - the export just blocks on
      // backpressure. Two of those took every slot until FluxOS restarted, and
      // nothing said so.
      willServe();
      const archive = archiveStub();
      dockerServiceStub.exportImage = sinon.stub().resolves(archive);

      const clock = sinon.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 20 });
      try {
        const res = responseFor();
        const call = volumeExecutor.serveImageToPeer(requestFrom('31.200.0.5', IMAGE_ID), res);
        await settle();
        expect(archive.pipe.called, 'the export never started').to.equal(true);

        // The caller takes nothing: no data ever flows.
        await clock.tickAsync(PEER_SERVE_STALL_WINDOWS * 30000);
        await call;

        expect(archive.destroy.called, 'the export was left running').to.equal(true);
        expect(res.destroy.called, 'the socket was left open').to.equal(true);
      } finally {
        clock.restore();
      }

      // And the slot is back: the next caller is served rather than refused.
      const next = responseFor();
      const following = volumeExecutor.serveImageToPeer(requestFrom('31.200.0.5', IMAGE_ID), next);
      await settle();
      expect(next.statusCode, 'the slot was never given back').to.not.equal(503);
      next.emit('close');
      await following;
    });
  });

  describe('run - exit handling', () => {
    it('subscribes to the exit before starting the container', async () => {
      // wait() defaults to "not-running", which a CREATED container already
      // satisfies; and asking after start races a fast command being reaped by
      // AutoRemove before the request lands.
      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);

      expect(containerStub.wait.calledBefore(containerStub.start)).to.equal(true);
      expect(containerStub.wait.firstCall.args[0]).to.deep.equal({ condition: 'next-exit' });
    });

    it('fails when the command exits non-zero', async () => {
      containerStub.wait.resolves({ StatusCode: 2 });
      const vol = await openSession();
      await expect(volumeExecutor.run(vol, ['false'])).to.be.rejectedWith('exit code 2');
    });

    it('keeps the code on a refusal the image names, so a caller can act on it', async () => {
      // The dashboard tells an app owner a folder is already there rather than
      // that their request failed, and a status is the only part of a failure
      // that means the same thing whichever tool inside the image produced it.
      // Flattened into one sentence, that distinction is gone.
      containerStub.wait.resolves({ StatusCode: 5 });
      const vol = await openSession();

      const failure = await volumeExecutor.run(vol, ['true']).catch((error) => error);
      expect(failure.code).to.equal('EEXIST');
      expect(failure.message).to.equal('Destination already exists');
    });

    it('gives a refusal that would delete unnamed data its own EDESTRUCTIVE code', async () => {
      // A collision the image could only resolve by deleting data the request
      // never named exits 6, distinct from a name simply being taken (5) and from
      // a command that just failed, so a caller answers it specifically.
      containerStub.wait.resolves({ StatusCode: 6 });
      const vol = await openSession();

      const failure = await volumeExecutor.run(vol, ['true']).catch((error) => error);
      expect(failure.code).to.equal('EDESTRUCTIVE');
    });

    it('stops the container when a cancel is requested, rather than killing it', async () => {
      // Cancellation is cooperative: requestCancel raises a flag and the worker
      // stops at its next checkpoint. Something has to look, and the progress
      // ticker is already looking.
      //
      // stop, not kill. Docker's kill sends SIGKILL, which cannot be trapped -
      // flux-op never runs its cleanup and the staging directory stays on the
      // caller's volume until the next boot sweep. stop sends SIGTERM first and
      // only escalates after the grace period.
      let finish;
      containerStub.wait.returns(new Promise((resolve) => { finish = resolve; }));

      let canceled = false;
      const vol = await openSession();
      const running = volumeExecutor.run(vol, ['true'], { isCanceled: () => canceled });

      canceled = true;
      await new Promise((resolve) => { setTimeout(resolve, 120); });
      expect(containerStub.stop.called).to.equal(true);
      expect(containerStub.stop.firstCall.args[0]).to.deep.equal({ t: 15 });
      expect(containerStub.kill.called).to.equal(false);

      finish({ StatusCode: 0 });
      await running;
    });

    it('reclaims the staging path when the operation fails', async () => {
      // flux-op removes its own staging on every exit it is allowed to see;
      // SIGKILL is not one of those - the memory cgroup OOM-killing PID 1, a
      // cancel whose grace expired, a dockerd restart - and the space then
      // stayed spent until the next FluxOS restart, invisible to the owner
      // (filtered from the listing) and undeletable (the name is refused).
      // FluxOS minted the path, so FluxOS reclaims it once the container is
      // gone.
      containerStub.wait.resolves({ StatusCode: 2 });
      const vol = await openSession();
      const staging = await vol.resolve('.flux-op/11111111-1111-1111-1111-111111111111', { allowReserved: true });
      const destination = await vol.resolve('out');

      await expect(volumeExecutor.run(vol, ['cp'], { publish: { staging, destination } })).to.be.rejected;
      await new Promise((resolve) => { setTimeout(resolve, 50); });

      const rm = serviceHelperStub.runCommand.getCalls().find((call) => call.args[0] === 'rm');
      expect(rm, 'nothing reclaimed the staging path').to.not.equal(undefined);
      expect(rm.args[1].runAsRoot).to.equal(true);
      expect(rm.args[1].params).to.deep.equal(['-rf', staging.hostPath]);
    });

    it('has the node\'s folders in the volume before an operation that publishes makes its container', async () => {
      const vol = await openSession();
      const staging = await vol.resolve('.flux-op/123e4567-e89b-12d3-a456-426614174000', { allowReserved: true });
      const destination = await vol.resolve('appdata/new.txt');

      await volumeExecutor.run(vol, ['true'], { publish: { staging, destination } });

      sinon.assert.calledOnceWithExactly(requireNodeFolders, vol.mount);
      sinon.assert.callOrder(requireNodeFolders, dockerServiceStub.createContainer);
    });

    it('makes no container for an operation that publishes into a volume with no room for the node\'s folders', async () => {
      requireNodeFolders.rejects(new Error('The node\'s folders could not be made in fluxcomp_myapp: No space left on device'));
      const vol = await openSession();
      const staging = await vol.resolve('.flux-op/123e4567-e89b-12d3-a456-426614174000', { allowReserved: true });
      const destination = await vol.resolve('appdata/new.txt');

      await expect(volumeExecutor.run(vol, ['true'], { publish: { staging, destination } })).to.be.rejectedWith('No space left on device');

      sinon.assert.notCalled(dockerServiceStub.createContainer);
    });

    it('asks for no folder of the node\'s for an operation that publishes nothing', async () => {
      const vol = await openSession();

      await volumeExecutor.run(vol, ['true']);

      sinon.assert.notCalled(requireNodeFolders);
    });

    it('creates the directory of a nested staging entry before the container runs', async () => {
      // zip cannot create its output's parent; the minted directory has to be
      // there before the command is.
      const vol = await openSession();
      const staging = await vol.resolve('.flux-op/123e4567-e89b-12d3-a456-426614174000/backup.zip', { allowReserved: true });
      const destination = await vol.resolve('backup.zip');

      await volumeExecutor.run(vol, ['zip'], { publish: { staging, destination } });

      const mkdir = serviceHelperStub.runCommand.getCalls().find((call) => call.args[0] === 'mkdir');
      expect(mkdir, 'nothing created the staging directory').to.not.equal(undefined);
      expect(mkdir.args[1].runAsRoot).to.equal(true);
      expect(mkdir.args[1].params).to.deep.equal(['-p', `${MOUNT}/.flux-op/123e4567-e89b-12d3-a456-426614174000`]);
      expect(dockerServiceStub.createContainer.calledAfter(serviceHelperStub.runCommand)).to.equal(true);
    });

    it('reclaims the whole minted directory of a nested staging entry', async () => {
      // The scratch the tool wrote beside the entry - zip's temp file above
      // all - goes with the entry, in one rm of the directory FluxOS minted.
      containerStub.wait.resolves({ StatusCode: 2 });
      const vol = await openSession();
      const staging = await vol.resolve('.flux-op/123e4567-e89b-12d3-a456-426614174000/backup.zip', { allowReserved: true });
      const destination = await vol.resolve('backup.zip');

      await expect(volumeExecutor.run(vol, ['zip'], { publish: { staging, destination } })).to.be.rejected;
      await new Promise((resolve) => { setTimeout(resolve, 50); });

      const rm = serviceHelperStub.runCommand.getCalls().find((call) => call.args[0] === 'rm');
      expect(rm, 'nothing reclaimed the staging directory').to.not.equal(undefined);
      expect(rm.args[1].params).to.deep.equal(['-rf', `${MOUNT}/.flux-op/123e4567-e89b-12d3-a456-426614174000`]);
    });

    it('spawns no reclaim for an operation that staged nothing', async () => {
      // A move or a rename publishes the caller's own entry - there is no
      // staging to reclaim, and an rm here would be pointed at nothing.
      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);
      await new Promise((resolve) => { setTimeout(resolve, 50); });

      expect(serviceHelperStub.runCommand.getCalls().some((call) => call.args[0] === 'rm')).to.equal(false);
    });

    it('reports progress to the caller rather than to a response', async () => {
      // No res: the work outlives the request that started it, so progress goes
      // somewhere a poll can read it.
      const lines = [];
      const vol = await openSession();
      await volumeExecutor.run(vol, ['true'], {
        status: 'Copying...',
        onProgress: (line) => lines.push(line),
      });

      expect(lines).to.deep.equal(['Copying...']);
    });
  });

  describe('run - publish options', () => {
    // Everything up to the `--`.
    const flags = (cmd) => {
      const end = cmd.indexOf('--', 1);
      return cmd.slice(0, end === -1 ? cmd.length : end);
    };

    it('makes a file mount\'s name follow its file once the operation has put it in the folder', async () => {
      // eslint-disable-next-line global-require
      const topLevel = require('../../ZelBack/src/services/appSystem/volumeTopLevel');
      // eslint-disable-next-line global-require
      const fileMounts = require('../../ZelBack/src/services/appSystem/fileMounts');
      const openTop = sinon.stub().resolves();
      const turn = sinon.stub(topLevel, 'withTopLevel').callsFake((mount, work) => work(openTop));
      const follows = sinon.stub(fileMounts, 'nameFollowsFolder').resolves();
      const isMount = sinon.stub(fileMounts, 'isMountFile').resolves(true);
      try {
        const vol = await openSession();
        const staging = await vol.resolve('.flux-op/11111111-1111-1111-1111-111111111111', { allowReserved: true });

        await volumeExecutor.run(vol, ['cp'], { publish: { staging, destination: await vol.resolve('file-mounts/settings.json') } });
        sinon.assert.calledOnceWithExactly(turn, vol.mount, sinon.match.func);
        sinon.assert.calledOnceWithExactly(follows, vol.mount, 'settings.json', openTop);

        turn.resetHistory();
        await volumeExecutor.run(vol, ['cp'], { publish: { staging, destination: await vol.resolve('appdata/settings.json') } });
        sinon.assert.notCalled(turn);
      } finally {
        turn.restore();
        follows.restore();
        isMount.restore();
      }
    });

    it('names the volume root for flux-op', async () => {
      const vol = await openSession();
      const staging = await vol.resolve('.flux-op/11111111-1111-1111-1111-111111111111', { allowReserved: true });
      const destination = await vol.resolve('out');

      await volumeExecutor.run(vol, ['cp'], { publish: { staging, destination } });

      const { Cmd } = dockerServiceStub.createContainer.firstCall.args[0];
      expect(flags(Cmd)).to.deep.equal([
        'flux-op', '--root', '/work', '--discard-staging',
        '/work/.flux-op/11111111-1111-1111-1111-111111111111', '/work/out',
      ]);
    });

    // What this refuses is an rm -rf. The staging operand decides what gets
    // registered as live and what reclaimStaging deletes once the container is
    // gone, so an operand that is not one we minted is an instruction to delete
    // whatever it points at - here, the owner's own folder. Nothing else checks
    // it: the containment rules only ask that both operands are inside the
    // volume, and the owner's data is.
    it('refuses a staging operand it did not mint, rather than deriving an rm -rf from it', async () => {
      const vol = await openSession();
      const staging = await vol.resolve('photos');
      const destination = await vol.resolve('out');

      await expect(volumeExecutor.run(vol, ['cp'], { publish: { staging, destination } }))
        .to.be.rejectedWith('must live under a minted staging directory');

      expect(dockerServiceStub.createContainer.called, 'nothing should have been run').to.equal(false);
    });

    it('passes the byte ceiling and link refusal to flux-op', async () => {
      const vol = await openSession();
      const staging = await vol.resolve('.flux-op/22222222-2222-2222-2222-222222222222', { allowReserved: true });
      const destination = await vol.resolve('out');

      await volumeExecutor.run(vol, ['tar', '-xzf', '/work/a.tgz'], {
        publish: { staging, destination }, mkdirStaging: true, maxBytes: 1234.7, dataOnly: true,
      });

      const { Cmd } = dockerServiceStub.createContainer.firstCall.args[0];
      expect(flags(Cmd)).to.deep.equal([
        'flux-op', '--root', '/work', '--discard-staging', '--mkdir',
        '--max-bytes', '1234', '--data-only', '/work/.flux-op/22222222-2222-2222-2222-222222222222', '/work/out',
      ]);
    });

    it('passes the file length ceiling to flux-op only when asked for', async () => {
      const vol = await openSession();
      const staging = await vol.resolve('.flux-op/22222222-2222-2222-2222-222222222222', { allowReserved: true });
      const destination = await vol.resolve('out');

      await volumeExecutor.run(vol, ['tar', '-czf', '/work/a.tgz'], {
        publish: { staging, destination }, maxBytes: 1000, maxFileBytes: 5678.9,
      });

      const { Cmd } = dockerServiceStub.createContainer.firstCall.args[0];
      expect(flags(Cmd)).to.deep.equal([
        'flux-op', '--root', '/work', '--discard-staging',
        '--max-bytes', '1000', '--max-file-bytes', '5678', '/work/.flux-op/22222222-2222-2222-2222-222222222222', '/work/out',
      ]);
    });

    it('passes --merge so a directory result overlays rather than replaces', async () => {
      const vol = await openSession();
      const staging = await vol.resolve('.flux-op/33333333-3333-3333-3333-333333333333', { allowReserved: true });
      const destination = await vol.resolve('out');

      await volumeExecutor.run(vol, ['tar', '-xzf', '/work/a.tgz'], {
        publish: { staging, destination }, mkdirStaging: true, merge: true,
      });

      const { Cmd } = dockerServiceStub.createContainer.firstCall.args[0];
      expect(flags(Cmd)).to.deep.equal([
        'flux-op', '--root', '/work', '--discard-staging', '--mkdir',
        '--merge', '/work/.flux-op/33333333-3333-3333-3333-333333333333', '/work/out',
      ]);
    });

    it('passes --inherit-owner only when asked, so a copy keeps its owners', async () => {
      const vol = await openSession();
      const staging = await vol.resolve('.flux-op/55555555-5555-5555-5555-555555555555', { allowReserved: true });
      const destination = await vol.resolve('out');

      await volumeExecutor.run(vol, ['tar', '-xzf', '/work/a.tgz'], {
        publish: { staging, destination }, mkdirStaging: true, inheritOwner: true,
      });
      await volumeExecutor.run(vol, ['cp'], { publish: { staging, destination } });

      const asked = dockerServiceStub.createContainer.firstCall.args[0].Cmd;
      const notAsked = dockerServiceStub.createContainer.secondCall.args[0].Cmd;
      expect(flags(asked)).to.deep.equal([
        'flux-op', '--root', '/work', '--discard-staging', '--mkdir',
        '--inherit-owner', '/work/.flux-op/55555555-5555-5555-5555-555555555555', '/work/out',
      ]);
      expect(notAsked).to.not.include('--inherit-owner');
    });

    it('passes --parents only when asked, so a publish into a missing folder is still refused', async () => {
      const vol = await openSession();
      const staging = await vol.resolve('.flux-op/66666666-6666-6666-6666-666666666666', { allowReserved: true });
      const destination = await vol.resolve('a/b/out');

      await volumeExecutor.run(vol, ['cp'], { publish: { staging, destination }, parents: true });
      await volumeExecutor.run(vol, ['cp'], { publish: { staging, destination } });

      const asked = dockerServiceStub.createContainer.firstCall.args[0].Cmd;
      const notAsked = dockerServiceStub.createContainer.secondCall.args[0].Cmd;
      expect(flags(asked)).to.deep.equal([
        'flux-op', '--root', '/work', '--discard-staging', '--parents',
        '/work/.flux-op/66666666-6666-6666-6666-666666666666', '/work/a/b/out',
      ]);
      expect(notAsked).to.not.include('--parents');
    });

    it('omits --merge by default, so an occupied directory is never replaced wholesale', async () => {
      const vol = await openSession();
      const staging = await vol.resolve('.flux-op/44444444-4444-4444-4444-444444444444', { allowReserved: true });
      const destination = await vol.resolve('out');

      await volumeExecutor.run(vol, ['cp'], { publish: { staging, destination } });

      const { Cmd } = dockerServiceStub.createContainer.firstCall.args[0];
      expect(Cmd).to.not.include('--merge');
    });

    it('publishes a source in place, with no command and nothing to discard', async () => {
      // How a move and a rename are expressed: the caller's own entry IS the
      // result. --discard-staging must be absent, because that operand is their
      // only copy - and the command after `--` is empty, which flux-op has to
      // accept rather than reject as a usage error.
      const vol = await openSession();
      const source = await vol.resolve('photos');
      const destination = await vol.resolve('out');

      await volumeExecutor.run(vol, [], { publish: { source, destination } });

      const { Cmd } = dockerServiceStub.createContainer.firstCall.args[0];
      expect(Cmd).to.not.include('--discard-staging');
      expect(Cmd[Cmd.length - 1]).to.equal('--');
      expect(flags(Cmd)).to.deep.equal([
        'flux-op', '--root', '/work', '/work/photos', '/work/out',
      ]);
    });

    it('refuses a publish naming both a staging and a source, or neither', async () => {
      const vol = await openSession();
      const one = await vol.resolve('photos');
      const two = await vol.resolve('out');

      await expect(volumeExecutor.run(vol, [], { publish: { staging: one, source: one, destination: two } }))
        .to.be.rejectedWith('exactly one');
      await expect(volumeExecutor.run(vol, [], { publish: { destination: two } }))
        .to.be.rejectedWith('exactly one');
    });
  });

  describe('run - operand handling', () => {
    it('passes a VolumePath as its container path, not its host path', async () => {
      const vol = await openSession();
      const target = await vol.resolve('uploads/photo.jpg');
      await volumeExecutor.run(vol, ['cp', '-a', '-T', target, target]);

      const { Cmd } = dockerServiceStub.createContainer.firstCall.args[0];
      expect(Cmd).to.deep.equal(['cp', '-a', '-T', '/work/uploads/photo.jpg', '/work/uploads/photo.jpg']);
      expect(Cmd.join(' ')).to.not.include(MOUNT);
    });

    it('refuses an absolute operand outside the container work root', async () => {
      // A caller passing a host path has gone round the session.
      const vol = await openSession();
      await expect(volumeExecutor.run(vol, ['cp', '/etc/passwd', '/work/x']))
        .to.be.rejectedWith('Refusing an absolute path operand');
      expect(dockerServiceStub.createContainer.called).to.equal(false);
    });

    it('refuses a session that is not a VolumeSession', async () => {
      await expect(volumeExecutor.run({ mount: MOUNT }, ['true']))
        .to.be.rejectedWith('requires a VolumeSession');
    });
  });

  describe('run - mount assertion', () => {
    it('refuses to bind a volume that is no longer mounted', async () => {
      // Binding an unmounted mountpoint would bind a plain host directory.
      const vol = await openSession();
      deviceHelperStub.listMountedFilesystems.resolves([]);

      await expect(volumeExecutor.run(vol, ['true'])).to.be.rejectedWith('no longer mounted');
      expect(dockerServiceStub.createContainer.called).to.equal(false);
    });
  });

  describe('run - concurrency', () => {
    it('marks a refusal busy, so the HTTP layer can answer 503 rather than a generic error', async () => {
      let release;
      containerStub.wait.returns(new Promise((resolve) => { release = resolve; }));

      const vol = await openSession();
      const first = volumeExecutor.run(vol, ['true']);

      const error = await volumeExecutor.run(await openSession(), ['true']).catch((e) => e);
      expect(error.kind).to.equal('busy');
      expect(error.retryAfterMs).to.be.a('number');

      release({ StatusCode: 0 });
      await first;
    });

    it('assertCapacity refuses without consuming a slot', async () => {
      const vol = await openSession();
      // Called twice: if it took a slot, the second would refuse.
      expect(() => volumeExecutor.assertCapacity(vol)).to.not.throw();
      expect(() => volumeExecutor.assertCapacity(vol)).to.not.throw();
    });

    it('refuses a second operation for the same app rather than queueing it', async () => {
      // Queueing holds the request open behind someone else's long copy until
      // an intermediate proxy kills it, which reads as an unexplained failure.
      let releaseFirst;
      containerStub.wait.returns(new Promise((resolve) => { releaseFirst = resolve; }));

      const vol = await openSession();
      const first = volumeExecutor.run(vol, ['true']);

      await expect(volumeExecutor.run(await openSession(), ['true']))
        .to.be.rejectedWith('Another file operation is already running');

      releaseFirst({ StatusCode: 0 });
      await first;
    });

    it('names the operation the caller is waiting behind', async () => {
      // A refusal that only says "busy" leaves a client retrying blindly. What
      // it is waiting for is knowable, watchable and cancellable, so the
      // refusal carries it.
      const jobRegistry = require('../../ZelBack/src/services/utils/jobRegistry');
      let releaseFirst;
      containerStub.wait.returns(new Promise((resolve) => { releaseFirst = resolve; }));

      const vol = await openSession();
      const first = volumeExecutor.run(vol, ['true']);
      const handle = jobRegistry.start({
        kind: 'fileoperation.copy',
        detail: () => ({ app: vol.identifier }),
      });

      const error = await volumeExecutor.run(await openSession(), ['true']).catch((thrown) => thrown);

      expect(error.kind).to.equal('busy');
      expect(error.operation.jobId).to.equal(handle.jobId);
      expect(error.operation.kind).to.equal('fileoperation.copy');
      expect(error.operation.statusUrl).to.equal(handle.statusUrl);

      jobRegistry.succeed(handle.jobId);
      releaseFirst({ StatusCode: 0 });
      await first;
    });

    it('says how long to wait only when the operation can say', async () => {
      // The same rule this code applies to progress: a denominator is only
      // offered where one is real. A copy that has moved a known fraction in a
      // known time can answer; anything else gets the default rather than an
      // invented number.
      const jobRegistry = require('../../ZelBack/src/services/utils/jobRegistry');
      let releaseFirst;
      containerStub.wait.returns(new Promise((resolve) => { releaseFirst = resolve; }));

      const vol = await openSession();
      const first = volumeExecutor.run(vol, ['true']);

      const measured = jobRegistry.start({
        kind: 'fileoperation.copy',
        detail: () => ({ app: vol.identifier, bytesDone: 1, bytesTotal: 1000 }),
      });
      // A second of it having run, without a second passing: the estimate is
      // rate over elapsed, and a job created microseconds ago has no rate.
      const startedAt = Date.now();
      sinon.stub(Date, 'now').returns(startedAt + 1000);
      const withEstimate = await volumeExecutor.run(await openSession(), ['true']).catch((e) => e);
      Date.now.restore();
      jobRegistry.succeed(measured.jobId);

      const unmeasured = jobRegistry.start({
        kind: 'fileoperation.compress',
        detail: () => ({ app: vol.identifier }),
      });
      const withoutEstimate = await volumeExecutor.run(await openSession(), ['true']).catch((e) => e);
      jobRegistry.succeed(unmeasured.jobId);

      expect(withEstimate.retryAfterMs, 'an operation that can be estimated was not')
        .to.be.above(withoutEstimate.retryAfterMs);
      expect(withoutEstimate.retryAfterMs).to.equal(5000);

      releaseFirst({ StatusCode: 0 });
      await first;
    });

    it('frees the slot once the operation finishes', async () => {
      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);
      await volumeExecutor.run(vol, ['true']);
      expect(dockerServiceStub.createContainer.callCount).to.equal(2);
    });

    it('frees the slot when the operation fails', async () => {
      containerStub.wait.resolves({ StatusCode: 1 });
      const vol = await openSession();
      await expect(volumeExecutor.run(vol, ['false'])).to.be.rejected;

      containerStub.wait.resolves({ StatusCode: 0 });
      await expect(volumeExecutor.run(vol, ['true'])).to.not.be.rejected;
    });

    it('caps concurrent operations across the whole node', async () => {
      const holds = [];
      containerStub.wait.callsFake(() => new Promise((resolve) => holds.push(resolve)));

      // Every volume mounted at once, as on a real node. Repointing a shared
      // stub per session instead would make the assertions depend on when each
      // operation happens to read the mount table.
      deviceHelperStub.listMountedFilesystems.resolves(
        ['appone', 'apptwo', 'appthree'].map((name) => mountRow(`${APPS_FOLDER}fluxcomp_${name}`)),
      );
      const sessionFor = async (appname) => volumeSession.openVolume({ params: { appname, component: 'comp' }, query: {} });

      const a = volumeExecutor.run(await sessionFor('appone'), ['true']);
      const b = volumeExecutor.run(await sessionFor('apptwo'), ['true']);
      // node cap is 2 in this config. The slot is taken synchronously, so this
      // is refused whether or not the first two have reached their container.
      await expect(volumeExecutor.run(await sessionFor('appthree'), ['true']))
        .to.be.rejectedWith('maximum number of file operations');

      // Both must actually be waiting on a container before their waits can be
      // released - there are several awaits between taking a slot and getting
      // there, and counting ticks to guess when would make this a timing test.
      while (holds.length < 2) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setImmediate(resolve); });
      }
      holds.forEach((resolve) => resolve({ StatusCode: 0 }));
      await Promise.all([a, b]);
    });
  });

  describe('reapOrphanedContainers', () => {
    it('removes containers left running by a restart, selected by label', async () => {
      dockerServiceStub.dockerListContainers.resolves([
        { Id: 'fileop-1', Labels: { 'runonflux.role': 'fileop' } },
        { Id: 'app-1', Labels: { 'runonflux.role': 'app' } },
        { Id: 'unlabelled', Labels: {} },
      ]);

      const removed = await volumeExecutor.reapOrphanedContainers();

      expect(removed).to.equal(1);
      expect(dockerServiceStub.appDockerForceRemove.calledOnceWith('fileop-1', false)).to.equal(true);
    });

    it('leaves a container whose operation is still running', async () => {
      // container-1 is registered live for the length of an in-flight run, so
      // only the orphan a previous process left behind is reaped. The API
      // answers before recovery runs, so this is a reachable state, not a
      // hypothetical one.
      let finish;
      containerStub.wait.returns(new Promise((resolve) => { finish = resolve; }));
      const vol = await openSession();
      const running = volumeExecutor.run(vol, ['true']);
      await new Promise((resolve) => { setTimeout(resolve, 30); });

      dockerServiceStub.dockerListContainers.resolves([
        { Id: 'container-1', Labels: { 'runonflux.role': 'fileop' } },
        { Id: 'orphan-1', Labels: { 'runonflux.role': 'fileop' } },
      ]);

      const removed = await volumeExecutor.reapOrphanedContainers();

      expect(removed).to.equal(1);
      expect(dockerServiceStub.appDockerForceRemove.calledWith('orphan-1', false)).to.equal(true);
      expect(dockerServiceStub.appDockerForceRemove.calledWith('container-1', false)).to.equal(false);

      finish({ StatusCode: 0 });
      await running.catch(() => {});
    });
  });

  describe('sweepStagingDirectories', () => {
    // On a real disk, deliberately. What this decides is which names on a volume
    // are the node's own debris, and the volume is a directory the app owner
    // also writes to - so the fixtures have to be real entries rather than a
    // stub's idea of them.
    let tmpRoot;
    let mount;
    let session;
    let sweeper;
    let topLevel;
    let logStub;

    // FluxOS names a staging directory with a randomUUID, so a fixture that is
    // not one is not a fixture for anything this ever sees.
    const ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const OP = `.flux-op/${ID}`;
    // What a release before the staging directory left at the volume root. The
    // sweep is the only thing that will ever reclaim these.
    const LEGACY_OP = `.flux-op-${ID}`;

    const at = (...parts) => nodePath.join(mount, ...parts);
    const exists = (p) => realFs.lstat(p).then(() => true).catch(() => false);
    const write = (name, contents) => realFs.writeFile(at(name), contents);

    beforeEach(async () => {
      tmpRoot = await realFs.mkdtemp(nodePath.join(os.tmpdir(), 'fluxsweep-'));
      // The apps folder for this test IS the temp root, so the containment
      // checks compare against a real directory rather than a fictional one.
      const appsFolder = `${tmpRoot}/`;
      mount = nodePath.join(tmpRoot, 'fluxcomp_myapp');
      await realFs.mkdir(mount);

      const constants = { ...appConstantsStub, appsFolder };
      logStub = {
        info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
      };
      deviceHelperStub.listMountedFilesystems = sinon.stub().resolves([mountRow(mount)]);

      // rm really removes, so "the data is still there" is a claim about the
      // disk rather than about which command was issued.
      serviceHelperStub.runCommand = sinon.stub().callsFake(async (cmd, opts) => {
        if (cmd === 'rm') await realFs.rm(opts.params[1], { recursive: true, force: true });
        return { error: null, stdout: '', stderr: '' };
      });

      const sessions = proxyquire('../../ZelBack/src/services/appSystem/volumeSession', {
        '../syncthingService': { getConfigFolders: sinon.stub().rejects(new Error('syncthing is not asked in a unit test')) },
        '../deviceHelper': deviceHelperStub,
        '../verificationHelper': { verifyPrivilege: sinon.stub().resolves(true) },
        '../IOUtils': { getFolderSize: sinon.stub(), getFileSize: sinon.stub() },
        '../utils/appConstants': constants,
      });

      // work asked for with the volume's top folder open is run
      topLevel = { withTopLevelOpen: sinon.stub().callsFake((mount, work) => work()), requireNodeFolders: sinon.stub().resolves() };

      // No fs stub on this one - that is the whole point of the block.
      sweeper = proxyquire('../../ZelBack/src/services/appSystem/volumeExecutor', {
        config: configStub,
        '../dockerService': dockerServiceStub,
        '../utils/peerImageArchive': peerImageArchiveStub,
        '../deviceHelper': deviceHelperStub,
        '../serviceHelper': serviceHelperStub,
        '../../lib/log': logStub,
        '../utils/appConstants': constants,
        './volumeSession': sessions,
        './volumeTopLevel': topLevel,
      });

      session = sessions.sessionForMountedVolume(mountRow(mount));
    });

    afterEach(async () => {
      if (tmpRoot) await realFs.rm(tmpRoot, { recursive: true, force: true });
    });

    // The whole of what the sweep decides, now that a publish is one atomic
    // exchange. Before, an interrupted publish could leave the caller's data
    // parked under a second name with a marker beside it saying where it
    // belonged, and the sweep had to work out whether the publish had finished.
    // There is no such state any more: whichever side of the exchange a crash
    // lands on, the destination holds something complete and the staging entry
    // holds something disposable.
    it('deletes an incomplete operation - nothing was published and nobody waits', async () => {
      await realFs.mkdir(at(OP), { recursive: true });
      await write(nodePath.join(OP, 'partial'), 'half a copy');

      const { removed } = await sweeper.sweepStagingDirectories(session);

      expect(removed).to.deep.equal([OP]);
      expect(await exists(at(OP))).to.equal(false);
    });

    // The staging root is a path PREFIX, so everything the sweep touches is
    // reached THROUGH it: readdir resolves a link at that name and the rm that
    // follows carries root into whatever it points at. A volume can be carrying
    // one - the name was the owner's to use on an earlier release, and a holder
    // still running one replicates what it has.
    it('removes a staging root that is a link, and takes nothing through it', async () => {
      const victim = nodePath.join(tmpRoot, 'fluxcomp_victim');
      await realFs.mkdir(nodePath.join(victim, ID), { recursive: true });
      await realFs.writeFile(nodePath.join(victim, ID, 'theirs'), 'another volume');
      await realFs.symlink(victim, at('.flux-op'));

      const { removed } = await sweeper.sweepStagingDirectories(session);

      expect(removed).to.deep.equal([]);
      expect(await exists(nodePath.join(victim, ID, 'theirs'))).to.equal(true);
      // The link itself goes: left there it aims the next boot's sweep at the
      // same place, and an operation's mkdir -p at it in the meantime.
      expect(await exists(at('.flux-op'))).to.equal(false);
    });

    it('leaves a staging directory an operation is still writing into', async () => {
      // A live operation's staging survives a sweep, while an orphan from a
      // previous process is reclaimed. Reachable because the API answers before
      // recovery runs, so an operation can be mid-write when the sweep fires.
      const live = session.staging();
      await realFs.mkdir(live.hostPath, { recursive: true });
      await realFs.mkdir(at(OP), { recursive: true });

      let finish;
      containerStub.wait.returns(new Promise((resolve) => { finish = resolve; }));
      const destination = await session.resolve('out');
      const running = sweeper.run(session, ['true'], { publish: { staging: live, destination } });
      await new Promise((resolve) => { setTimeout(resolve, 20); });

      const { removed } = await sweeper.sweepStagingDirectories(session);

      expect(removed).to.deep.equal([OP]);
      expect(await exists(live.hostPath)).to.equal(true);
      expect(await exists(at(OP))).to.equal(false);

      finish({ StatusCode: 0 });
      await running.catch(() => {});
    });

    // MIGRATION. Volumes in the field carry these at their root, and the pass
    // that reads inside the staging directory looks somewhere they are not - so
    // without this they are never reclaimed, stop being hidden, and start
    // replicating to every peer.
    it('reclaims what a release before the staging directory left at the root', async () => {
      await realFs.mkdir(at(LEGACY_OP));
      await write(nodePath.join(LEGACY_OP, 'partial'), 'half a copy');

      const { removed } = await sweeper.sweepStagingDirectories(session);

      expect(removed).to.deep.equal([LEGACY_OP]);
      expect(await exists(at(LEGACY_OP))).to.equal(false);
      sinon.assert.calledOnceWithExactly(topLevel.withTopLevelOpen, session.mount, sinon.match.func);
    });

    it('leaves the top folder fixed when nothing of an earlier release is there', async () => {
      await sweeper.sweepStagingDirectories(session);

      sinon.assert.notCalled(topLevel.withTopLevelOpen);
    });

    it('leaves a user folder that merely starts with the legacy prefix', async () => {
      // That pass reads the owner's namespace, so it keeps the rule the old
      // sweep had: the prefix plus a full identifier, never the prefix alone.
      // It DELETES what it matches, and `.flux-op-backups` is a name somebody
      // may legitimately have chosen.
      await realFs.mkdir(at('.flux-op-backups'));

      const { removed } = await sweeper.sweepStagingDirectories(session);

      expect(removed).to.deep.equal([]);
      expect(await exists(at('.flux-op-backups'))).to.equal(true);
    });

    // The one entry the sweep must never take: it is shared by every operation
    // on this volume, so removing it takes the live ones with it.
    it('never removes the staging directory itself', async () => {
      await realFs.mkdir(at('.flux-op'), { recursive: true });

      const { removed } = await sweeper.sweepStagingDirectories(session);

      expect(removed).to.deep.equal([]);
      expect(await exists(at('.flux-op'))).to.equal(true);
    });

    it('leaves an entry in the staging directory whose name it did not mint', async () => {
      // Everything in there is ours by construction, but a name we did not mint
      // is something we cannot account for - and this deletes what it matches.
      await realFs.mkdir(at('.flux-op', 'scratch'), { recursive: true });

      const { removed } = await sweeper.sweepStagingDirectories(session);

      expect(removed).to.deep.equal([]);
      expect(await exists(at('.flux-op', 'scratch'))).to.equal(true);
    });

    it('leaves everything else on the volume alone', async () => {
      await realFs.mkdir(at('photos'));
      await write('notes.txt', 'mine');
      await write('.stignore', 'backup');

      const { removed } = await sweeper.sweepStagingDirectories(session);

      expect(removed).to.deep.equal([]);
      expect(await exists(at('photos'))).to.equal(true);
      expect(await exists(at('notes.txt'))).to.equal(true);
      expect(await exists(at('.stignore'))).to.equal(true);
    });

    it('reports nothing when the volume cannot be read', async () => {
      await realFs.rm(mount, { recursive: true, force: true });

      expect(await sweeper.sweepStagingDirectories(session)).to.deep.equal({ removed: [] });
      expect(logStub.warn.called).to.equal(true);
    });
  });

  describe('run - byte progress', () => {
    // The container has to outlive at least one tick (progressIntervalMs is 50
    // in this config) for the ticker to read anything.
    const runsFor = (ms) => sinon.stub().returns(
      new Promise((resolve) => { setTimeout(() => resolve({ StatusCode: 0 }), ms); }),
    );

    // blocks as a real lstat reports them: 512-byte units, and a file occupies
    // whole filesystem blocks however few bytes it holds.
    const fileEntry = (size) => ({
      isDirectory: () => false, isFile: () => true, size, blocks: Math.ceil(size / 4096) * 8,
    });

    const operands = async (vol) => ({
      staging: await vol.resolve('.flux-op/22222222-2222-2222-2222-222222222222', { allowReserved: true }),
      destination: await vol.resolve('out'),
    });

    /** statfs answers, in order, as the volume fills. */
    const fills = (...usedBlocks) => {
      const stub = sinon.stub();
      usedBlocks.forEach((used, i) => {
        stub.onCall(i).resolves({ bsize: 4096, blocks: 100000, bfree: 100000 - used });
      });
      stub.resolves({ bsize: 4096, blocks: 100000, bfree: 100000 - usedBlocks[usedBlocks.length - 1] });
      return stub;
    };

    it('reads progress from the filesystem, not by walking the staging tree', async () => {
      // A walk of 20,000 files costs 179ms and repeats every tick; for an app
      // with 30,000 that is a tenth of a core burned to draw a progress bar.
      const vol = await openSession();
      const publish = await operands(vol);
      containerStub.wait = runsFor(180);
      fsStub.statfs = fills(10, 20, 30);
      fsStub.lstat = sinon.stub().resolves(fileEntry(4096));

      const seen = [];
      await volumeExecutor.run(vol, ['cp'], { publish, onBytes: (bytes) => seen.push(bytes) });

      expect(fsStub.statfs.called).to.equal(true);
      // The staging path is never walked while the operation runs. The one
      // lstat call is the final reading, at the destination.
      const walked = fsStub.lstat.getCalls().map((c) => c.args[0]);
      expect(walked.filter((p) => p.includes('22222222-2222-2222-2222-222222222222'))).to.deep.equal([]);
      expect(seen).to.not.deep.equal([]);
    });

    it('reports what the volume has gained since the operation began', async () => {
      // Not what the volume holds: the app's existing data is not this copy's
      // work, so progress is the difference from a baseline taken at the start.
      const vol = await openSession();
      const publish = await operands(vol);
      containerStub.wait = runsFor(180);
      fsStub.statfs = fills(1000, 1010, 1020);

      const seen = [];
      await volumeExecutor.run(vol, ['cp'], { publish, onBytes: (bytes) => seen.push(bytes) });

      // baseline is 1000 blocks; the first tick reads 1010.
      expect(seen[0]).to.equal(10 * 4096);
    });

    it('never reports a negative figure when the app deletes its own data', async () => {
      // The application keeps writing - and deleting - throughout. A volume
      // that shrinks below the baseline would otherwise send a bar backwards.
      const vol = await openSession();
      const publish = await operands(vol);
      containerStub.wait = runsFor(180);
      fsStub.statfs = fills(1000, 900);

      const seen = [];
      await volumeExecutor.run(vol, ['cp'], { publish, onBytes: (bytes) => seen.push(bytes) });

      expect(seen.every((b) => b >= 0), `saw ${JSON.stringify(seen)}`).to.equal(true);
    });

    it('reports what was published once it succeeds, not the last tick', async () => {
      // The running figure is whatever the last tick read, short of the truth by
      // however much was written after it - so without a final reading a
      // completed copy says Succeeded while the bytes say 87%.
      const vol = await openSession();
      const publish = await operands(vol);
      containerStub.wait = runsFor(180);
      fsStub.statfs = fills(1, 2);
      fsStub.lstat = sinon.stub().callsFake(async (p) => (
        p === `${MOUNT}/out` ? fileEntry(9000) : fileEntry(1)
      ));

      const seen = [];
      await volumeExecutor.run(vol, ['cp'], { publish, onBytes: (bytes) => seen.push(bytes) });

      // 9000 bytes occupy three 4096-byte blocks, and occupied is what every
      // other figure in this progress bar is counted in - the running one is
      // the volume's own used-bytes through statfs.
      expect(seen[seen.length - 1], 'the last figure is not the published size').to.equal(12288);
    });

    it('measures the destination for that final reading, because staging is gone by then', async () => {
      const vol = await openSession();
      const publish = await operands(vol);
      containerStub.wait = runsFor(180);
      fsStub.lstat = sinon.stub().resolves(fileEntry(4096));

      await volumeExecutor.run(vol, ['cp'], { publish, onBytes: () => {} });

      const measured = fsStub.lstat.getCalls().map((c) => c.args[0]);
      expect(measured[measured.length - 1]).to.equal(`${MOUNT}/out`);
    });

    it('reports no final figure for an operation that failed', async () => {
      // Nothing was published, so there is nothing at the destination to
      // measure and no figure that would mean anything.
      const vol = await openSession();
      const publish = await operands(vol);
      containerStub.wait = sinon.stub().resolves({ StatusCode: 1 });
      fsStub.lstat = sinon.stub().resolves(fileEntry(4096));

      await expect(volumeExecutor.run(vol, ['cp'], { publish, onBytes: () => {} }))
        .to.be.rejectedWith('exit code 1');

      expect(fsStub.lstat.calledWith(`${MOUNT}/out`)).to.equal(false);
    });

    it('stops reporting when the filesystem cannot be read at all', async () => {
      const vol = await openSession();
      const publish = await operands(vol);
      containerStub.wait = runsFor(180);
      fsStub.statfs = sinon.stub().rejects(new Error('EIO'));
      fsStub.lstat = sinon.stub().resolves(fileEntry(4096));

      const seen = [];
      await volumeExecutor.run(vol, ['cp'], { publish, onBytes: (bytes) => seen.push(bytes) });

      expect(seen).to.deep.equal([]);
    });

    it('still reads the volume for liveness when no caller asked for figures', async () => {
      // A move publishes its source where it stands, so no caller opts into
      // byte figures - but the volume read is ALSO how a stalled operation is
      // noticed, and it must not disappear with the reporting.
      const vol = await openSession();
      const publish = await operands(vol);
      containerStub.wait = runsFor(180);

      await volumeExecutor.run(vol, [], { publish });

      expect(fsStub.statfs.called, 'nothing watched the volume for liveness').to.equal(true);
    });
  });

  describe('run - a container that never starts', () => {
    it('removes it, because AutoRemove only fires for one that ran', async () => {
      // Otherwise it stays on the node: stopped, invisible to the app sweeps
      // because it is correctly labelled as ours, and holding a reference to
      // the executor image that stops anything reclaiming it.
      containerStub.start = sinon.stub().rejects(new Error('no such image'));
      const vol = await openSession();

      await expect(volumeExecutor.run(vol, ['cp'])).to.be.rejectedWith('no such image');

      expect(containerStub.remove.calledOnce, 'the container was left behind').to.equal(true);
      expect(containerStub.remove.firstCall.args[0]).to.deep.equal({ force: true });
    });

    it('leaves no unhandled rejection behind, which would end the process', async () => {
      // The wait-for-exit subscription is opened before start, so a failed
      // start leaves it with nobody listening. Node ends the PROCESS over that,
      // and FluxOS has every app on the node riding on this one.
      const rejections = [];
      const record = (reason) => rejections.push(reason);
      process.on('unhandledRejection', record);

      try {
        containerStub.start = sinon.stub().rejects(new Error('cgroup limit'));
        containerStub.wait = sinon.stub().rejects(new Error('container gone'));
        const vol = await openSession();

        await expect(volumeExecutor.run(vol, ['cp'])).to.be.rejectedWith('cgroup limit');
        // Rejections are delivered on a later turn than the one that made them.
        await new Promise((resolve) => { setTimeout(resolve, 50); });

        expect(rejections, `unhandled: ${rejections.map((r) => r && r.message)}`).to.deep.equal([]);
      } finally {
        process.off('unhandledRejection', record);
      }
    });

    it('frees the app slot, so a failed start does not wedge the queue', async () => {
      // One operation per app: a slot never released means every later request
      // for that app is refused until FluxOS restarts.
      containerStub.start = sinon.stub().rejects(new Error('no such image'));
      const vol = await openSession();
      await expect(volumeExecutor.run(vol, ['cp'])).to.be.rejected;

      // The next one gets as far as its own start rather than being refused.
      containerStub.start = sinon.stub().resolves();
      await volumeExecutor.run(vol, ['true']);
      expect(containerStub.start.called).to.equal(true);
    });

    it('still removes it when the removal itself fails', async () => {
      containerStub.start = sinon.stub().rejects(new Error('no such image'));
      containerStub.remove = sinon.stub().rejects(new Error('already gone'));
      const vol = await openSession();

      // The start failure is what the caller hears about, not the cleanup.
      await expect(volumeExecutor.run(vol, ['cp'])).to.be.rejectedWith('no such image');
    });
  });

  describe('run - what a failure says', () => {
    it('says what the command said, not just its exit code', async () => {
      // "The archive is corrupt", "it expands past the volume" and "it contains
      // a symlink" are three different problems with three different answers,
      // and they all arrived as the same number.
      containerOutput = 'flux-op: result contains links, which are not accepted here\n';
      containerStub.wait = sinon.stub().resolves({ StatusCode: 4 });
      const vol = await openSession();

      await expect(volumeExecutor.run(vol, ['unzip']))
        .to.be.rejectedWith('result contains links');
    });

    it('keeps the exit code alongside it', async () => {
      containerOutput = 'unzip: cannot find zipfile directory\n';
      containerStub.wait = sinon.stub().resolves({ StatusCode: 9 });
      const vol = await openSession();

      await expect(volumeExecutor.run(vol, ['unzip'])).to.be.rejectedWith('exit 9');
    });

    it('names a result stopped at its ceiling as out of space', async () => {
      // Every caller's ceiling is the volume's free space, so this is the
      // answer a caller acts on rather than a number.
      containerOutput = 'flux-op: result reached the 500 byte limit\n';
      containerStub.wait = sinon.stub().resolves({ StatusCode: 3 });
      const vol = await openSession();

      const error = await volumeExecutor.run(vol, ['zip']).catch((e) => e);
      expect(error).to.be.an('error');
      expect(error.code).to.equal('ENOSPC');
      expect(error.message).to.equal('The result is larger than the free space on the volume');
    });

    it('attaches before the container starts, or a fast failure says nothing', async () => {
      // Same reason the exit subscription is opened first: AutoRemove takes the
      // container the moment it exits, and a later attach finds nothing.
      const vol = await openSession();
      await volumeExecutor.run(vol, ['true']);

      expect(containerStub.attach.calledBefore(containerStub.start)).to.equal(true);
    });

    it('keeps the end of a long output, where the reason is', async () => {
      containerOutput = `${'chatter\n'.repeat(2000)}the actual reason`;
      containerStub.wait = sinon.stub().resolves({ StatusCode: 1 });
      const vol = await openSession();

      await expect(volumeExecutor.run(vol, ['tar'])).to.be.rejectedWith('the actual reason');
    });

    it('bounds what it keeps, so a runaway command cannot fill memory', async () => {
      containerOutput = 'x'.repeat(50000);
      containerStub.wait = sinon.stub().resolves({ StatusCode: 1 });
      const vol = await openSession();

      const error = await volumeExecutor.run(vol, ['tar']).catch((e) => e);
      expect(error.message.length).to.be.below(3000);
    });

    it('falls back to the exit code when the command said nothing', async () => {
      containerOutput = '';
      containerStub.wait = sinon.stub().resolves({ StatusCode: 2 });
      const vol = await openSession();

      await expect(volumeExecutor.run(vol, ['tar']))
        .to.be.rejectedWith('failed with exit code 2');
    });

    it('still runs the operation when the output cannot be captured', async () => {
      // Losing the explanation is worse than an exit code alone; failing the
      // operation over it would be worse still.
      containerStub.attach = sinon.stub().rejects(new Error('no such container'));
      const vol = await openSession();

      await volumeExecutor.run(vol, ['true']);
      expect(containerStub.start.called).to.equal(true);
    });
  });

  describe('run - an operation that stops getting anywhere', () => {
    const runsFor = (ms) => stoppableFor(ms);
    const usedBlocks = (n) => ({ bsize: 4096, blocks: 100000, bfree: 100000 - n });

    it('stops one that has written nothing for the whole window', async () => {
      // A wall clock cannot tell a wedged container from a large copy - moving
      // 100 GB legitimately outruns any limit short enough to be useful. What
      // the volume has consumed can, and it is already being read.
      configStub.fluxapps.volumeOperations.stallTimeoutMs = 60;
      const vol = await openSession();
      containerStub.wait = runsFor(600);
      fsStub.statfs = sinon.stub().resolves(usedBlocks(500));

      await expect(volumeExecutor.run(vol, ['cp'], {
        publish: { staging: await vol.resolve('.flux-op/22222222-2222-2222-2222-222222222222', { allowReserved: true }), destination: await vol.resolve('out') },
        onBytes: () => {},
      })).to.be.rejectedWith('making no progress');

      expect(containerStub.stop.called, 'the container was left running').to.equal(true);
    });

    it('reports success when the container publishes after the stall stops it', async () => {
      configStub.fluxapps.volumeOperations.stallTimeoutMs = 60;
      const vol = await openSession();
      containerStub.wait = sinon.stub().returns(
        new Promise((resolve) => { setTimeout(() => resolve({ StatusCode: 0 }), 600); }),
      );
      fsStub.statfs = sinon.stub().resolves(usedBlocks(500));

      await volumeExecutor.run(vol, ['cp'], {
        publish: { staging: await vol.resolve('.flux-op/22222222-2222-2222-2222-222222222222', { allowReserved: true }), destination: await vol.resolve('out') },
        onBytes: () => {},
      });

      expect(containerStub.stop.called, 'FIXTURE: the stall never stopped it').to.equal(true);
    });

    it('leaves one alone while the volume is still moving', async () => {
      configStub.fluxapps.volumeOperations.stallTimeoutMs = 120;
      const vol = await openSession();
      containerStub.wait = runsFor(400);
      let used = 500;
      fsStub.statfs = sinon.stub().callsFake(async () => {
        used += 10;
        return usedBlocks(used);
      });

      await volumeExecutor.run(vol, ['cp'], {
        publish: { staging: await vol.resolve('.flux-op/22222222-2222-2222-2222-222222222222', { allowReserved: true }), destination: await vol.resolve('out') },
        onBytes: () => {},
      });

      expect(containerStub.stop.called, 'a working operation was stopped').to.equal(false);
    });

    it('counts a shrinking volume as progress too', async () => {
      // A delete moves usage DOWN. An operation that is removing data is still
      // an operation that is doing something.
      configStub.fluxapps.volumeOperations.stallTimeoutMs = 120;
      const vol = await openSession();
      containerStub.wait = runsFor(400);
      let used = 5000;
      fsStub.statfs = sinon.stub().callsFake(async () => {
        used -= 10;
        return usedBlocks(used);
      });

      await volumeExecutor.run(vol, ['rm'], {
        publish: { staging: await vol.resolve('.flux-op/22222222-2222-2222-2222-222222222222', { allowReserved: true }), destination: await vol.resolve('out') },
      });

      expect(containerStub.stop.called).to.equal(false);
    });

    it('does not count a slow image fetch against the operation', async () => {
      // Timed from when the container starts. Pulling the image on a cold node
      // takes seconds and is not the operation making no progress.
      configStub.fluxapps.volumeOperations.stallTimeoutMs = 200;
      pulled = false;
      dockerServiceStub.pullImage = sinon.stub().callsFake(() => new Promise((resolve) => {
        setTimeout(() => { pulled = true; resolve(); }, 300);
      }));
      const vol = await openSession();
      containerStub.wait = runsFor(100);
      fsStub.statfs = sinon.stub().resolves(usedBlocks(500));

      await volumeExecutor.run(vol, ['cp'], {
        publish: { staging: await vol.resolve('.flux-op/22222222-2222-2222-2222-222222222222', { allowReserved: true }), destination: await vol.resolve('out') },
      });

      expect(containerStub.stop.called, 'stopped because the image was slow to arrive').to.equal(false);
    });
  });

  describe('run - the application keeps free space', () => {
    const runsFor = (ms) => stoppableFor(ms);
    // bfree stays high throughout: the floor is what the application can still
    // write, which is bavail.
    const freeBytes = (bytes) => ({
      bsize: 4096, blocks: 100000, bfree: 90000, bavail: bytes / 4096,
    });
    const writing = async (vol) => ({
      staging: await vol.resolve('.flux-op/22222222-2222-2222-2222-222222222222', { allowReserved: true }),
      destination: await vol.resolve('out'),
    });

    beforeEach(() => {
      configStub.fluxapps.volumeOperations.minFreeBytes = 64 * 4096;
    });

    afterEach(() => {
      delete configStub.fluxapps.volumeOperations.minFreeBytes;
    });

    // Room when the operation starts, under the floor from then on.
    const fallsUnderTheFloor = () => {
      const statfs = sinon.stub().resolves(freeBytes(10 * 4096));
      statfs.onFirstCall().resolves(freeBytes(1000 * 4096));
      return statfs;
    };

    it('stops an operation writing into staging once free space falls under the floor', async () => {
      const vol = await openSession();
      containerStub.wait = runsFor(600);
      fsStub.statfs = fallsUnderTheFloor();

      const error = await volumeExecutor.run(vol, ['zip'], { publish: await writing(vol) }).catch((e) => e);

      expect(error).to.be.an('error');
      expect(error.code).to.equal('ENOSPC');
      expect(error.message).to.include('keep free space for the application');
      expect(containerStub.stop.called, 'the container was left running').to.equal(true);
    });

    it('reports success when the container publishes after the floor stops it', async () => {
      // flux-op honours a stop only while its command runs; one arriving during
      // the inspect or the publish is ignored and the result is published.
      const vol = await openSession();
      containerStub.wait = sinon.stub().returns(
        new Promise((resolve) => { setTimeout(() => resolve({ StatusCode: 0 }), 600); }),
      );
      fsStub.statfs = fallsUnderTheFloor();

      await volumeExecutor.run(vol, ['zip'], { publish: await writing(vol) });

      expect(containerStub.stop.called, 'FIXTURE: the floor never stopped it').to.equal(true);
    });

    it('refuses an operation writing into staging that starts under the floor', async () => {
      // However short: one finished inside the first tick would otherwise
      // succeed where a longer one is stopped.
      const vol = await openSession();
      containerStub.wait = runsFor(10);
      fsStub.statfs = sinon.stub().resolves(freeBytes(10 * 4096));

      const error = await volumeExecutor.run(vol, ['zip'], { publish: await writing(vol) }).catch((e) => e);

      expect(error).to.be.an('error');
      expect(error.code).to.equal('ENOSPC');
      expect(error.message).to.include('keep free space for the application');
      expect(dockerServiceStub.createContainer.called, 'a container was created').to.equal(false);
    });

    it('starts one that writes nothing into staging under the floor', async () => {
      // A removal is how an owner gives the space back.
      const vol = await openSession();
      fsStub.statfs = sinon.stub().resolves(freeBytes(10 * 4096));

      await volumeExecutor.run(vol, ['rm', '-rf', '/work/old']);

      expect(dockerServiceStub.createContainer.called, 'the removal was refused').to.equal(true);
    });

    it('leaves one alone while the volume has room', async () => {
      const vol = await openSession();
      containerStub.wait = runsFor(300);
      fsStub.statfs = sinon.stub().resolves(freeBytes(1000 * 4096));

      await volumeExecutor.run(vol, ['zip'], { publish: await writing(vol) });

      expect(fsStub.statfs.called, 'nothing read the volume').to.equal(true);
      expect(containerStub.stop.called, 'an operation with room was stopped').to.equal(false);
    });

    it('never stops one that writes nothing into staging', async () => {
      // A removal gives space back; stopping it because the volume is full
      // would keep the application short of the space it is freeing.
      const vol = await openSession();
      containerStub.wait = runsFor(300);
      fsStub.statfs = sinon.stub().resolves(freeBytes(10 * 4096));

      await volumeExecutor.run(vol, ['rm', '-rf', '/work/old']);

      expect(fsStub.statfs.called, 'nothing read the volume').to.equal(true);
      expect(containerStub.stop.called, 'an operation writing nothing was stopped').to.equal(false);
    });
  });

  describe('run - an upload streamed into the container', () => {
    let socket;
    let exit;
    // Sources that never end on their own, destroyed after each test.
    const unended = [];

    // A stand-in for the hijacked duplex socket. Records what reached the
    // container, and reports whether the transfer was ENDED - which is the
    // signal that says "you have everything" - or torn down.
    const makeSocket = () => {
      const received = [];
      const stream = new Writable({
        write(chunk, encoding, callback) { received.push(chunk); callback(); },
      });
      stream.received = received;
      sinon.spy(stream, 'end');
      sinon.spy(stream, 'destroy');
      return stream;
    };

    // A container whose exit is decided by the test rather than resolved up
    // front: the whole point here is which of the transfer and the exit lands
    // first.
    const deferredExit = () => {
      let settle;
      let fail;
      const promise = new Promise((resolve, reject) => { settle = resolve; fail = reject; });
      return { promise, finish: (StatusCode) => settle({ StatusCode }), fail };
    };

    const sending = (chunks) => Readable.from(chunks);

    // Produces forever and never ends, like a client still sending when the
    // container gives up. Paced, because the socket here is a stand-in that
    // accepts instantly - a real one back-pressures, and an unpaced source
    // would fill this process's memory rather than the test's purpose.
    const neverEnds = () => {
      let pacing = null;
      const source = new Readable({
        read() { pacing = setTimeout(() => this.push(Buffer.alloc(16)), 5); },
        destroy(error, callback) {
          clearTimeout(pacing);
          callback(error);
        },
      });
      unended.push(source);
      return source;
    };

    afterEach(() => {
      unended.splice(0).forEach((source) => source.destroy());
    });

    beforeEach(() => {
      socket = makeSocket();
      exit = deferredExit();
      // The container cannot exit before its input closes: dd blocks on read,
      // and flux-op cannot publish before dd exits. That ordering is what makes
      // a truncated upload unpublishable, so the stub obeys it rather than
      // resolving up front and racing the transfer.
      socket.on('finish', () => exit.finish(0));
      containerStub.stop = sinon.stub().callsFake(async () => exit.finish(143));
      // A container removed before it ran has no exit: its wait ends with the container.
      containerStub.remove = sinon.stub().callsFake(async () => exit.fail(new Error('no such container')));
      containerStub.wait = sinon.stub().returns(exit.promise);
      // The two attaches are told apart by what they ask for. Returning the
      // socket for both would let a test pass while the executor attached
      // stdin without hijacking it, which cannot be written to at all.
      containerStub.attach = sinon.stub().callsFake(async (options) => (options.stdin ? socket : 'raw-stream'));
    });

    const upload = async (vol, source, options = {}) => {
      const staging = await vol.resolve('.flux-op/55555555-5555-5555-5555-555555555555', { allowReserved: true });
      const destination = await vol.resolve('uploaded.bin');
      return volumeExecutor.run(vol, [], {
        input: source, publish: { staging, destination }, ...options,
      });
    };

    // A caller sending one byte every 40ms, on a clock the test moves. The
    // executor's ticker and its idle measure run on the same clock, so the rate
    // it judges is exactly this one, however slowly the process itself runs.
    // Sends `bytes` bytes and then ends the input, or never ends it; returns what
    // the upload settled with (null when it resolved).
    // The first byte goes once the executor pipes the input into the container,
    // which it does with its ticker already running. Each step also gives the
    // process one real turn, for the I/O the executor waits on between ticks;
    // only mocha's timeout bounds the wait.
    const trickleOnTheClock = async (clock, trickle, uploading, { bytes = Infinity } = {}) => {
      let settled = false;
      let piped = false;
      socket.once('pipe', () => { piped = true; });
      const outcome = uploading.then(() => null, (error) => error);
      outcome.then(() => { settled = true; });
      const step = async (ms) => {
        await clock.tickAsync(ms);
        await new Promise((resolve) => { setImmediate(resolve); });
      };
      while (!piped && !settled) await step(0); // eslint-disable-line no-await-in-loop
      for (let sent = 0; !settled; sent += 1) {
        if (sent < bytes) trickle.push('.');
        if (sent === bytes) trickle.push(null);
        await step(40); // eslint-disable-line no-await-in-loop
      }
      return outcome;
    };
    const executorClock = () => sinon.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'hrtime'] });

    it('is not stopped while the caller is still sending, however slowly', async () => {
      // A client trickling a small file over a slow link moves no whole
      // filesystem block for minutes, so the volume says nothing is happening
      // while something plainly is. Bytes arriving are the direct evidence, and
      // they are exact where a block is rounded.
      configStub.fluxapps.volumeOperations.stallTimeoutMs = 120;
      // Scaled with the window, the same thousandfold as 120ms stands in for
      // ten minutes: one byte per 40ms is 200 bit/s, over the floor.
      configStub.fluxapps.volumeOperations.minUploadBitsPerSecond = 64;
      // The volume never moves: too little has arrived to fill a block.
      fsStub.statfs = sinon.stub().resolves({ bsize: 4096, blocks: 100000, bfree: 99500 });

      const vol = await openSession();
      const clock = executorClock();
      const trickle = new Readable({ read() {} });
      let outcome;
      try {
        // 20 bytes over 800ms: six windows of 120ms.
        outcome = await trickleOnTheClock(clock, trickle, upload(vol, trickle), { bytes: 20 });
      } finally {
        clock.restore();
      }

      expect(outcome, 'the upload failed').to.equal(null);
      // Without ticks past the window, "not stopped" would say nothing.
      expect(fsStub.statfs.callCount, 'FIXTURE: the ticker never polled').to.be.above(3);
      expect(containerStub.stop.called, 'a caller that was still sending was stopped').to.equal(false);
    });

    it('stops one sending too slowly to ever finish', async () => {
      // The direction that was never tested, which is why the hole shipped: the
      // check above used to accept ANY byte as evidence, so a caller sending
      // one per window kept its slot until the request itself timed out two
      // hours later - and four of those take every file operation slot the node
      // has. The same trickle as above, against a floor it cannot keep.
      configStub.fluxapps.volumeOperations.stallTimeoutMs = 120;
      // 1000 bit/s over a 120ms window asks for 15 bytes. The sender manages 3.
      configStub.fluxapps.volumeOperations.minUploadBitsPerSecond = 1000;
      // The volume never moves either, so the bytes are the only thing that
      // could have spoken for this transfer.
      fsStub.statfs = sinon.stub().resolves({ bsize: 4096, blocks: 100000, bfree: 99500 });

      const vol = await openSession();
      const clock = executorClock();
      // The sender never finishes: only the floor can end this transfer.
      const trickle = new Readable({ read() {} });
      let outcome;
      try {
        outcome = await trickleOnTheClock(clock, trickle, upload(vol, trickle));
      } finally {
        clock.restore();
        trickle.push(null);
      }

      expect(outcome?.message).to.include('under the 1000 bit/s');
      expect(containerStub.stop.called, 'a caller under the floor was left running').to.equal(true);
    });

    it('opens stdin with hijack, before the container starts', async () => {
      const vol = await openSession();
      await upload(vol, sending(['data']));

      const stdinAttach = containerStub.attach.getCalls().find((call) => call.args[0].stdin);
      expect(stdinAttach, 'stdin was never attached').to.not.equal(undefined);
      // Without hijack the attach returns a half-closed response stream and
      // nothing can be written to the container at all.
      expect(stdinAttach.args[0].hijack).to.equal(true);
      expect(stdinAttach.calledBefore(containerStub.start.firstCall)).to.equal(true);
    });

    it('opens the container stdin, which nothing else does', async () => {
      const vol = await openSession();
      await upload(vol, sending(['data']));

      const [options] = dockerServiceStub.createContainer.firstCall.args;
      expect(options.OpenStdin).to.equal(true);
      expect(options.AttachStdin).to.equal(true);
      expect(options.StdinOnce).to.equal(true);
    });

    it('leaves stdin closed for every other operation', async () => {
      const vol = await openSession();
      containerStub.wait = sinon.stub().resolves({ StatusCode: 0 });
      await volumeExecutor.run(vol, ['true']);

      const [options] = dockerServiceStub.createContainer.firstCall.args;
      expect(options.OpenStdin).to.equal(undefined);
    });

    it('tells flux-op to write the stream itself, with no command', async () => {
      const vol = await openSession();
      await upload(vol, sending(['data']), { maxBytes: 4096 });

      const [options] = dockerServiceStub.createContainer.firstCall.args;
      expect(options.Cmd).to.include('--from-stdin');
      expect(options.Cmd).to.include('--discard-staging');
      // The ceiling is enforced as the bytes arrive on this path, so it has to
      // reach flux-op rather than being checked afterwards.
      expect(options.Cmd).to.include('--max-bytes');
      expect(options.Cmd[options.Cmd.indexOf('--max-bytes') + 1]).to.equal('4096');
      // Nothing after the separator: a command reading a stream cannot tell a
      // truncated one from a complete one.
      expect(options.Cmd[options.Cmd.length - 1]).to.equal('--');
    });

    it('delivers what the caller sent, and closes stdin only then', async () => {
      const vol = await openSession();
      await upload(vol, sending(['one', 'two', 'three']));

      expect(Buffer.concat(socket.received).toString()).to.equal('onetwothree');
      // Closing stdin is what tells the container it has everything, so it is
      // sent only when the transfer actually completed.
      expect(socket.end.called).to.equal(true);
    });

    it('stops the container when the upload does not complete, and never closes stdin', async () => {
      const vol = await openSession();
      const source = new Readable({ read() {} });

      const running = upload(vol, source);
      // Once part of the file has reached the container, so this exercises a
      // client that goes away mid-upload rather than one that never connected.
      source.push(Buffer.from('half a file'));
      while (!socket.received.length) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setImmediate(resolve); });
      }
      source.destroy(new Error('client went away'));

      // flux-op traps the stop and reports a cancellation.
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      exit.finish(143);

      await expect(running).to.be.rejectedWith(/did not complete/);
      expect(containerStub.stop.called, 'the container was left running').to.equal(true);
      // Closing it would be indistinguishable from a complete upload, and half
      // a file would be published as though it were whole.
      expect(socket.end.called, 'stdin was closed on a truncated upload').to.equal(false);
    });

    it('does not wait forever when the container refuses mid-stream', async () => {
      // A container that has stopped reading never drains the socket and never
      // errors: the writer stalls and stays there. Every refusal an upload can
      // produce arrives this way.
      const vol = await openSession();
      const source = neverEnds();
      containerOutput = 'flux-op: input is over the 1000 byte limit';

      const running = upload(vol, source, { maxBytes: 1000 });
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      exit.finish(3);

      await expect(running).to.be.rejectedWith(/larger than the free space/);
      // Unpiped rather than destroyed: for an upload this stream belongs to the
      // multipart parser, and destroying it stops the parser consuming the
      // request - so a client still sending can never finish, and never reads
      // the refusal. The caller drains what is left.
      expect(source.destroyed, 'the caller\'s stream was destroyed').to.equal(false);
      expect(socket.destroyed, 'the container socket was left open').to.equal(true);
    });

    it('refuses an upload that is not published through staging', async () => {
      const vol = await openSession();
      const destination = await vol.resolve('uploaded.bin');
      const source = await vol.resolve('somewhere');

      await expect(volumeExecutor.run(vol, [], {
        input: sending(['data']), publish: { source, destination },
      })).to.be.rejectedWith(/requires publishing through staging/);
    });

    it('refuses an upload that also carries a command', async () => {
      const vol = await openSession();
      const staging = await vol.resolve('.flux-op/55555555-5555-5555-5555-555555555555', { allowReserved: true });
      const destination = await vol.resolve('uploaded.bin');

      await expect(volumeExecutor.run(vol, ['cat'], {
        input: sending(['data']), publish: { staging, destination },
      })).to.be.rejectedWith(/takes no command/);
    });

    it('refuses a file length ceiling on an upload, which runs no command', async () => {
      const vol = await openSession();
      const staging = await vol.resolve('.flux-op/55555555-5555-5555-5555-555555555555', { allowReserved: true });
      const destination = await vol.resolve('uploaded.bin');

      await expect(volumeExecutor.run(vol, [], {
        input: sending(['data']), publish: { staging, destination }, maxFileBytes: 1000,
      })).to.be.rejectedWith(/input runs none/);
      expect(dockerServiceStub.createContainer.called, 'a container was created').to.equal(false);
    });

    describe('a volume held against file operations', () => {
      const ID = 'fluxdata_app';

      it('refuses one as busy, with a wait, until it is let go', () => {
        const release = volumeExecutor.reserveVolume(ID);

        let refusal;
        try { volumeExecutor.acquireSlot(ID); } catch (error) { refusal = error; }
        expect(refusal).to.include({ kind: 'busy' });
        expect(refusal.message).to.match(/is in use by the node/);
        expect(refusal.retryAfterMs).to.be.greaterThan(0);

        release();
        volumeExecutor.acquireSlot(ID)();
      });

      it('is not held while one runs on it', () => {
        const ends = volumeExecutor.acquireSlot(ID);
        expect(volumeExecutor.reserveVolume(ID)).to.equal(null);

        ends();
        volumeExecutor.reserveVolume(ID)();
      });

      it('is held once at a time', () => {
        const release = volumeExecutor.reserveVolume(ID);
        expect(volumeExecutor.reserveVolume(ID)).to.equal(null);
        release();
      });

      it('leaves every other volume to its file operations', () => {
        const release = volumeExecutor.reserveVolume(ID);
        volumeExecutor.acquireSlot('fluxother_app')();
        release();
      });
    });

    it('runs inside a slot the caller already holds, without taking a second', async () => {
      const vol = await openSession();
      const release = volumeExecutor.acquireSlot(vol.identifier);

      // maxConcurrentPerApp is 1, so this would be refused if it took its own.
      await upload(vol, sending(['data']), { slotHeld: true });
      release();
    });

    it('closes the socket to dockerd when the container never starts', async () => {
      // Opened before start, so a start that throws leaves a duplex socket to
      // dockerd with nobody holding either end.
      containerStub.start = sinon.stub().rejects(new Error('no such image'));
      const vol = await openSession();

      await expect(upload(vol, sending(['data']))).to.be.rejectedWith(/no such image/);
      expect(socket.destroy.called, 'the hijacked socket was left open').to.equal(true);
    });

    it('closes the socket to dockerd when the operation fails after starting', async () => {
      // A failure other than the start, so the close cannot live on the start's
      // own error path.
      const vol = await openSession();
      const boom = new Error('reporting blew up');

      await expect(upload(vol, sending(['data']), {
        onProgress: () => { throw boom; },
      })).to.be.rejectedWith(/reporting blew up/);
      expect(socket.destroy.called, 'the hijacked socket was left open').to.equal(true);
    });

    it('stops a container it has stopped waiting for', async () => {
      // The slot is released when run() returns. Leaving the container running
      // lets a second operation start on the same app while the first is still
      // writing to the volume.
      const vol = await openSession();

      await expect(upload(vol, sending(['data']), {
        onProgress: () => { throw new Error('reporting blew up'); },
      })).to.be.rejected;
      expect(containerStub.stop.called, 'the container was left running').to.equal(true);
    });
  });

  describe('copyVolume', () => {
    const SOURCE = `${APPS_FOLDER}fluxcomp_myapp`;
    const DESTINATION = `${APPS_FOLDER}.shrink/fluxcomp_myapp`;

    it('mounts the source read-only and the destination writable, nothing else, isolated as a file operation that may keep a setgid bit', async () => {
      await volumeExecutor.copyVolume('comp_myapp', SOURCE, DESTINATION);

      const [options] = dockerServiceStub.createContainer.firstCall.args;
      expect(options.HostConfig.Binds).to.deep.equal([`${SOURCE}:/s:ro`, `${DESTINATION}:/d`]);
      expect(options.HostConfig).to.include({ ReadonlyRootfs: true, NetworkMode: 'none', AutoRemove: true });
      expect(options.HostConfig.CapDrop).to.deep.equal(['ALL']);
      expect(options.HostConfig.CapAdd).to.deep.equal(['CHOWN', 'FOWNER', 'DAC_OVERRIDE', 'FSETID']);
      expect(options.HostConfig.SecurityOpt).to.deep.equal(['no-new-privileges']);
      expect(options.Labels).to.include({ 'runonflux.role': 'fileop', 'runonflux.app': 'comp_myapp' });
      expect(options.Image).to.equal(IMAGE_ID);
    });

    it('runs one rsync pass that keeps owners, links, ACLs, xattrs and holes and deletes what went', async () => {
      await volumeExecutor.copyVolume('comp_myapp', SOURCE, DESTINATION);

      const [{ Cmd }] = dockerServiceStub.createContainer.firstCall.args;
      expect(Cmd).to.deep.equal(['rsync', '-aHAX', '--numeric-ids', '--delete', '--inplace', '--sparse', '-x', '/s/', '/d/']);
    });

    it('with checkSince, also compares the contents of every file whose inode changed since then, rounded out to whole minutes', async () => {
      const clock = sinon.useFakeTimers({ now: 10 * 60000, toFake: ['Date'] });
      try {
        await volumeExecutor.copyVolume('comp_myapp', SOURCE, DESTINATION, { checkSince: 10 * 60000 - 90000 });
      } finally {
        clock.restore();
      }

      const [{ Cmd }] = dockerServiceStub.createContainer.firstCall.args;
      expect(Cmd[0]).to.equal('sh');
      expect(Cmd[2]).to.include('rsync -aHAX --numeric-ids --delete --inplace --sparse -x /s/ /d/ || exit $?');
      expect(Cmd[2]).to.include('find . -xdev -type f -cmin "-$1" -print0 | rsync -aHAX --numeric-ids --delete --inplace --sparse -x --checksum --from0 --files-from=- /s/ /d/');
      expect(Cmd[2]).to.include('set -o pipefail');
      // 90 s ago: within the last 3 minutes, a superset of what changed.
      expect(Cmd.slice(3)).to.deep.equal(['copy', '3']);
    });

    it('answers rsync\'s exit status and output', async () => {
      containerStub.wait = sinon.stub().resolves({ StatusCode: 24 });
      containerOutput = 'file has vanished: "/s/tmp.log"';

      const result = await volumeExecutor.copyVolume('comp_myapp', SOURCE, DESTINATION);

      expect(result).to.deep.equal({ exitCode: 24, output: 'file has vanished: "/s/tmp.log"' });
    });

    it('is not reaped as an orphan while it runs', async () => {
      let finish;
      containerStub.wait = sinon.stub().returns(new Promise((resolve) => { finish = resolve; }));
      dockerServiceStub.dockerListContainers.resolves([{ Id: 'container-1', Labels: { 'runonflux.role': 'fileop' } }]);

      const copying = volumeExecutor.copyVolume('comp_myapp', SOURCE, DESTINATION);
      await settleTick();
      await settleTick();
      expect(await volumeExecutor.reapOrphanedContainers()).to.equal(0);

      finish({ StatusCode: 0 });
      await copying;
      expect(await volumeExecutor.reapOrphanedContainers()).to.equal(1);
    });

    it('stops the container once the caller cancels', async () => {
      let canceled = false;
      containerStub.wait = stoppableFor(10000);

      const copying = volumeExecutor.copyVolume('comp_myapp', SOURCE, DESTINATION, { isCanceled: () => canceled });
      await settleTick();
      canceled = true;
      const result = await copying;

      expect(containerStub.stop.called).to.equal(true);
      expect(result.exitCode).to.equal(143);
    });

    it('removes a container that never started', async () => {
      containerStub.start.rejects(new Error('no such image'));

      await expect(volumeExecutor.copyVolume('comp_myapp', SOURCE, DESTINATION)).to.be.rejectedWith('no such image');
      expect(containerStub.remove.calledWith({ force: true })).to.equal(true);
    });
  });

  describe('runOnHeldVolume', () => {
    const MOUNT = `${APPS_FOLDER}fluxcomp_myapp`;
    const gone = () => Object.assign(new Error('no such container'), { statusCode: 404 });

    beforeEach(() => {
      dockerServiceStub.isContainerNotFound = (error) => error?.statusCode === 404;
      containerStub.inspect = sinon.stub().rejects(gone());
    });

    it('mounts the volume and nothing else, isolated as a file operation that may put back a setgid bit and a device node', async () => {
      await volumeExecutor.runOnHeldVolume('fluxcomp_myapp', MOUNT, ['tar', '--numeric-owner', '-xzf', '/work/backup/local/backup_comp.tar.gz', '-C', '/work/appdata']);

      const [options] = dockerServiceStub.createContainer.firstCall.args;
      expect(options.HostConfig.Binds).to.deep.equal([`${MOUNT}:/work`]);
      expect(options.HostConfig).to.include({ ReadonlyRootfs: true, NetworkMode: 'none', AutoRemove: true });
      expect(options.HostConfig.CapDrop).to.deep.equal(['ALL']);
      expect(options.HostConfig.CapAdd).to.deep.equal(['CHOWN', 'FOWNER', 'DAC_OVERRIDE', 'FSETID', 'MKNOD']);
      expect(options.HostConfig.SecurityOpt).to.deep.equal(['no-new-privileges']);
      expect(options.Labels).to.include({ 'runonflux.role': 'fileop', 'runonflux.app': 'fluxcomp_myapp' });
      expect(options.Image).to.equal(IMAGE_ID);
      expect(options.Cmd).to.deep.equal(['tar', '--numeric-owner', '-xzf', '/work/backup/local/backup_comp.tar.gz', '-C', '/work/appdata']);
    });

    it('runs under the weight of a file operation and no CPU ceiling', async () => {
      await volumeExecutor.runOnHeldVolume('fluxcomp_myapp', MOUNT, ['true']);

      const [{ HostConfig }] = dockerServiceStub.createContainer.firstCall.args;
      expect(HostConfig).to.not.have.property('NanoCPUs');
      expect(HostConfig.CpuShares).to.be.a('number');
      expect(HostConfig.Memory).to.be.a('number');
    });

    it('answers the command\'s exit status and what it printed', async () => {
      containerStub.wait = sinon.stub().resolves({ StatusCode: 2 });
      containerOutput = 'tar: Unexpected EOF in archive';

      const result = await volumeExecutor.runOnHeldVolume('fluxcomp_myapp', MOUNT, ['tar', '-tzf', '/work/a']);

      expect(result).to.deep.equal({ exitCode: 2, output: 'tar: Unexpected EOF in archive' });
    });

    it('returns only once docker holds no such container', async () => {
      let answer;
      containerStub.inspect = sinon.stub().returns(new Promise((resolve, reject) => { answer = reject; }));
      let returned = false;

      const running = volumeExecutor.runOnHeldVolume('fluxcomp_myapp', MOUNT, ['true']).then(() => { returned = true; });
      await settleTick();
      await settleTick();

      sinon.assert.calledWith(containerStub.remove, { force: true });
      expect(returned).to.equal(false);

      answer(gone());
      await running;
      expect(returned).to.equal(true);
    });

    it('waits for docker to finish removing a container it still holds', async () => {
      containerStub.inspect = sinon.stub().resolves({ State: { Status: 'removing' } });
      const waits = [];
      containerStub.wait = sinon.stub().callsFake(async (options) => { waits.push(options.condition); return { StatusCode: 0 }; });

      await volumeExecutor.runOnHeldVolume('fluxcomp_myapp', MOUNT, ['true']);

      expect(waits).to.deep.equal(['next-exit', 'removed']);
    });

    it('throws when docker cannot say the container is gone, whatever the command returned', async () => {
      containerStub.inspect = sinon.stub().rejects(Object.assign(new Error('socket hang up'), { statusCode: 500 }));

      await expect(volumeExecutor.runOnHeldVolume('fluxcomp_myapp', MOUNT, ['true']))
        .to.be.rejectedWith('could not be shown to be gone: socket hang up');
    });

    it('kills the container when its run is aborted, and throws', async () => {
      const controller = new AbortController();
      let finish;
      containerStub.wait = sinon.stub().callsFake((options) => (options.condition === 'next-exit'
        ? new Promise((resolve) => { finish = resolve; })
        : Promise.resolve({ StatusCode: 0 })));
      containerStub.kill = sinon.stub().callsFake(async () => { finish({ StatusCode: 137 }); });

      const running = volumeExecutor.runOnHeldVolume('fluxcomp_myapp', MOUNT, ['tar', '-xzf', '/work/a'], { signal: controller.signal });
      await settleTick();
      await settleTick();
      controller.abort(new Error('the app is being removed'));

      await expect(running).to.be.rejectedWith('the app is being removed');
      sinon.assert.calledOnce(containerStub.kill);
      sinon.assert.calledWith(containerStub.remove, { force: true });
    });

    it('makes no container for a run that is aborted already', async () => {
      const controller = new AbortController();
      controller.abort(new Error('the app is being removed'));

      await expect(volumeExecutor.runOnHeldVolume('fluxcomp_myapp', MOUNT, ['true'], { signal: controller.signal }))
        .to.be.rejectedWith('the app is being removed');

      sinon.assert.notCalled(dockerServiceStub.createContainer);
    });

    it('does not start its container for a run aborted while the container was being made, and removes it', async () => {
      const controller = new AbortController();
      const made = dockerServiceStub.createContainer;
      dockerServiceStub.createContainer = sinon.stub().callsFake(async (...args) => {
        controller.abort(new Error('the app is being removed'));
        return made(...args);
      });
      containerStub.start = sinon.stub().resolves();

      await expect(volumeExecutor.runOnHeldVolume('fluxcomp_myapp', MOUNT, ['tar', '-czf', '/work/a'], { signal: controller.signal }))
        .to.be.rejectedWith('the app is being removed');

      sinon.assert.notCalled(containerStub.start);
      sinon.assert.calledWith(containerStub.remove, { force: true });
    });

    it('removes the container it made when docker will not start it', async () => {
      containerStub.start = sinon.stub().rejects(new Error('no space left on device'));

      await expect(volumeExecutor.runOnHeldVolume('fluxcomp_myapp', MOUNT, ['true'])).to.be.rejectedWith('no space left on device');

      sinon.assert.calledWith(containerStub.remove, { force: true });
    });

    it('is not reaped as an orphan, nor removed as a leftover, while it runs', async () => {
      let finish;
      containerStub.wait = sinon.stub().callsFake((options) => (options.condition === 'next-exit'
        ? new Promise((resolve) => { finish = resolve; })
        : Promise.resolve({ StatusCode: 0 })));
      dockerServiceStub.dockerListContainers.resolves([{ Id: 'container-1', Labels: { 'runonflux.role': 'fileop', 'runonflux.app': 'fluxcomp_myapp' } }]);

      const running = volumeExecutor.runOnHeldVolume('fluxcomp_myapp', MOUNT, ['true']);
      await settleTick();
      await settleTick();
      expect(await volumeExecutor.reapOrphanedContainers()).to.equal(0);
      await volumeExecutor.removeLeftoverContainers('fluxcomp_myapp');
      sinon.assert.notCalled(dockerServiceStub.appDockerForceRemove);

      finish({ StatusCode: 0 });
      await running;
    });
  });

  describe('removeLeftoverContainers', () => {
    beforeEach(() => {
      dockerServiceStub.isContainerNotFound = (error) => error?.statusCode === 404;
    });

    it('removes the file-operation containers on that component\'s volume, and no other container', async () => {
      dockerServiceStub.dockerListContainers.resolves([
        { Id: 'left-1', Labels: { 'runonflux.role': 'fileop', 'runonflux.app': 'fluxcomp_myapp' } },
        { Id: 'other-volume', Labels: { 'runonflux.role': 'fileop', 'runonflux.app': 'fluxcomp_other' } },
        { Id: 'the-app-itself', Labels: { 'runonflux.app': 'fluxcomp_myapp' } },
        { Id: 'unlabelled' },
      ]);

      await volumeExecutor.removeLeftoverContainers('fluxcomp_myapp');

      expect(dockerServiceStub.appDockerForceRemove.args).to.deep.equal([['left-1', false]]);
      sinon.assert.calledWith(dockerServiceStub.dockerListContainers, true);
    });

    it('waits out a removal docker has already begun, as of an operation that has just ended', async () => {
      dockerServiceStub.dockerListContainers.resolves([{ Id: 'left-1', Labels: { 'runonflux.role': 'fileop', 'runonflux.app': 'fluxcomp_myapp' } }]);
      dockerServiceStub.appDockerForceRemove.rejects(Object.assign(new Error('removal of container left-1 is already in progress'), { statusCode: 409 }));
      let gone;
      const removing = { wait: sinon.stub().returns(new Promise((resolve) => { gone = resolve; })) };
      dockerServiceStub.getDockerContainer = sinon.stub().withArgs('left-1').returns(removing);

      let settled = false;
      const taking = volumeExecutor.removeLeftoverContainers('fluxcomp_myapp').then(() => { settled = true; });
      await settleTick();
      await settleTick();
      expect(settled, 'before docker has removed it').to.equal(false);
      sinon.assert.calledWith(removing.wait, sinon.match({ condition: 'removed', abortSignal: sinon.match.instanceOf(AbortSignal) }));

      gone({ StatusCode: 0 });
      await taking;
    });

    it('refuses the volume when docker has not ended a removal it began by the deadline of a docker request', async () => {
      dockerServiceStub.dockerListContainers.resolves([{ Id: 'left-1', Labels: { 'runonflux.role': 'fileop', 'runonflux.app': 'fluxcomp_myapp' } }]);
      dockerServiceStub.appDockerForceRemove.rejects(Object.assign(new Error('removal of container left-1 is already in progress'), { statusCode: 409 }));
      // as docker-modem ends a request whose signal has fired
      const removing = { wait: sinon.stub().rejects(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })) };
      dockerServiceStub.getDockerContainer = sinon.stub().withArgs('left-1').returns(removing);

      await expect(volumeExecutor.removeLeftoverContainers('fluxcomp_myapp')).to.be.rejectedWith('aborted due to timeout');
    });

    it('takes one that went between the listing and its removal as removed', async () => {
      dockerServiceStub.dockerListContainers.resolves([{ Id: 'left-1', Labels: { 'runonflux.role': 'fileop', 'runonflux.app': 'fluxcomp_myapp' } }]);
      dockerServiceStub.appDockerForceRemove.rejects(Object.assign(new Error('no such container'), { statusCode: 404 }));

      await volumeExecutor.removeLeftoverContainers('fluxcomp_myapp');
    });

    it('throws when one could not be removed: the volume is not free to take', async () => {
      dockerServiceStub.dockerListContainers.resolves([{ Id: 'left-1', Labels: { 'runonflux.role': 'fileop', 'runonflux.app': 'fluxcomp_myapp' } }]);
      dockerServiceStub.appDockerForceRemove.rejects(new Error('removal in progress'));

      await expect(volumeExecutor.removeLeftoverContainers('fluxcomp_myapp')).to.be.rejectedWith('removal in progress');
    });
  });
});
