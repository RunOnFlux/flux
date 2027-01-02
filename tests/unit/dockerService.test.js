// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const chai = require('chai');
const config = require('config');
const net = require('node:net');
const os = require('node:os');
const chaiAsPromised = require('chai-as-promised').default;
const Dockerode = require('dockerode');
const sinon = require('sinon');
const path = require('path');
const fs = require('fs');
const { PassThrough } = require('stream');
const dockerService = require('../../ZelBack/src/services/dockerService');
const volumeTopLevel = require('../../ZelBack/src/services/appSystem/volumeTopLevel');
const fileMounts = require('../../ZelBack/src/services/appSystem/fileMounts');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const nodeSigner = require('../../ZelBack/src/services/utils/nodeSigner');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const log = require('../../ZelBack/src/lib/log');
const LogFrameDecoder = require('../../ZelBack/src/services/utils/logFrameDecoder');

// Docker's own answers, recorded by tests/unit/fixtures/docker/record.js. The functions
// below resolve a container by name, send one request and return the response unchanged,
// so what they do is which container they resolve and which options they send. The
// recorded bodies carry docker's real shapes for the responses that get handed back.
const websiteContainer = require('./fixtures/docker/container-listing.live.json');
const websiteImage = require('./fixtures/docker/image-listing.live.json');
const inspectResponse = require('./fixtures/docker/inspect.live.json');
const statsResponse = require('./fixtures/docker/stats.live.json');
const changesResponse = require('./fixtures/docker/changes.live.json');
const topResponse = require('./fixtures/docker/top.live.json');
const recordedLogFrames = require('./fixtures/docker/logs.live.json');

chai.use(chaiAsPromised);
const { expect } = chai;

describe('dockerService tests', () => {
  // Everything that acts on a container reaches it through getDockerContainerByIdOrName,
  // which asks docker for the listing and matches the name exactly. Stubbing the listing
  // is what lets a test about start, stop, logs or top be about start, stop, logs or top.
  function stubContainerListing() {
    return sinon.stub(Dockerode.prototype, 'listContainers').resolves([websiteContainer]);
  }

  describe('getDockerContainer tests', () => {
    it('should return a container with a proper ID', async () => {
      const dockerContainer = await dockerService.getDockerContainer('46274c58c9a969e93c1f91a057f0a371c7b952e31a7aec73839afe1433fdee94');

      expect(dockerContainer.id).to.be.a('string');
      expect(dockerContainer.defaultOptions).to.exist;
      expect(dockerContainer.modem).to.exist;
    });
  });

  describe('getAppIdentifier tests', () => {
    it('should return the same name if starts with "flux"', async () => {
      const appName = 'fluxTesting';

      const result = dockerService.getAppIdentifier(appName);

      expect(result).to.equal(appName);
    });

    it('should return the same name if starts with "zel"', async () => {
      const appName = 'zelTesting';

      const result = dockerService.getAppIdentifier(appName);

      expect(result).to.equal(appName);
    });

    // KadenaChainWebNode and FoldingAtHomeB were once forced to a zel prefix;
    // neither is registered anywhere and the volumes they named are long gone,
    // so they take the flux prefix like every other name. This guards against
    // the special-case being reintroduced.
    it('gives the formerly zel-prefixed names the flux prefix like any other', async () => {
      expect(dockerService.getAppIdentifier('KadenaChainWebNode')).to.equal('fluxKadenaChainWebNode');
      expect(dockerService.getAppIdentifier('FoldingAtHomeB')).to.equal('fluxFoldingAtHomeB');
    });

    it('should add "flux" to app identifier with any other name', async () => {
      const appName = 'testing1234';
      const expected = 'fluxtesting1234';

      const result = dockerService.getAppIdentifier(appName);

      expect(result).to.equal(expected);
    });

    it('should handle empty app name', async () => {
      const appName = '';
      const expected = 'flux';

      const result = dockerService.getAppIdentifier(appName);

      expect(result).to.equal(expected);
    });
  });

  describe('getBaseAppName tests', () => {
    it('should strip the "flux" prefix', async () => {
      expect(dockerService.getBaseAppName('fluxdb_App')).to.equal('db_App');
    });

    it('should strip the "zel" prefix', async () => {
      expect(dockerService.getBaseAppName('zelKadenaChainWebNode')).to.equal('KadenaChainWebNode');
    });

    it('should return a bare identifier unchanged', async () => {
      expect(dockerService.getBaseAppName('db_App')).to.equal('db_App');
    });

    it('should round-trip getAppIdentifier for compose and plain names', async () => {
      ['db_App', 'testing1234', 'KadenaChainWebNode', 'FoldingAtHomeB'].forEach((bare) => {
        expect(dockerService.getBaseAppName(dockerService.getAppIdentifier(bare))).to.equal(bare);
      });
    });
  });

  describe('isAppContainer tests', () => {
    it('accepts an app container by its label', () => {
      expect(dockerService.isAppContainer({
        Names: ['/anything'], Labels: { 'runonflux.role': 'app' },
      })).to.equal(true);
    });

    it('rejects a container FluxOS runs for its own purposes', () => {
      // The whole point: a sweep that reclaims orphaned apps must not reach
      // these, whatever they happen to be called.
      expect(dockerService.isAppContainer({
        Names: ['/fluxfileop-abc123'], Labels: { 'runonflux.role': 'fileop' },
      })).to.equal(false);
    });

    it('prefers the label over the name prefix when both are present', () => {
      expect(dockerService.isAppContainer({
        Names: ['/fluxcomp_myapp'], Labels: { 'runonflux.role': 'fileop' },
      })).to.equal(false);
    });

    it('falls back to the name prefix for containers created before labels shipped', () => {
      expect(dockerService.isAppContainer({ Names: ['/fluxcomp_myapp'] })).to.equal(true);
      expect(dockerService.isAppContainer({ Names: ['/zelcomp_myapp'], Labels: {} })).to.equal(true);
    });

    it('rejects a container that is neither labelled nor flux-named', () => {
      expect(dockerService.isAppContainer({ Names: ['/watchtower'] })).to.equal(false);
      expect(dockerService.isAppContainer({})).to.equal(false);
    });
  });

  describe('isFluxOwnedContainer tests', () => {
    it('claims a container FluxOS runs for itself, whatever docker named it', () => {
      // The distinction from isAppContainer, and the reason both exist: this
      // one is false about an executor container, and a sweep phrased as "stop
      // what is not an app" would therefore stop the node's own work.
      const executor = { Names: ['/adoring_borg'], Labels: { 'runonflux.role': 'fileop' } };

      expect(dockerService.isFluxOwnedContainer(executor)).to.equal(true);
      expect(dockerService.isAppContainer(executor)).to.equal(false);
    });

    it('claims an app container', () => {
      expect(dockerService.isFluxOwnedContainer({
        Names: ['/anything'], Labels: { 'runonflux.role': 'app' },
      })).to.equal(true);
    });

    it('falls back to the name prefix for containers created before labels shipped', () => {
      expect(dockerService.isFluxOwnedContainer({ Names: ['/fluxcomp_myapp'] })).to.equal(true);
      expect(dockerService.isFluxOwnedContainer({ Names: ['/zelcomp_myapp'], Labels: {} })).to.equal(true);
    });

    it('disclaims a container nobody here created', () => {
      expect(dockerService.isFluxOwnedContainer({ Names: ['/watchtower'] })).to.equal(false);
      expect(dockerService.isFluxOwnedContainer({})).to.equal(false);
    });
  });

  describe('getAppDockerNameIdentifier tests', () => {
    it('should add /flux/ if name starts with "/"', async () => {
      const appName = '/Testing';
      const expected = '/flux/Testing';

      const result = dockerService.getAppDockerNameIdentifier(appName);

      expect(result).to.equal(expected);
    });

    it('should add "/flux" to app identifier with any other name', async () => {
      const appName = 'testing1234';
      const expected = '/fluxtesting1234';

      const result = dockerService.getAppDockerNameIdentifier(appName);

      expect(result).to.equal(expected);
    });

    it('should handle empty app name', async () => {
      const appName = '';
      const expected = '/flux';

      const result = dockerService.getAppDockerNameIdentifier(appName);

      expect(result).to.equal(expected);
    });
  });

  // A network as dockerode hands one back: its calls are on the prototype, so a
  // test stubs what it asks of it without a daemon.
  const networkProto = Object.getPrototypeOf(new Dockerode().getNetwork('proto'));
  const volumeProto = Object.getPrototypeOf(new Dockerode().getVolume('proto'));
  // dockerode's Network#inspect and Image#inspect pass no deadline on, so those
  // reads go to docker-modem itself, and a test answers them there by request path.
  const { modem } = dockerService.getDockerContainer('any');
  function answerReads(answer) {
    return sinon.stub(modem, 'dial').callsFake((request, callback) => {
      Promise.resolve(request.path).then(answer).then((data) => callback(null, data), callback);
    });
  }
  // The container firewall reads docker's networks before it applies the rules.
  const noAppNetworks = () => sinon.stub(Dockerode.prototype, 'listNetworks').resolves([]);

  describe('dockerCreateNetwork tests', () => {
    let egress;

    beforeEach(() => {
      egress = sinon.stub(fluxNetworkHelper, 'applyContainerEgressRules').resolves(true);
      noAppNetworks();
    });

    afterEach(() => {
      sinon.restore();
    });

    it('creates the network docker is asked for, then applies the container firewall', async () => {
      const created = new Dockerode().getNetwork('3f2c');
      const create = sinon.stub(Dockerode.prototype, 'createNetwork').resolves(created);

      const network = await dockerService.dockerCreateNetwork({ name: 'Testnetwork' });

      expect(network).to.equal(created);
      sinon.assert.calledOnceWithExactly(create, { name: 'Testnetwork', abortSignal: sinon.match.instanceOf(AbortSignal) });
      sinon.assert.calledOnce(egress);
      expect(egress.calledAfter(create), 'the firewall was applied before the network existed').to.equal(true);
    });
  });

  describe('dockerRemoveNetwork tests', () => {
    let egress;

    beforeEach(() => {
      egress = sinon.stub(fluxNetworkHelper, 'applyContainerEgressRules').resolves(true);
      noAppNetworks();
    });

    afterEach(() => {
      sinon.restore();
    });

    it('removes the network and applies the container firewall again', async () => {
      // docker answers a removal with an empty body
      const remove = sinon.stub(networkProto, 'remove').resolves(Buffer.alloc(0));

      const result = await dockerService.dockerRemoveNetwork(new Dockerode().getNetwork('Testnetwork'));

      expect(result).to.be.instanceOf(Buffer);
      expect(result).to.be.empty;
      sinon.assert.calledOnce(remove);
      expect(egress.calledAfter(remove), 'the firewall was applied before the network was gone').to.equal(true);
    });
  });

  describe('dockerNetworkInspect tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('returns what docker reports of the network', async () => {
      const reported = { Name: 'Testnetwork', Id: '3f2c', EnableIPv6: false };
      const dial = answerReads(() => reported);

      expect(await dockerService.dockerNetworkInspect(new Dockerode().getNetwork('Testnetwork'))).to.equal(reported);
      expect(dial.firstCall.args[0].path).to.equal('/networks/Testnetwork?');
    });
  });

  describe('dockerListContainers tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('returns the listing docker answered with', async () => {
      const listing = [websiteContainer];
      sinon.stub(Dockerode.prototype, 'listContainers').resolves(listing);

      const result = await dockerService.dockerListContainers();

      expect(result).to.equal(listing);
    });

    it('passes every listing option through to docker', async () => {
      // `all` decides whether a stopped app container is visible at all, and a caller
      // told there is none treats the app as gone.
      const list = sinon.stub(Dockerode.prototype, 'listContainers').resolves([]);

      await dockerService.dockerListContainers(true, 5, true, 'somefilter');

      expect(list.firstCall.args[0]).to.deep.equal({
        all: true, limit: 5, size: true, filter: 'somefilter',
      });
    });
  });

  describe('dockerListImages tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('returns the image list docker answered with', async () => {
      const listing = [websiteImage];
      sinon.stub(Dockerode.prototype, 'listImages').resolves(listing);

      const result = await dockerService.dockerListImages();

      expect(result).to.equal(listing);
    });
  });

  describe('dockerContainerInspect tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('inspects the container the name resolves to', async () => {
      sinon.stub(Dockerode.prototype, 'listContainers').resolves([websiteContainer]);
      const inspect = sinon.stub(Dockerode.Container.prototype, 'inspect').resolves(inspectResponse);

      const result = await dockerService.dockerContainerInspect('website');

      expect(inspect.thisValues[0].id, 'inspected a container other than the one named').to.equal(websiteContainer.Id);
      expect(result).to.equal(inspectResponse);
    });

    it('forwards the inspect options it was given', async () => {
      sinon.stub(Dockerode.prototype, 'listContainers').resolves([websiteContainer]);
      const inspect = sinon.stub(Dockerode.Container.prototype, 'inspect').resolves(inspectResponse);

      await dockerService.dockerContainerInspect('website', { size: true });

      expect(inspect.firstCall.args[0]).to.deep.equal({ size: true });
    });

    it('should throw error if the container does not exist', async () => {
      sinon.stub(Dockerode.prototype, 'listContainers').resolves([websiteContainer]);

      await expect(dockerService.dockerContainerInspect('testing1234')).to.eventually.be.rejectedWith('Container testing1234 not found');
    });
  });

  describe('containerImageMatch tests', () => {
    // nginx:1.27-alpine as docker reports it: the index, its linux/amd64 manifest
    // and that image's config digest, which is the image id on the classic store;
    // the rest stand for any other manifest or image.
    const INDEX = 'sha256:65645c7bb6a0661892a8b03b89d0743208a18dd2f3f17a54ef4b76fb8e2f2a10';
    const AMD64_MANIFEST = 'sha256:62223d644fa234c3a1cc785ee14242ec47a77364226f1c811d2f669f96dc2ac8';
    const ARM64_MANIFEST = `sha256:${'a'.repeat(64)}`;
    const CONFIG = 'sha256:6769dc3a703c719c1d2756bda113659be28ae16cf0da58dd5fd823d6b9a050ea';
    const OTHER = `sha256:${'b'.repeat(64)}`;
    const REPUBLISHED_INDEX = `sha256:${'c'.repeat(64)}`;

    // classic: no manifest descriptor, the image id is the config digest
    const classicContainer = { ...inspectResponse, Image: CONFIG, ImageManifestDescriptor: undefined };
    // containerd: the image id is the index it was pulled by, and the descriptor
    // names the platform manifest the container was created from
    const containerdContainer = {
      ...inspectResponse,
      Image: INDEX,
      ImageManifestDescriptor: {
        mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: AMD64_MANIFEST, size: 2575, platform: { architecture: 'amd64', os: 'linux' },
      },
    };
    const manifestEntry = (id) => ({ ID: id, Kind: 'image', Available: true });

    // every docker client shares the modem's prototype: the request docker receives
    const modem = Object.getPrototypeOf(new Dockerode().modem);

    function stubDocker(container, image) {
      sinon.stub(Dockerode.prototype, 'listContainers').resolves([websiteContainer]);
      sinon.stub(Dockerode.Container.prototype, 'inspect').resolves(container);
      return sinon.stub(modem, 'dial').callsFake((opts, callback) => {
        if (image instanceof Error) callback(image);
        else callback(null, image);
      });
    }

    afterEach(() => {
      sinon.restore();
    });

    it('asks docker for the image the reference names, with its manifests', async () => {
      const dial = stubDocker(classicContainer, { Id: CONFIG, Manifests: [] });

      await dockerService.containerImageMatch('website', `nginx@${INDEX}`);

      const [request] = dial.firstCall.args;
      expect(request).to.include({ path: `/images/nginx@${INDEX}/json?`, method: 'GET' });
      expect(request.options).to.deep.equal({ manifests: true });
    });

    it('the request carries the manifests query to docker', async () => {
      const dial = stubDocker(classicContainer, { Id: CONFIG, Manifests: [] });

      await dockerService.containerImageMatch('website', `nginx@${INDEX}`);

      // docker-modem adds a request's options as its query only to a path that has one
      const [request] = dial.firstCall.args;
      const built = new Dockerode().modem.buildQuerystring(request.options);
      expect(request.path.endsWith('?'), 'a path without "?" drops the query').to.equal(true);
      expect(built).to.equal('manifests=true');
    });

    it('classic store: the same image id is the same image, under whichever digest it was found', async () => {
      stubDocker(classicContainer, { Id: CONFIG, Manifests: [] });

      expect(await dockerService.containerImageMatch('website', `nginx@${INDEX}`)).to.equal(dockerService.ImageMatch.SAME);
    });

    it('classic store: another image id is another image', async () => {
      stubDocker(classicContainer, { Id: OTHER, Manifests: [] });

      expect(await dockerService.containerImageMatch('website', 'nginx:1.27-alpine')).to.equal(dockerService.ImageMatch.DIFFERENT);
    });

    it('containerd store: an index republished around the platform manifest the container runs is the same image', async () => {
      stubDocker(containerdContainer, { Id: REPUBLISHED_INDEX, Manifests: [manifestEntry(ARM64_MANIFEST), manifestEntry(AMD64_MANIFEST)] });

      expect(await dockerService.containerImageMatch('website', `nginx@${REPUBLISHED_INDEX}`)).to.equal(dockerService.ImageMatch.SAME);
    });

    it('containerd store: the image pulled by the platform manifest itself is the same image', async () => {
      stubDocker(containerdContainer, { Id: AMD64_MANIFEST, Manifests: [manifestEntry(AMD64_MANIFEST)] });

      expect(await dockerService.containerImageMatch('website', `nginx@${AMD64_MANIFEST}`)).to.equal(dockerService.ImageMatch.SAME);
    });

    it('containerd store: an image whose manifests do not hold the platform manifest is another image', async () => {
      stubDocker(containerdContainer, { Id: OTHER, Manifests: [manifestEntry(ARM64_MANIFEST)] });

      expect(await dockerService.containerImageMatch('website', 'nginx:1.27-alpine')).to.equal(dockerService.ImageMatch.DIFFERENT);
    });

    it('no local image answering to the reference is absent', async () => {
      stubDocker(containerdContainer, Object.assign(new Error('(HTTP code 404) no such image'), { statusCode: 404 }));

      expect(await dockerService.containerImageMatch('website', `nginx@${OTHER}`)).to.equal(dockerService.ImageMatch.ABSENT);
    });

    it('a failure other than a missing image is thrown', async () => {
      stubDocker(classicContainer, Object.assign(new Error('(HTTP code 500) server error'), { statusCode: 500 }));

      await expect(dockerService.containerImageMatch('website', 'nginx:1.27-alpine')).to.eventually.be.rejectedWith('server error');
    });

    it('a container that is not there is thrown', async () => {
      sinon.stub(Dockerode.prototype, 'listContainers').resolves([]);

      const error = await dockerService.containerImageMatch('website', 'nginx:1.27-alpine').then(() => null, (e) => e);

      expect(dockerService.isContainerNotFound(error)).to.equal(true);
    });
  });

  describe('isContainerNotFound tests', () => {
    it('recognises the lookup finding no container', async () => {
      sinon.stub(Dockerode.prototype, 'listContainers').resolves([]);

      const error = await dockerService.appDockerRemove('website').then(() => null, (e) => e);

      expect(dockerService.isContainerNotFound(error)).to.equal(true);
    });

    it('recognises docker answering 404 for a container that went after the lookup', () => {
      expect(dockerService.isContainerNotFound(Object.assign(new Error('(HTTP code 404) no such container'), { statusCode: 404 }))).to.equal(true);
    });

    it('does not take another failure for a missing container', () => {
      expect(dockerService.isContainerNotFound(Object.assign(new Error('(HTTP code 409) conflict'), { statusCode: 409 }))).to.equal(false);
      expect(dockerService.isContainerNotFound(new Error('connect ECONNREFUSED /var/run/docker.sock'))).to.equal(false);
      expect(dockerService.isContainerNotFound(undefined)).to.equal(false);
    });
  });

  describe('containerNetworks and missingNetworks tests', () => {
    const OWN = 'fluxDockerNetwork_appx';
    const LINKED = 'fluxDockerNetwork_other';
    const info = (networks, NetworkMode = OWN, Running = true) => ({ HostConfig: { NetworkMode }, State: { Running }, NetworkSettings: { Networks: networks } });
    const missing = (containerInfo, linked) => dockerService.missingNetworks(dockerService.containerNetworks(containerInfo), linked);

    it('names the app networks a running container is on', () => {
      expect(dockerService.containerNetworks(info({ [OWN]: { IPAddress: '172.23.1.2' }, [LINKED]: { IPAddress: '172.23.2.3' }, bridge: {} })))
        .to.deep.equal({ own: OWN, attached: [OWN, LINKED] });
    });

    it('counts a stopped container on a network only where it has a fixed address', () => {
      const stopped = info({ [OWN]: { IPAMConfig: { IPv4Address: '172.23.1.2' } }, [LINKED]: { IPAMConfig: {} } }, OWN, false);
      expect(dockerService.containerNetworks(stopped).attached).to.deep.equal([OWN]);
      expect(missing(stopped, [LINKED])).to.deep.equal([LINKED]);
    });

    it('misses nothing on a container that is on all of them', () => {
      expect(missing(info({ [OWN]: {}, [LINKED]: {} }), [LINKED])).to.deep.equal([]);
    });

    it('misses its own first, then those of linked apps', () => {
      expect(missing(info({}), [LINKED])).to.deep.equal([OWN, LINKED]);
      expect(missing(info({ [LINKED]: {} }), [LINKED])).to.deep.equal([OWN]);
      expect(missing(info({ [OWN]: {} }), [LINKED])).to.deep.equal([LINKED]);
    });

    it('misses nothing on a container created on another kind of network', () => {
      expect(missing(info({}, 'host'), [LINKED])).to.deep.equal([]);
      expect(missing({}, [LINKED])).to.deep.equal([]);
      expect(missing(undefined, [LINKED])).to.deep.equal([]);
    });
  });

  describe('container firewall tests', () => {
    const network = (Name, Id, Driver = 'bridge', Options = {}) => ({ Name, Id, Driver, Options });
    const NETWORKS = [
      network('bridge', 'b'.repeat(64), 'bridge', { 'com.docker.network.bridge.name': 'docker0' }),
      network('fluxDockerNetwork', '1'.repeat(64)),
      network('fluxDockerNetwork_web', '2'.repeat(12) + 'f'.repeat(52)),
      network('myfluxDockerNetworkX', '3'.repeat(64)),
      network('opnet', '4'.repeat(64)),
      network('host', '5'.repeat(64), 'host'),
      network('lan', '6'.repeat(64), 'macvlan'),
    ];
    let listNetworks;
    let apply;

    beforeEach(() => {
      listNetworks = sinon.stub(Dockerode.prototype, 'listNetworks').resolves(NETWORKS);
      apply = sinon.stub(fluxNetworkHelper, 'applyContainerEgressRules').resolves(true);
      sinon.stub(log, 'error');
    });

    afterEach(() => {
      sinon.restore();
    });

    // A promise and the function that settles it.
    const deferred = () => {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      return { promise, resolve };
    };

    it('names a bridge by its bridge.name option, else br- and the first 12 characters of its id', () => {
      expect(dockerService.bridgeInterfaceName(NETWORKS[0])).to.equal('docker0');
      expect(dockerService.bridgeInterfaceName(NETWORKS[2])).to.equal('br-222222222222');
      expect(dockerService.bridgeInterfaceName({ Id: 'a'.repeat(64) })).to.equal('br-aaaaaaaaaaaa');
    });

    it('lists the bridges of the networks FluxOS creates, by exact name, and of every docker bridge network', async () => {
      expect(await dockerService.containerFirewallBridges()).to.deep.equal({
        fluxBridges: ['br-111111111111', 'br-222222222222'],
        dockerBridges: ['br-111111111111', 'br-222222222222', 'br-333333333333', 'br-444444444444', 'docker0'],
      });
      expect(listNetworks.firstCall.args[0], 'the whole list, not a name filter').to.have.all.keys('abortSignal');
    });

    // A network FluxOS creates for its own purposes, a test run's, carries the
    // runonflux.role label and no fluxDockerNetwork name.
    it('names the bridge of a network FluxOS labelled as its own among FluxOS\'s', async () => {
      listNetworks.resolves([
        ...NETWORKS,
        {
          Name: 'testrun-0a1b2c3d', Id: '555555555555abcdef', Driver: 'bridge', Labels: { 'runonflux.role': 'testrun' },
        },
      ]);

      const { fluxBridges } = await dockerService.containerFirewallBridges();

      expect(fluxBridges).to.include('br-555555555555');
    });

    it('lists the same bridges in the same order however Docker orders its networks', async () => {
      const first = await dockerService.containerFirewallBridges();
      listNetworks.resolves([...NETWORKS].reverse());
      const second = await dockerService.containerFirewallBridges();
      listNetworks.resolves([NETWORKS[3], NETWORKS[0], NETWORKS[6], NETWORKS[2], NETWORKS[5], NETWORKS[1], NETWORKS[4]]);
      const third = await dockerService.containerFirewallBridges();

      expect(second).to.deep.equal(first);
      expect(third).to.deep.equal(first);
    });

    it('applies the chain for the networks Docker holds', async () => {
      expect(await dockerService.applyContainerFirewall()).to.equal(true);

      sinon.assert.calledOnceWithExactly(apply, {
        fluxBridges: ['br-111111111111', 'br-222222222222'],
        dockerBridges: ['br-111111111111', 'br-222222222222', 'br-333333333333', 'br-444444444444', 'docker0'],
      });
    });

    it('leaves the chain as it is, and says so, when Docker does not answer', async () => {
      listNetworks.rejects(new Error('connect ENOENT /var/run/docker.sock'));

      expect(await dockerService.applyContainerFirewall()).to.equal(false);

      sinon.assert.notCalled(apply);
      sinon.assert.calledOnce(log.error);
    });

    it('runs one apply at a time, each reading the network list after the one before it ends', async () => {
      const first = deferred();
      apply.onFirstCall().returns(first.promise);
      const one = dockerService.applyContainerFirewall();
      const two = dockerService.applyContainerFirewall();
      await new Promise((r) => { setImmediate(r); });

      expect(listNetworks.callCount, 'the second waits for the first').to.equal(1);
      first.resolve(true);
      expect(await one).to.equal(true);
      expect(await two).to.equal(true);
      expect(listNetworks.callCount).to.equal(2);
      expect(listNetworks.secondCall.calledAfter(apply.firstCall)).to.equal(true);
    });

    it('goes on to the next apply after one that failed', async () => {
      apply.onFirstCall().rejects(new Error('unexpected'));

      await dockerService.applyContainerFirewall().catch(() => {});

      expect(await dockerService.applyContainerFirewall()).to.equal(true);
      sinon.assert.calledTwice(apply);
    });

    it('applies the chain after creating a network, before returning it', async () => {
      const created = { id: 'new' };
      const createNetwork = sinon.stub(Dockerode.prototype, 'createNetwork').resolves(created);
      const applied = deferred();
      apply.returns(applied.promise);
      let returned = false;

      const creating = dockerService.dockerCreateNetwork({ Name: 'fluxDockerNetwork_web' }).then((result) => { returned = true; return result; });
      await new Promise((r) => { setImmediate(r); });

      sinon.assert.calledOnce(apply);
      expect(apply.firstCall.calledAfter(createNetwork.firstCall)).to.equal(true);
      expect(returned, 'returned before the chain was applied').to.equal(false);
      applied.resolve(true);
      expect(await creating).to.equal(created);
    });

    it('applies the chain after removing a network', async () => {
      const remove = sinon.stub().resolves(Buffer.alloc(0));

      await dockerService.dockerRemoveNetwork({ remove });

      sinon.assert.calledOnce(apply);
      expect(apply.firstCall.calledAfter(remove.firstCall)).to.equal(true);
    });

    it('applies nothing when the create fails', async () => {
      sinon.stub(Dockerode.prototype, 'createNetwork').rejects(new Error('Pool overlaps with other one on this address space'));

      await expect(dockerService.dockerCreateNetwork({ Name: 'fluxDockerNetwork_web' })).to.be.rejectedWith('Pool overlaps');
      sinon.assert.notCalled(apply);
    });
  });

  describe('reclaimAppNetworks tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    const listing = (...names) => names.map((Name) => ({ Name }));

    it('removes an app network no installed app accounts for', async () => {
      // The uninstaller is the only thing that removes one, so an uninstall
      // interrupted between the container going and the network going leaves it
      // for ever - holding an octet nothing can hand out again.
      const remove = sinon.stub(networkProto, 'remove').resolves();
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves(listing('fluxDockerNetwork_gone'));
      answerReads(() => ({ Name: 'fluxDockerNetwork_gone', Containers: {} }));
      // the container firewall applied afresh once the network has gone
      sinon.stub(fluxNetworkHelper, 'applyContainerEgressRules').resolves(true);

      const reclaimed = await dockerService.reclaimAppNetworks(new Set());

      expect(reclaimed).to.deep.equal(['fluxDockerNetwork_gone']);
      sinon.assert.calledOnce(remove);
    });

    it('leaves a network an installed app owns', async () => {
      const remove = sinon.stub(networkProto, 'remove').resolves();
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves(listing('fluxDockerNetwork_live'));
      answerReads(() => ({ Containers: {} }));

      const reclaimed = await dockerService.reclaimAppNetworks(new Set(['fluxDockerNetwork_live']));

      expect(reclaimed).to.deep.equal([]);
      sinon.assert.notCalled(remove);
    });

    it('leaves a network something is attached to, whatever the caller said', async () => {
      // Something is using it, and this is not the thing that decides otherwise.
      const remove = sinon.stub(networkProto, 'remove').resolves();
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves(listing('fluxDockerNetwork_busy'));
      answerReads(() => ({ Containers: { abc123: { Name: 'fluxsomething' } } }));

      const reclaimed = await dockerService.reclaimAppNetworks(new Set());

      expect(reclaimed).to.deep.equal([]);
      sinon.assert.notCalled(remove);
    });

    it('leaves a network it cannot inspect', async () => {
      const remove = sinon.stub(networkProto, 'remove').resolves();
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves(listing('fluxDockerNetwork_unknown'));
      answerReads(() => { throw new Error('EAI_AGAIN'); });

      const reclaimed = await dockerService.reclaimAppNetworks(new Set());

      expect(reclaimed).to.deep.equal([]);
      sinon.assert.notCalled(remove);
    });
  });

  describe('dockerNetworkState tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('reports exists when the network inspects cleanly', async () => {
      answerReads(() => ({ Name: 'fluxDockerNetwork_appx' }));

      await expect(dockerService.dockerNetworkState('fluxDockerNetwork_appx')).to.eventually.equal('exists');
    });

    it('reports absent only when docker itself confirms the network is not listed', async () => {
      answerReads(() => { throw new Error('no such network'); });
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves([{ Name: 'bridge' }, { Name: 'fluxDockerNetwork_other' }]);

      await expect(dockerService.dockerNetworkState('fluxDockerNetwork_appx')).to.eventually.equal('absent');
    });

    it('reports exists when the inspect failed transiently but the network IS listed', async () => {
      answerReads(() => { throw new Error('EAI_AGAIN'); });
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves([{ Name: 'fluxDockerNetwork_appx' }]);

      await expect(dockerService.dockerNetworkState('fluxDockerNetwork_appx')).to.eventually.equal('exists');
    });

    it('reports unknown (never absent) when docker cannot answer at all', async () => {
      // the caller destroys a container on "absent", so an unreachable daemon must
      // never be read as a missing network
      answerReads(() => { throw new Error('connect ENOENT /var/run/docker.sock'); });
      sinon.stub(Dockerode.prototype, 'listNetworks').rejects(new Error('connect ENOENT /var/run/docker.sock'));

      await expect(dockerService.dockerNetworkState('fluxDockerNetwork_appx')).to.eventually.equal('unknown');
    });
  });

  describe('getFreeFluxAppNetworkOctet tests', () => {
    const net = (subnet) => ({ Name: 'fluxDockerNetwork_x', IPAM: { Config: [{ Subnet: subnet }] } });

    afterEach(() => {
      sinon.restore();
    });

    it('returns the lowest free octet (1) when only the base network exists', async () => {
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves([net('172.23.0.0/24')]);

      await expect(dockerService.getFreeFluxAppNetworkOctet()).to.eventually.equal(1);
    });

    it('returns the first gap when low octets are already taken', async () => {
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves(
        ['172.23.0.0/24', '172.23.1.0/24', '172.23.2.0/24', '172.23.4.0/24'].map(net),
      );

      await expect(dockerService.getFreeFluxAppNetworkOctet()).to.eventually.equal(3);
    });

    it('ignores subnets outside the 172.23.x.0/24 app range', async () => {
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves(
        ['172.23.1.0/24', '10.0.0.0/24', null].map(net),
      );

      // only octet 1 is a used app subnet, so 2 is the lowest free
      await expect(dockerService.getFreeFluxAppNetworkOctet()).to.eventually.equal(2);
    });

    it('returns null when every 172.23.x.0/24 block is taken', async () => {
      const all = [];
      for (let octet = 0; octet <= 255; octet += 1) all.push(net(`172.23.${octet}.0/24`));
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves(all);

      await expect(dockerService.getFreeFluxAppNetworkOctet()).to.eventually.be.null;
    });

    it('counts NON-flux networks too (docker enforces global subnet uniqueness)', async () => {
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves([
        { Name: 'bridge', IPAM: { Config: [{ Subnet: '172.23.1.0/24' }] } },
        net('172.23.2.0/24'),
      ]);

      // octet 1 (a non-flux network) and 2 (flux) are both used -> 3 is lowest free
      await expect(dockerService.getFreeFluxAppNetworkOctet()).to.eventually.equal(3);
    });

    it('treats excluded octets as used (collision-retry advancement)', async () => {
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves([net('172.23.0.0/24')]);

      await expect(dockerService.getFreeFluxAppNetworkOctet(new Set([1, 2, 3]))).to.eventually.equal(4);
    });

    it('tolerates networks with no IPAM config', async () => {
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves([
        { Name: 'host' },
        { Name: 'none', IPAM: {} },
        net('172.23.1.0/24'),
      ]);

      await expect(dockerService.getFreeFluxAppNetworkOctet()).to.eventually.equal(2);
    });
  });

  describe('dockerContainerStats tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('asks for one sample rather than a stream', async () => {
      // dockerode holds a stats stream open until the caller ends it, so a streaming
      // request here never resolves and the endpoint answering it never replies.
      sinon.stub(Dockerode.prototype, 'listContainers').resolves([websiteContainer]);
      const stats = sinon.stub(Dockerode.Container.prototype, 'stats').resolves(statsResponse);

      const result = await dockerService.dockerContainerStats('website');

      const { abortSignal, ...asked } = stats.firstCall.args[0];
      expect(asked).to.deep.equal({ stream: false });
      expect(abortSignal).to.be.an.instanceOf(AbortSignal);
      expect(stats.thisValues[0].id, 'sampled a container other than the one named').to.equal(websiteContainer.Id);
      expect(result).to.equal(statsResponse);
    });

    it('should throw error if the container does not exist', async () => {
      sinon.stub(Dockerode.prototype, 'listContainers').resolves([websiteContainer]);

      await expect(dockerService.dockerContainerStats('test')).to.eventually.be.rejectedWith('Container test not found');
    });
  });

  describe('dockerContainerChanges tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('returns the changes for the container the name resolves to', async () => {
      sinon.stub(Dockerode.prototype, 'listContainers').resolves([websiteContainer]);
      const changes = sinon.stub(Dockerode.Container.prototype, 'changes').resolves(changesResponse);

      const result = await dockerService.dockerContainerChanges('website');

      expect(changes.thisValues[0].id, 'read changes from a container other than the one named').to.equal(websiteContainer.Id);
      expect(result).to.equal(changesResponse);
    });

    it('should throw error if the container does not exist', async () => {
      sinon.stub(Dockerode.prototype, 'listContainers').resolves([websiteContainer]);

      await expect(dockerService.dockerContainerChanges('test')).to.eventually.be.rejectedWith('Container test not found');
    });
  });

  describe('dockerContainerExec tests', () => {
    // Docker answers 404 "no such exec" with a NULL stream when the container
    // stops between the exec being created and started. dockerode calls this
    // back itself, so the try around it catches nothing: dereferencing that null
    // reached apiServer's uncaughtException handler and exited the node.
    // ASYNCHRONOUSLY, the way dockerode calls it from its HTTP response handler.
    // A synchronous stub sends the throw back into dockerContainerExec's own try,
    // where it is caught - and a test built on that passes with the defect
    // present, because in production nothing catches it at all.
    function execStub(err, stream) {
      const exec = { start: (opts, cb) => { setImmediate(() => cb(err, stream)); } };
      return sinon.stub(Dockerode.Container.prototype, 'exec').resolves(exec);
    }

    // An uncaught exception is what this defect actually produces, and mocha
    // attributes a late one to whichever test is running - so it is captured
    // here and asserted on directly.
    function captureUncaught() {
      const seen = [];
      const existing = process.listeners('uncaughtException');
      existing.forEach((l) => process.removeListener('uncaughtException', l));
      const handler = (e) => seen.push(e);
      process.on('uncaughtException', handler);
      return {
        seen,
        restore() {
          process.removeListener('uncaughtException', handler);
          existing.forEach((l) => process.on('uncaughtException', l));
        },
      };
    }

    afterEach(() => sinon.restore());

    it('answers the caller instead of dereferencing a null stream', async () => {
      execStub(new Error('(HTTP code 404) no such exec'), null);
      const container = new Dockerode().getContainer('abc');
      const res = { write: sinon.stub(), flush: sinon.stub() };
      const uncaught = captureUncaught();

      try {
        const err = await new Promise((resolve) => {
          dockerService.dockerContainerExec(container, ['ls'], [], res, resolve);
        });
        // Let a throw from inside the callback reach the process, which is where
        // it goes in production: apiServer's handler, and exit(1).
        await new Promise((resolve) => { setImmediate(resolve); });

        expect(
          uncaught.seen.map((e) => e.message),
          'the null stream was dereferenced - this exits the node',
        ).to.deep.equal([]);
        expect(err, 'the failure has to reach the caller').to.be.an('error');
        expect(err.message).to.contain('no such exec');
        expect(res.write.called, 'nothing was streamed - there was no stream').to.be.false;
      } finally {
        uncaught.restore();
      }
    });

    it('answers the caller when docker returns no stream and no error', async () => {
      execStub(null, null);
      const container = new Dockerode().getContainer('abc');

      const uncaught = captureUncaught();
      try {
        const err = await new Promise((resolve) => {
          dockerService.dockerContainerExec(container, ['ls'], [], { write: sinon.stub() }, resolve);
        });
        await new Promise((resolve) => { setImmediate(resolve); });
        expect(uncaught.seen.map((e) => e.message), 'the null stream was dereferenced').to.deep.equal([]);
        expect(err, 'a missing stream is a failure even unaccompanied by one').to.be.an('error');
      } finally {
        uncaught.restore();
      }
    });

    it('streams to the response when the exec does start', async () => {
      const stream = new (require('events').EventEmitter)();
      execStub(null, stream);
      const container = new Dockerode().getContainer('abc');
      const res = { write: sinon.stub(), flush: sinon.stub() };

      const done = new Promise((resolve) => {
        dockerService.dockerContainerExec(container, ['ls'], [], res, resolve);
      });
      // container.exec is awaited and the callback is deferred, so wait until
      // the listeners exist rather than guessing at a number of ticks.
      for (let i = 0; i < 50 && stream.listenerCount('data') === 0; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setImmediate(resolve); });
      }
      expect(stream.listenerCount('data'), 'the exec never attached its reader').to.equal(1);
      stream.emit('data', Buffer.from('hello'));
      stream.emit('end');

      expect(await done, 'a clean run reports no error').to.be.null;
      expect(res.write.called).to.be.true;
    });
  });

  describe('getDockerContainerByIdOrName tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('asks docker about one container instead of listing every one', async () => {
      const list = sinon.stub(Dockerode.prototype, 'listContainers').resolves([
        { Id: 'abc123', Names: ['/fluxwebsite'] },
      ]);

      await dockerService.getDockerContainerByIdOrName('website');

      // Every start, stop, remove, inspect, exec and log poll goes through here.
      // Unfiltered, each one enumerates every container on the node.
      const options = list.firstCall.args[0];
      expect(options.all, 'a stopped container is still the container asked for').to.be.true;
      expect(JSON.parse(options.filters)).to.deep.equal({ name: ['fluxwebsite'] });
    });

    it('does not answer for a container whose name merely contains the one asked for', async () => {
      // Docker's name filter is a SUBSTRING match, so asking for `web` returns
      // `fluxwebsite` too. The filter narrows what comes back; the exact
      // comparison is what decides, and dropping it would hand a caller the
      // wrong container to stop or remove.
      sinon.stub(Dockerode.prototype, 'listContainers').resolves([
        { Id: 'abc123', Names: ['/fluxwebsite'] },
        { Id: 'def456', Names: ['/fluxwebsitelong'] },
      ]);

      const container = await dockerService.getDockerContainerByIdOrName('websitelong');

      expect(container.id, 'the exact name must win over the shorter substring match').to.equal('def456');
      await expect(dockerService.getDockerContainerByIdOrName('websit'))
        .to.eventually.be.rejectedWith('Container websit not found');
    });

    it('still resolves a raw docker id, which no name filter can match', async () => {
      const id = 'a'.repeat(64);
      const list = sinon.stub(Dockerode.prototype, 'listContainers');
      list.onFirstCall().resolves([]);
      list.onSecondCall().resolves([{ Id: id, Names: ['/fluxwebsite'] }]);

      const container = await dockerService.getDockerContainerByIdOrName(id);

      expect(container.id).to.equal(id);
      expect(JSON.parse(list.secondCall.args[0].filters), 'the id filter is the fallback, not the first ask').to.deep.equal({ id: [id] });
    });
  });

  describe('dockerContainerLogsPolling tests', () => {
    const at = (ms, text) => `${new Date(ms).toISOString()} ${text}`;
    const frames = (entries) => Buffer.concat(entries.map(([stream, body]) => {
      const payload = Buffer.from(body, 'utf8');
      const header = Buffer.alloc(8);
      header.writeUInt8(stream, 0);
      header.writeUInt32BE(payload.length, 4);
      return Buffer.concat([header, payload]);
    }));
    const stubLogs = (payload) => sinon.stub(Dockerode.Container.prototype, 'logs').resolves(payload);

    beforeEach(stubContainerListing);

    afterEach(() => {
      sinon.restore();
    });

    it('asks docker for the last lines, closes the read itself, and says the log holds more', async () => {
      const logs = stubLogs(frames([[1, `${at(1000, 'a')}\n`], [2, `${at(1001, 'b')}\n`]]));
      const result = await dockerService.dockerContainerLogsPolling('website', { lineCount: 2 });
      const { abortSignal, ...asked } = logs.firstCall.args[0];
      expect(asked).to.deep.equal({
        follow: false, stdout: true, stderr: true, timestamps: true, tail: 2,
      });
      expect(abortSignal).to.be.an.instanceOf(AbortSignal);
      expect(result).to.deep.equal({ lines: [at(1000, 'a'), at(1001, 'b')], truncated: true });
    });

    it('answers a since filter with its line count, and every line without one', async () => {
      const logs = stubLogs(frames([[1, `${at(1000, 'a')}\n`]]));
      await dockerService.dockerContainerLogsPolling('website', { since: 5000, lineCount: 100 });
      expect(logs.firstCall.args[0]).to.include({ since: 5, tail: 100 });
      const all = await dockerService.dockerContainerLogsPolling('website', { lineCount: 'all' });
      expect(logs.secondCall.args[0].tail).to.equal(undefined);
      expect(all.truncated, "'all' is not a line limit").to.equal(false);
    });

    it('joins a long line across the other stream, and hands over a line still being written as it stands', async () => {
      stubLogs(frames([[1, `${at(1000, 'AAAA-')}`], [2, `${at(1001, 'b')}\n`], [1, `${at(1000, 'aaaa')}\n`], [2, `${at(1002, 'unended')}`]]));
      const result = await dockerService.dockerContainerLogsPolling('website', { lineCount: 'all' });
      expect(result.lines).to.deep.equal([at(1001, 'b'), at(1000, 'AAAA-aaaa'), at(1002, 'unended')]);
    });

    it('releases the event loop while it decodes rather than holding it for the whole read', async () => {
      const many = Array.from({ length: 8 }, (_v, i) => [1, `${at(1000 + i, 'x'.repeat(32 * 1024))}\n`]);
      const payload = frames(many);
      const push = sinon.spy(LogFrameDecoder.prototype, 'push');
      const seen = new Set();
      let watching = true;
      const tick = () => { if (watching) { seen.add(push.callCount); setImmediate(tick); } };
      sinon.stub(Dockerode.Container.prototype, 'logs').callsFake(async () => {
        setImmediate(tick);
        return payload;
      });

      const result = await dockerService.dockerContainerLogsPolling('website', { lineCount: 'all' });
      watching = false;

      expect(result.lines, 'the answer is the same one, whoever else got to run').to.have.lengthOf(8);
      expect(push.callCount, 'the payload was decoded in one pass, not a slice at a time').to.be.greaterThan(2);
      for (let slice = 1; slice < push.callCount; slice += 1) {
        expect(seen.has(slice), `the loop was held from slice ${slice} to slice ${slice + 1}`).to.equal(true);
      }
    });

    it('rejects for a container that is not there', async () => {
      await expect(dockerService.dockerContainerLogsPolling('testing1234', {}))
        .to.eventually.be.rejectedWith('Container testing1234 not found');
    });
  });

  describe('dockerContainerLogs tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('asks for a finished read of both streams', async () => {
      // `follow: true` leaves docker holding the connection open for as long as the
      // container lives, and this call has to return to answer the caller.
      const frames = Buffer.from(recordedLogFrames.base64, 'base64');
      stubContainerListing();
      const logs = sinon.stub(Dockerode.Container.prototype, 'logs').resolves(frames);

      const res = await dockerService.dockerContainerLogs('website', 2);

      const { abortSignal, ...asked } = logs.firstCall.args[0];
      expect(asked).to.deep.equal({
        follow: false, stdout: true, stderr: true, tail: 2,
      });
      expect(abortSignal).to.be.an.instanceOf(AbortSignal);
      expect(logs.thisValues[0].id, 'read logs from a container other than the one named').to.equal(websiteContainer.Id);
      expect(res).to.equal(frames);
    });

    it('should throw an error if container does not exist', async () => {
      stubContainerListing();

      await expect(dockerService.dockerContainerLogs('testing1234', 2)).to.eventually.be.rejectedWith('Container testing1234 not found');
    });
  });

  describe('containersSharingVolumeOf', () => {
    const apps = `${process.env.FLUXOS_PATH || path.join(process.env.HOME, 'zelflux')}/ZelApps/`;
    const volumeOf = (component) => ({ Type: 'volume', Name: `fluxvolume_flux${component}`, Source: '', Destination: '/shared' });
    const bindOf = (relative) => ({ Type: 'bind', Source: `${apps}${relative}`, Destination: '/shared' });
    const container = (name, Mounts, State = 'running') => ({ Names: [`/flux${name}`], State, Mounts });
    const sharing = async (listed) => {
      const list = sinon.stub(Dockerode.prototype, 'listContainers').resolves(listed);
      const names = (await dockerService.containersSharingVolumeOf('fluxdb_shop')).map((one) => one.Names[0]);
      expect(list.firstCall.args[0].all, 'asked for stopped containers too').to.equal(true);
      return names;
    };

    afterEach(() => {
      sinon.restore();
    });

    it('names the app\'s containers on the volume, by docker\'s volume or by a bind of a path in it, running or not', async () => {
      expect(await sharing([
        container('web_shop', [volumeOf('web_shop'), volumeOf('db_shop')]),
        container('jobs_shop', [bindOf('fluxjobs_shop/appdata'), bindOf('fluxdb_shop/appdata')]),
        container('cron_shop', [bindOf('fluxdb_shop/app.ini')], 'exited'),
      ])).to.deep.equal(['/fluxweb_shop', '/fluxjobs_shop', '/fluxcron_shop']);
    });

    it('leaves out the component itself, one on other volumes, and a component whose name begins the same', async () => {
      expect(await sharing([
        container('db_shop', [volumeOf('db_shop')]),
        container('web_shop', [volumeOf('web_shop')]),
        container('mail_shop', [bindOf('fluxdb_shop2/appdata'), volumeOf('db_shop2')]),
        container('none_shop', undefined),
      ])).to.deep.equal([]);
    });

    it('leaves out another app\'s containers', async () => {
      expect(await sharing([container('web_shop2', [volumeOf('db_shop')])])).to.deep.equal([]);
    });
  });

  describe('hostMountsOf', () => {
    const apps = `${process.env.FLUXOS_PATH || path.join(process.env.HOME, 'zelflux')}/ZelApps/`;

    it('reports a subpath of an app\'s docker volume as a bind of that entry of the app volume', () => {
      const mounts = dockerService.hostMountsOf({
        Mounts: [
          { Type: 'volume', Name: 'fluxvolume_fluxweb_shop', Source: '/var/lib/docker/volumes/fluxvolume_fluxweb_shop/_data', Destination: '/data' },
          { Type: 'volume', Name: 'fluxvolume_fluxweb_shop', Source: '/var/lib/docker/volumes/fluxvolume_fluxweb_shop/_data', Destination: '/etc/app.yaml' },
          { Type: 'volume', Name: 'fluxvolume_fluxdb_shop', Source: '/var/lib/docker/volumes/fluxvolume_fluxdb_shop/_data', Destination: '/database' },
        ],
        HostConfig: {
          Mounts: [
            { Type: 'volume', Source: 'fluxvolume_fluxweb_shop', Target: '/data', VolumeOptions: { Subpath: 'appdata', NoCopy: true } },
            { Type: 'volume', Source: 'fluxvolume_fluxweb_shop', Target: '/etc/app.yaml', VolumeOptions: { Subpath: 'file-mounts/config.yaml', NoCopy: true } },
            { Type: 'volume', Source: 'fluxvolume_fluxdb_shop', Target: '/database', VolumeOptions: { Subpath: 'appdata', NoCopy: true } },
          ],
        },
      });

      expect(mounts.map((mount) => [mount.Type, mount.Source, mount.Destination])).to.deep.equal([
        ['bind', `${apps}fluxweb_shop/appdata`, '/data'],
        ['bind', `${apps}fluxweb_shop/file-mounts/config.yaml`, '/etc/app.yaml'],
        ['bind', `${apps}fluxdb_shop/appdata`, '/database'],
      ]);
    });

    it('reports every other mount as docker does', () => {
      const bind = { Type: 'bind', Source: `${apps}fluxweb_shop/appdata`, Destination: '/data' };
      const anonymous = { Type: 'volume', Name: '3f2a', Source: '/var/lib/docker/volumes/3f2a/_data', Destination: '/cache' };
      const noSubpath = { Type: 'volume', Name: 'fluxvolume_fluxweb_shop', Source: '/var/lib/docker/volumes/fluxvolume_fluxweb_shop/_data', Destination: '/all' };

      expect(dockerService.hostMountsOf({ Mounts: [bind, anonymous, noSubpath], HostConfig: { Mounts: [] } })).to.deep.equal([bind, anonymous, noSubpath]);
      expect(dockerService.hostMountsOf({})).to.deep.equal([]);
    });
  });

  describe('appDockerStart tests', () => {
    const appName = 'website';
    let dockerStub;
    let inspectStub;
    let getContainerSpy;
    let listContainersStub;

    beforeEach(() => {
      dockerStub = sinon.stub(Dockerode.Container.prototype, 'start').returns(Promise.resolve('started'));
      inspectStub = sinon.stub(Dockerode.Container.prototype, 'inspect').resolves({ Mounts: [], Config: { Labels: {} } });
      getContainerSpy = sinon.spy(Dockerode.prototype, 'getContainer');
      listContainersStub = stubContainerListing();
    });

    afterEach(() => {
      dockerStub.restore();
      inspectStub.restore();
      getContainerSpy.restore();
      listContainersStub.restore();
    });

    it('starts nothing whose subpath of an app volume has become a link', async () => {
      const fixed = sinon.stub(volumeTopLevel, 'whileTopLevelsFixed').callsFake((mounts, work) => work());
      const apps = `${process.env.FLUXOS_PATH || path.join(process.env.HOME, 'zelflux')}/ZelApps/`;
      fs.mkdirSync(apps, { recursive: true });
      const dir = fs.mkdtempSync(`${apps}fluxlinktest-`);
      const name = `fluxvolume_${path.basename(dir)}`;
      try {
        fs.mkdirSync(path.join(dir, 'real'));
        fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'appdata'));
        inspectStub.resolves({
          Mounts: [{ Type: 'volume', Name: name, Source: `/var/lib/docker/volumes/${name}/_data`, Destination: '/data' }],
          HostConfig: { Mounts: [{ Type: 'volume', Source: name, Target: '/data', VolumeOptions: { Subpath: 'appdata', NoCopy: true } }] },
          Config: { Labels: {} },
        });

        await expect(dockerService.appDockerStart(appName)).to.eventually.be.rejectedWith('is not a plain directory or file');
        sinon.assert.notCalled(dockerStub);
        sinon.assert.calledOnceWithExactly(fixed, [dir], sinon.match.func, sinon.match.func);
      } finally {
        fixed.restore();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('settles, before the top folder is fixed, the file mounts the container binds by their names at the top', async () => {
      const apps = `${process.env.FLUXOS_PATH || path.join(process.env.HOME, 'zelflux')}/ZelApps/`;
      fs.mkdirSync(apps, { recursive: true });
      const dir = fs.mkdtempSync(`${apps}fluxlinktest-`);
      const order = [];
      const openTop = sinon.stub().resolves();
      const fixed = sinon.stub(volumeTopLevel, 'whileTopLevelsFixed').callsFake(async (mounts, work, before) => {
        await before(mounts[0], openTop);
        order.push('fixed');
        return work();
      });
      const among = sinon.stub(fileMounts, 'fileMountsAmong').resolves(['settings.json']);
      const settle = sinon.stub(fileMounts, 'settle').callsFake(async () => { order.push('settled'); });
      try {
        fs.mkdirSync(path.join(dir, 'appdata'));
        fs.mkdirSync(path.join(dir, 'file-mounts'));
        fs.writeFileSync(path.join(dir, 'settings.json'), '');
        fs.writeFileSync(path.join(dir, 'file-mounts', 'kept.json'), '');
        inspectStub.resolves({
          Mounts: [
            { Type: 'bind', Source: path.join(dir, 'appdata'), Destination: '/data' },
            { Type: 'bind', Source: path.join(dir, 'settings.json'), Destination: '/settings.json' },
            { Type: 'bind', Source: path.join(dir, 'file-mounts', 'kept.json'), Destination: '/kept.json' },
          ],
          Config: { Labels: {} },
        });
        dockerStub.callsFake(async () => { order.push('started'); });

        await dockerService.appDockerStart(appName);

        // the entries at the volume's top, not what is deeper
        sinon.assert.calledOnceWithExactly(among, dir, ['appdata', 'settings.json']);
        sinon.assert.calledOnceWithExactly(settle, dir, ['settings.json'], openTop);
        expect(order).to.deep.equal(['settled', 'fixed', 'started']);
      } finally {
        fixed.restore();
        among.restore();
        settle.restore();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('starts nothing whose file mount in the folder is not a plain file in a plain folder', async () => {
      const apps = `${process.env.FLUXOS_PATH || path.join(process.env.HOME, 'zelflux')}/ZelApps/`;
      fs.mkdirSync(apps, { recursive: true });
      const dir = fs.mkdtempSync(`${apps}fluxlinktest-`);
      const fixed = sinon.stub(volumeTopLevel, 'whileTopLevelsFixed').callsFake((mounts, work) => work());
      try {
        fs.mkdirSync(path.join(dir, 'file-mounts', 'settings.json'), { recursive: true });
        inspectStub.resolves({ Mounts: [{ Type: 'bind', Source: path.join(dir, 'file-mounts', 'settings.json'), Destination: '/settings.json' }], Config: { Labels: {} } });

        await expect(dockerService.appDockerStart(appName)).to.eventually.be.rejectedWith('file-mounts/settings.json in the volume is not a plain file');
        sinon.assert.notCalled(dockerStub);
      } finally {
        fixed.restore();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('starts nothing whose file mount could not be settled', async () => {
      const apps = `${process.env.FLUXOS_PATH || path.join(process.env.HOME, 'zelflux')}/ZelApps/`;
      fs.mkdirSync(apps, { recursive: true });
      const dir = fs.mkdtempSync(`${apps}fluxlinktest-`);
      const fixed = sinon.stub(volumeTopLevel, 'whileTopLevelsFixed').callsFake(async (mounts, work, before) => {
        await before(mounts[0], async () => {});
        return work();
      });
      const settle = sinon.stub(fileMounts, 'settle').rejects(new Error('Refused: settings.json in the volume is not a plain file'));
      try {
        fs.writeFileSync(path.join(dir, 'settings.json'), '');
        inspectStub.resolves({ Mounts: [{ Type: 'bind', Source: path.join(dir, 'settings.json'), Destination: '/settings.json' }], Config: { Labels: {} } });

        await expect(dockerService.appDockerStart(appName)).to.eventually.be.rejectedWith('not a plain file');
        sinon.assert.notCalled(dockerStub);
      } finally {
        fixed.restore();
        settle.restore();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('starts nothing whose bind source under the apps folder has become a link', async () => {
      const fixed = sinon.stub(volumeTopLevel, 'whileTopLevelsFixed').callsFake((mounts, work) => work());
      const apps = `${process.env.FLUXOS_PATH || path.join(process.env.HOME, 'zelflux')}/ZelApps/`;
      fs.mkdirSync(apps, { recursive: true });
      const dir = fs.mkdtempSync(`${apps}fluxlinktest-`);
      try {
        fs.mkdirSync(path.join(dir, 'real'));
        fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'appdata'));
        inspectStub.resolves({ Mounts: [{ Type: 'bind', Source: path.join(dir, 'appdata'), Destination: '/data' }], Config: { Labels: {} } });

        await expect(dockerService.appDockerStart(appName)).to.eventually.be.rejectedWith('is not a plain directory or file');
        sinon.assert.notCalled(dockerStub);
        // looked at with the top folder of its volume fixed
        sinon.assert.calledOnceWithExactly(fixed, [dir], sinon.match.func, sinon.match.func);
      } finally {
        fixed.restore();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('should call a docker start command', async () => {
      const startResult = await dockerService.appDockerStart(appName);

      sinon.assert.calledOnce(dockerStub);
      sinon.assert.calledOnceWithExactly(getContainerSpy, sinon.match.string);
      expect(startResult).to.equal('Flux App website successfully started.');
    });

    it('should throw error if app name is not correct or app does not exist', async () => {
      await expect(dockerService.appDockerStart('testing123')).to.eventually.be.rejectedWith('Container testing123 not found');
    });

    it('starts nothing once the node is shutting down', async () => {
      const shutdown = sinon.stub(globalState, 'shutdownInProgress').get(() => true);
      try {
        await expect(dockerService.appDockerStart(appName)).to.eventually.be.rejectedWith('shutting down');
      } finally {
        shutdown.restore();
      }
      sinon.assert.notCalled(dockerStub);
    });
  });

  describe('appDockerStop tests', () => {
    const appName = 'website';
    let dockerStopStub;
    let dockerInspectStub;
    let getContainerSpy;
    let listContainersStub;

    beforeEach(() => {
      dockerStopStub = sinon.stub(Dockerode.Container.prototype, 'stop').returns(Promise.resolve('stopped'));
      dockerInspectStub = sinon.stub(Dockerode.Container.prototype, 'inspect').returns(Promise.resolve({ State: { Running: true } }));
      getContainerSpy = sinon.spy(Dockerode.prototype, 'getContainer');
      listContainersStub = stubContainerListing();
    });

    afterEach(() => {
      dockerStopStub.restore();
      dockerInspectStub.restore();
      getContainerSpy.restore();
      listContainersStub.restore();
    });

    it('should call a docker stop command when container is running', async () => {
      const stopResult = await dockerService.appDockerStop(appName);

      sinon.assert.calledOnce(dockerInspectStub);
      sinon.assert.calledOnce(dockerStopStub);
      sinon.assert.calledOnceWithExactly(getContainerSpy, sinon.match.string);
      expect(stopResult).to.equal('Flux App website successfully stopped.');
    });

    it('should not call docker stop when container is already stopped', async () => {
      dockerInspectStub.returns(Promise.resolve({ State: { Running: false } }));

      const stopResult = await dockerService.appDockerStop(appName);

      sinon.assert.calledOnce(dockerInspectStub);
      sinon.assert.notCalled(dockerStopStub);
      sinon.assert.calledOnceWithExactly(getContainerSpy, sinon.match.string);
      expect(stopResult).to.equal('Flux App website is already stopped.');
    });

    it('should not call docker stop when container is in created state', async () => {
      dockerInspectStub.returns(Promise.resolve({ State: { Running: false, Status: 'created' } }));

      const stopResult = await dockerService.appDockerStop(appName);

      sinon.assert.calledOnce(dockerInspectStub);
      sinon.assert.notCalled(dockerStopStub);
      expect(stopResult).to.equal('Flux App website is already stopped.');
    });

    it('should stop container when in paused state (Running: true)', async () => {
      dockerInspectStub.returns(Promise.resolve({ State: { Running: true, Paused: true } }));

      const stopResult = await dockerService.appDockerStop(appName);

      sinon.assert.calledOnce(dockerInspectStub);
      sinon.assert.calledOnce(dockerStopStub);
      expect(stopResult).to.equal('Flux App website successfully stopped.');
    });

    it('should throw error if app name is not correct or app does not exist', async () => {
      await expect(dockerService.appDockerStop('testing123')).to.eventually.be.rejectedWith('Container testing123 not found');
    });

    // The stopping flag's lifetime is the STOP OPERATION's lifetime - held while
    // container.stop() is in flight (legitimately hours under v9 graceful
    // shutdown) and cleared when the operation settles. Clearing must never
    // depend on the docker die event being delivered: a lost event (stream down)
    // would otherwise leak the flag forever and permanently wedge the
    // reconciler's actuation for that component.
    it('holds the stopping flag during the stop and clears it on completion', async () => {
      globalState.stoppingContainers.clear();
      let flaggedDuringStop = false;
      dockerStopStub.callsFake(async () => {
        flaggedDuringStop = globalState.stoppingContainers.size === 1;
        return 'stopped';
      });

      await dockerService.appDockerStop(appName);

      expect(flaggedDuringStop, 'flag must be set while the stop operation is in flight').to.be.true;
      expect(globalState.stoppingContainers.size, 'flag must clear when the operation settles - the die event must not be its only janitor').to.equal(0);
    });

    it('clears the stopping flag when the stop operation throws', async () => {
      globalState.stoppingContainers.clear();
      dockerStopStub.rejects(new Error('socket hang up'));

      await expect(dockerService.appDockerStop(appName)).to.eventually.be.rejected;
      expect(globalState.stoppingContainers.size).to.equal(0);
    });
  });

  describe('appDockerRestart tests', () => {
    const appName = 'website';
    let dockerRestartStub;
    let dockerStartStub;
    let dockerInspectStub;
    let getContainerSpy;
    let listContainersStub;

    beforeEach(() => {
      dockerRestartStub = sinon.stub(Dockerode.Container.prototype, 'restart').returns(Promise.resolve('restarted'));
      dockerStartStub = sinon.stub(Dockerode.Container.prototype, 'start').returns(Promise.resolve('started'));
      dockerInspectStub = sinon.stub(Dockerode.Container.prototype, 'inspect').returns(Promise.resolve({ State: { Running: true } }));
      getContainerSpy = sinon.spy(Dockerode.prototype, 'getContainer');
      listContainersStub = stubContainerListing();
    });

    it('restarts nothing once the node is shutting down', async () => {
      const shutdown = sinon.stub(globalState, 'shutdownInProgress').get(() => true);
      try {
        await expect(dockerService.appDockerRestart(appName)).to.eventually.be.rejectedWith('shutting down');
      } finally {
        shutdown.restore();
      }
      sinon.assert.notCalled(dockerRestartStub);
      sinon.assert.notCalled(dockerStartStub);
    });

    afterEach(() => {
      dockerRestartStub.restore();
      dockerStartStub.restore();
      dockerInspectStub.restore();
      getContainerSpy.restore();
      listContainersStub.restore();
    });

    it('should call a docker restart command when container is running', async () => {
      const restartResult = await dockerService.appDockerRestart(appName);

      sinon.assert.calledOnce(dockerInspectStub);
      sinon.assert.calledOnce(dockerRestartStub);
      sinon.assert.notCalled(dockerStartStub);
      sinon.assert.calledOnceWithExactly(getContainerSpy, sinon.match.string);
      expect(restartResult).to.equal('Flux App website successfully restarted.');
    });

    it('should call docker start instead of restart when container is stopped', async () => {
      dockerInspectStub.returns(Promise.resolve({ State: { Running: false } }));

      const restartResult = await dockerService.appDockerRestart(appName);

      sinon.assert.notCalled(dockerRestartStub);
      sinon.assert.calledOnce(dockerStartStub);
      sinon.assert.alwaysCalledWithExactly(getContainerSpy, sinon.match.string);
      expect(restartResult).to.equal('Flux App website was stopped, successfully started.');
    });

    it('should call start when container is in created state (never started)', async () => {
      dockerInspectStub.returns(Promise.resolve({ State: { Running: false, Status: 'created' } }));

      const restartResult = await dockerService.appDockerRestart(appName);

      sinon.assert.notCalled(dockerRestartStub);
      sinon.assert.calledOnce(dockerStartStub);
      expect(restartResult).to.equal('Flux App website was stopped, successfully started.');
    });

    it('should call start when container is in exited state', async () => {
      dockerInspectStub.returns(Promise.resolve({ State: { Running: false, Status: 'exited', ExitCode: 0 } }));

      const restartResult = await dockerService.appDockerRestart(appName);

      sinon.assert.notCalled(dockerRestartStub);
      sinon.assert.calledOnce(dockerStartStub);
      expect(restartResult).to.equal('Flux App website was stopped, successfully started.');
    });

    it('should restart container when in paused state (Running: true)', async () => {
      dockerInspectStub.returns(Promise.resolve({ State: { Running: true, Paused: true } }));

      const restartResult = await dockerService.appDockerRestart(appName);

      sinon.assert.calledOnce(dockerInspectStub);
      sinon.assert.calledOnce(dockerRestartStub);
      sinon.assert.notCalled(dockerStartStub);
      expect(restartResult).to.equal('Flux App website successfully restarted.');
    });

    it('should throw error if app name is not correct or app does not exist', async () => {
      await expect(dockerService.appDockerRestart('testing123')).to.eventually.be.rejectedWith('Container testing123 not found');
    });
  });

  describe('appDockerKill tests', () => {
    const appName = 'website';
    let dockerStub;
    let getContainerSpy;
    let listContainersStub;

    beforeEach(() => {
      dockerStub = sinon.stub(Dockerode.Container.prototype, 'kill').returns(Promise.resolve('kiled'));
      getContainerSpy = sinon.spy(Dockerode.prototype, 'getContainer');
      listContainersStub = stubContainerListing();
    });

    afterEach(() => {
      dockerStub.restore();
      getContainerSpy.restore();
      listContainersStub.restore();
    });

    it('should call a docker kill command', async () => {
      const killResult = await dockerService.appDockerKill(appName);

      sinon.assert.calledOnce(dockerStub);
      sinon.assert.calledOnceWithExactly(getContainerSpy, sinon.match.string);
      expect(killResult).to.equal('Flux App website successfully killed.');
    });

    it('should throw error if app name is not correct or app does not exist', async () => {
      await expect(dockerService.appDockerKill('testing123')).to.eventually.be.rejectedWith('Container testing123 not found');
    });

    // same flag-lifetime contract as appDockerStop: held during the kill
    // operation, cleared when it settles, never reliant on the die event
    it('holds the stopping flag during the kill and clears it on completion', async () => {
      globalState.stoppingContainers.clear();
      let flaggedDuringKill = false;
      dockerStub.callsFake(async () => {
        flaggedDuringKill = globalState.stoppingContainers.size === 1;
        return 'killed';
      });

      await dockerService.appDockerKill(appName);

      expect(flaggedDuringKill, 'flag must be set while the kill operation is in flight').to.be.true;
      expect(globalState.stoppingContainers.size, 'flag must clear when the operation settles').to.equal(0);
    });
  });

  describe('appDockerRemove tests', () => {
    const appName = 'website';
    let dockerStub;
    let getContainerSpy;
    let listContainersStub;

    beforeEach(() => {
      dockerStub = sinon.stub(Dockerode.Container.prototype, 'remove').returns(Promise.resolve('removed'));
      getContainerSpy = sinon.spy(Dockerode.prototype, 'getContainer');
      listContainersStub = stubContainerListing();
    });

    afterEach(() => {
      dockerStub.restore();
      getContainerSpy.restore();
      listContainersStub.restore();
    });

    it('should call a docker remove command', async () => {
      const removeResult = await dockerService.appDockerRemove(appName);

      sinon.assert.calledOnce(dockerStub);
      sinon.assert.calledOnceWithExactly(getContainerSpy, sinon.match.string);
      expect(removeResult).to.equal('Flux App website successfully removed.');
    });

    it('should throw error if app name is not correct or app does not exist', async () => {
      await expect(dockerService.appDockerRemove('testing123')).to.eventually.be.rejectedWith('Container testing123 not found');
    });
  });

  describe('appDockerImageRemove tests', () => {
    const appName = 'website';
    let dockerStub;
    let getImageSpy;

    beforeEach(() => {
      dockerStub = sinon.stub(Dockerode.Image.prototype, 'remove').returns(Promise.resolve('removed'));
      getImageSpy = sinon.spy(Dockerode.prototype, 'getImage');
    });

    afterEach(() => {
      dockerStub.restore();
      getImageSpy.restore();
    });

    it('should call a docker image remove command', async () => {
      const removeResult = await dockerService.appDockerImageRemove(appName);

      sinon.assert.calledOnce(dockerStub);
      sinon.assert.calledOnceWithExactly(getImageSpy, appName);
      expect(removeResult).to.equal('Flux App website image successfully removed.');
    });
  });

  describe('appDockerTop tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('lists processes for the container the name resolves to', async () => {
      stubContainerListing();
      const top = sinon.stub(Dockerode.Container.prototype, 'top').resolves(topResponse);

      const result = await dockerService.appDockerTop('website');

      expect(top.thisValues[0].id, 'listed processes for a container other than the one named').to.equal(websiteContainer.Id);
      expect(result).to.equal(topResponse);
    });

    it('should throw error if app name is not correct or app does not exist', async () => {
      stubContainerListing();

      await expect(dockerService.appDockerTop('testing123')).to.eventually.be.rejectedWith('Container testing123 not found');
    });
  });

  // Both flux networks are made the same way: asked for by name, created with
  // their own range only when docker does not know them.
  [
    {
      title: 'createFluxDockerNetwork tests',
      create: () => dockerService.createFluxDockerNetwork(),
      options: { Name: 'fluxDockerNetwork', IPAM: { Config: [{ Subnet: '172.23.0.0/24', Gateway: '172.23.0.1' }] } },
      exists: 'Flux Network already exists.',
    },
    {
      title: 'createFluxAppDockerNetwork tests',
      create: () => dockerService.createFluxAppDockerNetwork('MyAppName', 52),
      options: { Name: 'fluxDockerNetwork_MyAppName', IPAM: { Config: [{ Subnet: '172.23.52.0/24', Gateway: '172.23.52.1' }] } },
      exists: 'Flux App Network of MyAppName already exists.',
    },
  ].forEach(({ title, create, options, exists }) => {
    describe(title, () => {
      let inspected;
      let created;

      beforeEach(() => {
        sinon.stub(fluxNetworkHelper, 'applyContainerEgressRules').resolves(true);
        noAppNetworks();
        inspected = sinon.stub();
        answerReads(inspected);
        created = sinon.stub(Dockerode.prototype, 'createNetwork').callsFake(async () => new Dockerode().getNetwork(options.Name));
      });

      afterEach(() => {
        sinon.restore();
      });

      it('creates the network with its own range when docker does not know it', async () => {
        inspected.rejects(Object.assign(new Error('network not found'), { statusCode: 404 }));

        const response = await create();

        sinon.assert.calledOnceWithExactly(created, { ...options, abortSignal: sinon.match.instanceOf(AbortSignal) });
        expect(response.id).to.equal(options.Name);
      });

      it('leaves a network docker already knows', async () => {
        inspected.resolves({ Name: options.Name, Id: '3f2c' });

        expect(await create()).to.equal(exists);
        sinon.assert.notCalled(created);
      });
    });
  });

  describe('appDockerNetworkConnect tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    function stubInspectWithNetworks(networks) {
      const inspectStub = sinon.stub().resolves({ NetworkSettings: { Networks: networks } });
      sinon.stub(Dockerode.prototype, 'getContainer').returns({ inspect: inspectStub });
      return inspectStub;
    }

    function stubInspectThrows(error) {
      const inspectStub = sinon.stub().rejects(error);
      sinon.stub(Dockerode.prototype, 'getContainer').returns({ inspect: inspectStub });
      return inspectStub;
    }

    it('connects the container when not already attached', async () => {
      stubInspectWithNetworks({ bridge: {} });
      const connectStub = sinon.stub().resolves();
      const getNetworkStub = sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await dockerService.appDockerNetworkConnect('fluxweb_myapp', 'fluxDockerNetwork_dep');

      sinon.assert.calledOnceWithExactly(getNetworkStub, 'fluxDockerNetwork_dep');
      sinon.assert.calledOnceWithExactly(connectStub, { Container: 'fluxweb_myapp', abortSignal: sinon.match.instanceOf(AbortSignal) });
    });

    it('names the address it is given', async () => {
      stubInspectWithNetworks({});
      const connectStub = sinon.stub().resolves();
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await dockerService.appDockerNetworkConnect('fluxweb_myapp', 'fluxDockerNetwork_myapp', '172.23.1.7');

      expect(connectStub.firstCall.args[0].EndpointConfig).to.deep.equal({ IPAMConfig: { IPv4Address: '172.23.1.7' } });
    });

    it('skips the connect call when the container is already attached', async () => {
      stubInspectWithNetworks({ fluxDockerNetwork_dep: {} });
      const connectStub = sinon.stub().resolves();
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await dockerService.appDockerNetworkConnect('fluxweb_myapp', 'fluxDockerNetwork_dep');

      sinon.assert.notCalled(connectStub);
    });

    it('still attempts to connect when inspect fails', async () => {
      stubInspectThrows(new Error('inspect transient'));
      const connectStub = sinon.stub().resolves();
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await dockerService.appDockerNetworkConnect('fluxweb_myapp', 'fluxDockerNetwork_dep');

      sinon.assert.calledOnceWithExactly(connectStub, { Container: 'fluxweb_myapp', abortSignal: sinon.match.instanceOf(AbortSignal) });
    });

    it('resolves when a connect fails and the container is on the network by then', async () => {
      const inspectStub = sinon.stub();
      inspectStub.onFirstCall().resolves({ NetworkSettings: { Networks: { bridge: {} } } });
      inspectStub.onSecondCall().resolves({ NetworkSettings: { Networks: { bridge: {}, fluxDockerNetwork_dep: {} } } });
      sinon.stub(Dockerode.prototype, 'getContainer').returns({ inspect: inspectStub });
      const connectStub = sinon.stub().rejects(new Error('whatever docker says'));
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await expect(dockerService.appDockerNetworkConnect('fluxweb_myapp', 'fluxDockerNetwork_dep')).to.not.be.rejected;
    });

    it('rejects when a connect fails and the container is not on the network, whatever the error says', async () => {
      stubInspectWithNetworks({ bridge: {} });
      const error = new Error('endpoint with name fluxweb_myapp already exists in network fluxDockerNetwork_dep');
      error.statusCode = 403;
      const connectStub = sinon.stub().rejects(error);
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await expect(dockerService.appDockerNetworkConnect('fluxweb_myapp', 'fluxDockerNetwork_dep')).to.be.rejectedWith('already exists in network');
    });

    it('rejects with the connect\'s own error', async () => {
      stubInspectWithNetworks({ bridge: {} });
      const error = new Error('network fluxDockerNetwork_dep not found');
      error.statusCode = 404;
      const connectStub = sinon.stub().rejects(error);
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await expect(dockerService.appDockerNetworkConnect('fluxweb_myapp', 'fluxDockerNetwork_dep')).to.be.rejectedWith('not found');
    });

    it('rethrows a generic 403 that is not already-exists', async () => {
      stubInspectWithNetworks({ bridge: {} });
      const error = new Error('operation not permitted on swarm-scoped network');
      error.statusCode = 403;
      const connectStub = sinon.stub().rejects(error);
      sinon.stub(Dockerode.prototype, 'getNetwork').returns({ connect: connectStub });

      await expect(dockerService.appDockerNetworkConnect('fluxweb_myapp', 'fluxDockerNetwork_dep')).to.be.rejectedWith('swarm-scoped');
    });
  });

  describe('starting and connecting a container on its networks', () => {
    const OWN = 'fluxDockerNetwork_myapp';
    const LINKED = 'fluxDockerNetwork_dep';
    let containers;
    let calls;
    let refuse;
    let networkIds;

    // A docker holding containers by name, which keeps the networks they are connected to.
    const container = (name, networks, { running = false } = {}) => {
      containers[name] = {
        Id: name, Name: `/${name}`, Mounts: [], Config: { Labels: {} }, State: { Running: running },
        HostConfig: { NetworkMode: OWN }, NetworkSettings: { Networks: networks },
      };
    };
    const at = (address, id) => ({ IPAMConfig: { IPv4Address: address }, ...(id && { NetworkID: id }) });
    const networksOf = (name) => containers[name].NetworkSettings.Networks;

    beforeEach(() => {
      containers = {};
      calls = [];
      refuse = {};
      networkIds = { [OWN]: 'own-1', [LINKED]: 'dep-1' };
      sinon.stub(Dockerode.prototype, 'listNetworks').callsFake(async () => Object.entries(networkIds).map(([Name, Id]) => ({ Name, Id })));
      sinon.stub(Dockerode.prototype, 'listContainers').callsFake(async ({ filters }) => {
        const { network } = JSON.parse(filters ?? '{}');
        return Object.values(containers).filter((c) => !network || c.NetworkSettings.Networks[network[0]])
          .map(({ Id, Name, NetworkSettings }) => ({ Id, Names: [Name], NetworkSettings }));
      });
      sinon.stub(Dockerode.prototype, 'getContainer').callsFake((id) => ({
        inspect: async () => structuredClone(containers[id]),
        start: async () => { calls.push(`start ${id}`); containers[id].State.Running = true; },
        restart: async () => { calls.push(`restart ${id}`); },
      }));
      sinon.stub(Dockerode.prototype, 'getNetwork').callsFake((network) => ({
        id: network,
        connect: async ({ Container, EndpointConfig }) => {
          calls.push(`connect ${Container} ${network}`);
          if (refuse[network]) throw new Error(refuse[network]);
          networksOf(Container)[network] = EndpointConfig ?? {};
        },
        disconnect: async ({ Container }) => {
          calls.push(`disconnect ${Container} ${network}`);
          delete networksOf(Container)[network];
        },
      }));
      // a network inspect goes through docker-modem
      sinon.stub(new Dockerode().modem.constructor.prototype, 'dial').callsFake((request, callback) => {
        callback(null, { IPAM: { Config: [{ Subnet: '172.23.1.0/24', Gateway: '172.23.1.1' }] }, Containers: {} });
      });
    });

    afterEach(() => sinon.restore());

    [
      { what: 'that has run', ids: ['own-1', 'dep-1'] },
      { what: 'that has never run, whose connections have no id', ids: [] },
    ].forEach(({ what, ids: [own, dep] }) => {
      it(`starts a container on its networks ${what} without connecting anything`, async () => {
        container('fluxweb_myapp', { [OWN]: at('172.23.1.2', own), [LINKED]: at('172.23.1.3', dep) });
        await dockerService.appDockerStart('fluxweb_myapp', [LINKED]);
        expect(calls).to.deep.equal(['start fluxweb_myapp']);
      });
    });

    [{ what: 'a linked app\'s', network: LINKED }, { what: 'its own', network: OWN }].forEach(({ what, network }) => {
      it(`connects a stopped container again when ${what} network was removed and made again`, async () => {
        container('fluxweb_myapp', { [OWN]: at('172.23.1.2', 'own-1'), [LINKED]: at('172.23.1.3', 'dep-1') });
        networkIds[network] = 'made-again';
        await dockerService.appDockerStart('fluxweb_myapp', [LINKED]);
        expect(calls).to.deep.equal([`disconnect fluxweb_myapp ${network}`, `connect fluxweb_myapp ${network}`, 'start fluxweb_myapp']);
        expect(networksOf('fluxweb_myapp')[network].IPAMConfig.IPv4Address).to.match(/^172\.23\.1\./);
      });
    });

    it('takes a stopped container off the network of a linked app that is gone', async () => {
      container('fluxweb_myapp', { [OWN]: at('172.23.1.2', 'own-1'), [LINKED]: at('172.23.1.3', 'dep-1') });
      delete networkIds[LINKED];
      await dockerService.appDockerStart('fluxweb_myapp', []);
      expect(calls).to.deep.equal([`disconnect fluxweb_myapp ${LINKED}`, 'start fluxweb_myapp']);
    });

    it('takes a container off nothing when docker cannot say which networks it has', async () => {
      container('fluxweb_myapp', { [OWN]: at('172.23.1.2', 'own-1') });
      Dockerode.prototype.listNetworks.rejects(new Error('docker did not answer'));
      await expect(dockerService.appDockerStart('fluxweb_myapp')).to.be.rejectedWith('docker did not answer');
      expect(calls).to.deep.equal([]);
    });

    it('connects what a stopped container is missing before it starts it', async () => {
      container('fluxweb_myapp', {});
      container('fluxdb_myapp', { [OWN]: at('172.23.1.2') });
      await dockerService.appDockerStart('fluxweb_myapp', [LINKED]);
      expect(calls).to.deep.equal([`connect fluxweb_myapp ${OWN}`, `connect fluxweb_myapp ${LINKED}`, 'start fluxweb_myapp']);
      expect(networksOf('fluxweb_myapp')[OWN], 'an address no other component holds').to.deep.equal(at('172.23.1.3'));
    });

    it('does not start a container it cannot put on its own network', async () => {
      container('fluxweb_myapp', {});
      refuse[OWN] = 'network not found';
      await expect(dockerService.appDockerStart('fluxweb_myapp', [LINKED])).to.be.rejectedWith('network not found');
      expect(calls).to.deep.equal([`connect fluxweb_myapp ${OWN}`]);
    });

    it('starts a container without a linked app\'s network it cannot connect', async () => {
      container('fluxweb_myapp', { [OWN]: at('172.23.1.2') });
      refuse[LINKED] = 'network not found';
      await dockerService.appDockerStart('fluxweb_myapp', [LINKED]);
      expect(calls).to.deep.equal([`connect fluxweb_myapp ${LINKED}`, 'start fluxweb_myapp']);
    });

    it('gives a container with no fixed address on a linked app\'s network one no stopped container there has', async () => {
      container('fluxweb_myapp', { [OWN]: at('172.23.1.2'), [LINKED]: {} });
      container('fluxapi_dep', { [LINKED]: at('172.23.1.2') });
      await dockerService.appDockerStart('fluxweb_myapp', [LINKED]);
      expect(calls).to.deep.equal([`disconnect fluxweb_myapp ${LINKED}`, `connect fluxweb_myapp ${LINKED}`, 'start fluxweb_myapp']);
      expect(networksOf('fluxweb_myapp')[LINKED]).to.deep.equal(at('172.23.1.3'));
    });

    it('connects a stopped container a restart starts', async () => {
      container('fluxweb_myapp', {});
      await dockerService.appDockerRestart('fluxweb_myapp');
      expect(calls).to.deep.equal([`connect fluxweb_myapp ${OWN}`, 'start fluxweb_myapp']);
    });

    it('starts a stopped container a restart finds as a start does: off a network that is gone, and on its linked app\'s', async () => {
      container('fluxweb_myapp', { [OWN]: at('172.23.1.2', 'own-1'), [LINKED]: at('172.23.1.3', 'dep-1') });
      networkIds[LINKED] = 'dep-2';
      await dockerService.appDockerRestart('fluxweb_myapp', [LINKED]);
      expect(calls).to.deep.equal([`disconnect fluxweb_myapp ${LINKED}`, `connect fluxweb_myapp ${LINKED}`, 'start fluxweb_myapp']);
    });

    it('connects a running container, and only connects it', async () => {
      container('fluxweb_myapp', {}, { running: true });
      await dockerService.appDockerConnectNetworks('fluxweb_myapp', [LINKED]);
      expect(calls).to.deep.equal([`connect fluxweb_myapp ${OWN}`, `connect fluxweb_myapp ${LINKED}`]);
    });

    it('gives two components connected at once an address each', async () => {
      container('fluxweb_myapp', {});
      container('fluxdb_myapp', {});
      await Promise.all(['fluxweb_myapp', 'fluxdb_myapp'].map((name) => dockerService.appDockerStart(name)));
      const addresses = ['fluxweb_myapp', 'fluxdb_myapp'].map((name) => networksOf(name)[OWN].IPAMConfig.IPv4Address);
      expect(addresses).to.have.members(['172.23.1.2', '172.23.1.3']);
    });
  });

  describe('getAppContainerNames tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('returns multi-component and legacy single-component containers, anchored to flux/zel', async () => {
      sinon.stub(Dockerode.prototype, 'listContainers').resolves([
        { Names: ['/fluxweb_myapp'] },
        { Names: ['/fluxapi_myapp'] },
        { Names: ['/fluxother_differentapp'] },
        { Names: ['/fluxmyapp'] },
        { Names: ['/zelmyapp'] },
        { Names: ['/someoneelse_myapp'] }, // missing flux/zel prefix — must NOT match
      ]);

      const names = await dockerService.getAppContainerNames('myapp');

      expect(names).to.have.members(['fluxweb_myapp', 'fluxapi_myapp', 'fluxmyapp']);
      expect(names).to.not.include('fluxother_differentapp');
      expect(names).to.not.include('someoneelse_myapp');
    });

    it('escapes regex metacharacters in the app name', async () => {
      sinon.stub(Dockerode.prototype, 'listContainers').resolves([
        { Names: ['/fluxweb_my-app'] },
      ]);

      const names = await dockerService.getAppContainerNames('my-app');

      expect(names).to.eql(['fluxweb_my-app']);
    });
  });

  // Docker reads a NanoCpus of 0 as no limit, which gives the container every core
  // on the node.
  describe('appDockerUpdateCpu tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('updates the container to the limit it is given', async () => {
      stubContainerListing();
      const update = sinon.stub(Dockerode.Container.prototype, 'update').resolves();

      await dockerService.appDockerUpdateCpu('website', 80000000);

      sinon.assert.calledOnceWithExactly(update, { NanoCpus: 80000000, abortSignal: sinon.match.instanceOf(AbortSignal) });
    });

    it('refuses a limit of nothing', async () => {
      stubContainerListing();
      const update = sinon.stub(Dockerode.Container.prototype, 'update').resolves();

      await expect(dockerService.appDockerUpdateCpu('website', 0))
        .to.eventually.be.rejectedWith('is not a limit');

      sinon.assert.notCalled(update);
    });
  });

  describe('appDockerCreate tests', () => {
    let dockerStub;
    let createVolume;
    const appName = 'fluxwebsite';
    // Use the same path that dockerService will compute at runtime
    const fluxDirPath = process.env.FLUXOS_PATH || path.join(process.env.HOME, 'zelflux');
    // eslint-disable-next-line no-unused-vars
    const appsFolder = `${fluxDirPath}/ZelApps/`;
    const baseNodeApp = {
      name: 'website',
      commands: [
        '--chain',
        'kusama',
      ],
      containerData: '/chaindata',
      cpu: 0.8,
      description: 'This is my test app',
      domains: [
        'testing.runonflux.io',
        'testing.runonflux.io',
        'testing.runonflux.io',
      ],
      enviromentParameters: [],
      hash: '99b685ffcf5fe244981fcd4dd52cf055b19bfb6ded91f96f9d8179cee09700cf',
      hdd: 20,
      height: 1052918,
      owner: '196GJWyLxzAw3MirTT7Bqs2iGpUQio29GH',
      ram: 1800,
      repotag: 'runonflux/website',
      tiered: false,
      instances: 3,
    };

    // This node as nodeSigner gives it: signing as itself in version 1, and in version 2.
    const versionOneSigner = { version: 1, pubKey: '03aa', sign: async () => 'signature-1' };
    const versionTwoSigner = {
      version: 2, from: `${'ab'.repeat(32)}:0`, cert: 'certificate', sign: async () => 'signature-2',
    };

    // eslint-disable-next-line no-unused-vars
    const baseExpectedConfig = {
      Image: 'runonflux/website',
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Cmd: ['--chain', 'kusama'],
      Env: [],
      Tty: false,
    };
    beforeEach(() => {
      dockerStub = sinon.stub(Dockerode.prototype, 'createContainer').returns(Promise.resolve('created'));
      // Docker as an empty node answers: the app's network has its range and no
      // container yet, and the storage driver needs no quota.
      sinon.stub(networkProto, 'inspect').resolves({ IPAM: { Config: [{ Subnet: '172.23.50.0/24', Gateway: '172.23.50.1' }] }, Containers: {} });
      sinon.stub(Dockerode.prototype, 'listContainers').resolves([]);
      sinon.stub(Dockerode.prototype, 'info').resolves({ CgroupDriver: 'systemd', DriverStatus: [['Backing Filesystem', 'extfs']] });
      // and holds no volume for the app's yet
      sinon.stub(volumeProto, 'inspect').rejects(Object.assign(new Error('no such volume'), { statusCode: 404 }));
      sinon.stub(volumeProto, 'remove').resolves();
      createVolume = sinon.stub(Dockerode.prototype, 'createVolume').resolves({});
    });

    afterEach(() => {
      sinon.restore();
    });

    // The request to Flux Storage is signed as this node. A node that cannot
    // sign refuses here rather than sending a header with null where the
    // signature goes and reading the storage's refusal back as a bad URL.
    it('refuses to fetch parameters from Flux Storage when this node cannot sign the request', async () => {
      sinon.stub(nodeSigner, 'nodeSigner').resolves(null);
      const fetch = sinon.stub(serviceHelper, 'axiosGet').resolves({ data: ['A=1'] });
      const nodeApp = {
        ...baseNodeApp,
        enviromentParameters: ['F_S_ENV=https://storage.runonflux.io/v1/env/123'],
        containerPorts: [],
        ports: [],
        version: 3,
      };

      await expect(dockerService.appDockerCreate(nodeApp, appName, true))
        .to.eventually.be.rejectedWith('failed to be obtained');

      sinon.assert.notCalled(fetch);
      sinon.assert.notCalled(dockerStub);
    });

    // The link decides where a node sends a request carrying its own signature,
    // so it is checked before the request is built rather than trusted because
    // the specification was signed by its owner. Anyone who can register an app
    // writes this field.
    it('refuses to fetch parameters from anywhere but Flux storage', async () => {
      sinon.stub(nodeSigner, 'nodeSigner').resolves(versionOneSigner);
      const fetch = sinon.stub(serviceHelper, 'axiosGet').resolves({ data: ['A=1'] });
      const nodeApp = {
        ...baseNodeApp,
        enviromentParameters: ['F_S_ENV=http://169.254.169.254/latest/meta-data/'],
        containerPorts: [],
        ports: [],
        version: 3,
      };

      await expect(dockerService.appDockerCreate(nodeApp, appName, true))
        .to.eventually.be.rejectedWith('does not address Flux storage');

      sinon.assert.notCalled(fetch);
      sinon.assert.notCalled(dockerStub);
    });

    // A component registered before submissions were held to a minimum cpu can
    // still carry 0, and docker would run it with every core on the node.
    it('refuses to create a container without a CPU limit', async () => {
      const nodeApp = {
        ...baseNodeApp,
        cpu: 0,
        containerPorts: [],
        ports: [],
        version: 3,
      };

      await expect(dockerService.appDockerCreate(nodeApp, appName, true))
        .to.eventually.be.rejectedWith('is not a limit');

      sinon.assert.notCalled(dockerStub);
    });

    it('creates the container with the limit its cpu gives', async () => {
      const nodeApp = {
        ...baseNodeApp,
        cpu: 0.1,
        containerPorts: [],
        ports: [],
        version: 3,
      };

      await dockerService.appDockerCreate(nodeApp, appName, true);

      sinon.assert.calledOnce(dockerStub);
      expect(dockerStub.firstCall.args[0].HostConfig.NanoCPUs).to.equal(100000000);
    });

    it('lets the container swap exactly the GB of swap its component paid for', async () => {
      const nodeApp = {
        ...baseNodeApp,
        containerPorts: [],
        ports: [],
        version: 3,
      };

      await dockerService.appDockerCreate(nodeApp, appName, true);

      const { Memory, MemorySwap } = dockerStub.firstCall.args[0].HostConfig;
      expect(Memory).to.equal(1800 * 1024 * 1024);
      expect(MemorySwap - Memory).to.equal(config.fluxapps.defaultSwap * 1000 * 1000 * 1000);
    });

    // The link the door approved is the link the fetch requests. Read by
    // splitting on the marker, a second occurrence of it inside the query
    // truncates the URL, and the node then asks for something nothing
    // validated.
    it('requests the whole link the marker carries', async () => {
      sinon.stub(nodeSigner, 'nodeSigner').resolves(versionOneSigner);
      const fetch = sinon.stub(serviceHelper, 'axiosGet').resolves({ data: ['A=1'] });
      const link = 'https://storage.runonflux.io/v1/env/123?x=F_S_ENV=y';
      const nodeApp = {
        ...baseNodeApp,
        enviromentParameters: [`F_S_ENV=${link}`],
        containerPorts: [],
        ports: [],
        version: 3,
      };

      await dockerService.appDockerCreate(nodeApp, appName, true);

      sinon.assert.calledOnce(fetch);
      expect(fetch.firstCall.args[0]).to.equal(link);
    });

    // Flux Storage takes a request from the node the list shows at its source IP: in
    // version 1 by its key alone, in version 2 by the collateral and certificate it
    // names, with the message saying which.
    for (const [form, signer, extra] of [
      ['version 1, naming no collateral', () => versionOneSigner, {}],
      ['version 2, naming its collateral and certificate', () => versionTwoSigner, { 'flux-from': `${'ab'.repeat(32)}:0`, 'flux-cert': 'certificate' }],
    ]) {
      it(`signs the request to Flux Storage in ${form}`, async () => {
        const used = signer();
        sinon.stub(nodeSigner, 'nodeSigner').resolves(used);
        const fetch = sinon.stub(serviceHelper, 'axiosGet').resolves({ data: ['A=1'] });
        const link = 'https://storage.runonflux.io/v1/env/123';
        const nodeApp = {
          ...baseNodeApp,
          enviromentParameters: [`F_S_ENV=${link}`],
          containerPorts: [],
          ports: [],
          version: 3,
        };

        await dockerService.appDockerCreate(nodeApp, appName, true);

        const { headers } = fetch.firstCall.args[1];
        expect(headers['flux-message']).to.match(new RegExp(`^${used.version}${link.replace(/[.?/]/g, '\\$&')}\\d{13}$`));
        expect(headers['flux-signature']).to.equal(`signature-${used.version}`);
        expect(headers['flux-app']).to.equal(appName);
        expect(headers['flux-from']).to.equal(extra['flux-from']);
        expect(headers['flux-cert']).to.equal(extra['flux-cert']);
      });
    }

    // The command marker is fetched by the same rules as the environment one,
    // and pinned separately: one reading them differently is how the two
    // drifted apart.
    it('requests the whole link the command marker carries', async () => {
      sinon.stub(nodeSigner, 'nodeSigner').resolves(versionOneSigner);
      const fetch = sinon.stub(serviceHelper, 'axiosGet').resolves({ data: ['--chain'] });
      const link = 'https://storage.runonflux.io/v1/cmd/123?x=F_S_CMD=y';
      const nodeApp = {
        ...baseNodeApp,
        commands: [`F_S_CMD=${link}`],
        enviromentParameters: [],
        containerPorts: [],
        ports: [],
        version: 3,
      };

      await dockerService.appDockerCreate(nodeApp, appName, true);

      sinon.assert.calledOnce(fetch);
      expect(fetch.firstCall.args[0]).to.equal(link);
    });

    it('refuses a command link that does not address Flux storage', async () => {
      sinon.stub(nodeSigner, 'nodeSigner').resolves(versionOneSigner);
      const fetch = sinon.stub(serviceHelper, 'axiosGet').resolves({ data: ['--chain'] });
      const nodeApp = {
        ...baseNodeApp,
        commands: ['F_S_CMD=https://storage.runonflux.io:8443/v1/cmd/123'],
        enviromentParameters: [],
        containerPorts: [],
        ports: [],
        version: 3,
      };

      await expect(dockerService.appDockerCreate(nodeApp, appName, true))
        .to.eventually.be.rejectedWith('does not address Flux storage');

      sinon.assert.notCalled(fetch);
      sinon.assert.notCalled(dockerStub);
    });

    // An address is more than a host: another port on the same machine is
    // another service, and the node signs whatever it sends there.
    it('refuses a link naming another port on the storage host', async () => {
      sinon.stub(nodeSigner, 'nodeSigner').resolves(versionOneSigner);
      const fetch = sinon.stub(serviceHelper, 'axiosGet').resolves({ data: ['A=1'] });
      const nodeApp = {
        ...baseNodeApp,
        enviromentParameters: ['F_S_ENV=https://storage.runonflux.io:8443/v1/env/123'],
        containerPorts: [],
        ports: [],
        version: 3,
      };

      await expect(dockerService.appDockerCreate(nodeApp, appName, true))
        .to.eventually.be.rejectedWith('does not address Flux storage');

      sinon.assert.notCalled(fetch);
      sinon.assert.notCalled(dockerStub);
    });

    // The host is the whole of the check, so a storage answering 302 would
    // otherwise choose the node's next request for it.
    it('does not follow a redirect away from Flux storage', async () => {
      sinon.stub(nodeSigner, 'nodeSigner').resolves(versionOneSigner);
      const fetch = sinon.stub(serviceHelper, 'axiosGet').resolves({ data: ['A=1'] });
      const nodeApp = {
        ...baseNodeApp,
        enviromentParameters: ['F_S_ENV=https://storage.runonflux.io/v1/env/123'],
        containerPorts: [],
        ports: [],
        version: 3,
      };

      await dockerService.appDockerCreate(nodeApp, appName, true);

      sinon.assert.calledOnce(fetch);
      expect(fetch.firstCall.args[0]).to.equal('https://storage.runonflux.io/v1/env/123');
      expect(fetch.firstCall.args[1].maxRedirects).to.equal(0);
    });

    it('mounts a file mount as its file in the file-mounts folder, a subpath of the app\'s docker volume', async () => {
      const nodeApp = {
        ...baseNodeApp, containerData: '/chaindata|f:settings.json:/etc/settings.json|m:mods:/mods', containerPorts: [], ports: [], version: 3,
      };

      await dockerService.appDockerCreate(nodeApp, appName, true);

      const mounts = dockerStub.firstCall.args[0].HostConfig.Mounts;
      const asked = (target) => mounts.find((mount) => mount.Target === target);
      expect(asked('/etc/settings.json')).to.include({ Type: 'volume', Source: 'fluxvolume_fluxwebsite_fluxwebsite' });
      expect(asked('/etc/settings.json').VolumeOptions).to.deep.equal({ Subpath: 'file-mounts/settings.json', NoCopy: true });
      expect(asked('/mods').VolumeOptions).to.deep.equal({ Subpath: 'mods', NoCopy: true });
    });

    it('should create an app given proper parameters for specs version > 1', async () => {
      const nodeApp = {
        ...baseNodeApp,
        containerPorts: [
          '30333',
          '9933',
          '9944',
        ],
        ports: [
          '31113',
          '31112',
          '31111',
        ],
        version: 3,
      };

      await dockerService.appDockerCreate(nodeApp, appName, true);

      sinon.assert.calledOnce(dockerStub);
      const actualConfig = dockerStub.firstCall.args[0];

      // Check key properties instead of exact match
      expect(actualConfig.Image).to.equal('runonflux/website');
      expect(actualConfig.name).to.equal('fluxwebsite_fluxwebsite');
      expect(actualConfig.Hostname).to.equal('website');
      expect(actualConfig.HostConfig.NanoCPUs).to.equal(800000000);
      expect(actualConfig.HostConfig.Memory).to.equal(1887436800);
      expect(actualConfig.HostConfig.Mounts).to.have.lengthOf(1);
      expect(actualConfig.HostConfig.Mounts[0]).to.deep.equal({
        Type: 'volume', Source: 'fluxvolume_fluxwebsite_fluxwebsite', Target: '/chaindata', ReadOnly: false, VolumeOptions: { Subpath: 'appdata', NoCopy: true },
      });
    });

    it('should create an app given proper parameters for specs version > 1 and parameter component == false', async () => {
      const nodeApp = {
        ...baseNodeApp,
        containerPorts: [
          '30333',
          '9933',
          '9944',
        ],
        ports: [
          '31113',
          '31112',
          '31111',
        ],
        version: 3,
      };

      await dockerService.appDockerCreate(nodeApp, appName, false);

      sinon.assert.calledOnce(dockerStub);
      const actualConfig = dockerStub.firstCall.args[0];

      // Check key properties instead of exact match
      expect(actualConfig.Image).to.equal('runonflux/website');
      expect(actualConfig.name).to.equal('fluxwebsite');
      expect(actualConfig.Hostname).to.equal('website');
      expect(actualConfig.HostConfig.NanoCPUs).to.equal(800000000);
      expect(actualConfig.HostConfig.Memory).to.equal(1887436800);
      expect(actualConfig.HostConfig.Mounts).to.have.lengthOf(1);
      expect(actualConfig.HostConfig.Mounts[0]).to.deep.equal({
        Type: 'volume', Source: 'fluxvolume_fluxwebsite', Target: '/chaindata', ReadOnly: false, VolumeOptions: { Subpath: 'appdata', NoCopy: true },
      });
    });

    // A container is given each entry of an app volume as a subpath of the docker
    // volume that stands for it, which docker opens without leaving the volume.
    describe('the docker volume that stands for the app volume', () => {
      const nodeApp = {
        ...baseNodeApp, containerPort: '9933', port: '31112', version: 1,
      };
      const device = `${appsFolder}fluxwebsite_fluxwebsite`;
      const holds = (volume) => { volumeProto.inspect.resolves(volume); };

      it('is made for the path the app volume is mounted at, before the container', async () => {
        await dockerService.appDockerCreate(nodeApp, appName, true);

        sinon.assert.calledOnce(createVolume);
        expect(createVolume.firstCall.args[0]).to.include({ Name: 'fluxvolume_fluxwebsite_fluxwebsite', Driver: 'local' });
        expect(createVolume.firstCall.args[0].DriverOpts).to.deep.equal({ type: 'none', o: 'bind', device });
        sinon.assert.callOrder(createVolume, dockerStub);
      });

      it('is kept when docker holds it for that path', async () => {
        holds({ Driver: 'local', Options: { type: 'none', o: 'bind', device } });

        await dockerService.appDockerCreate(nodeApp, appName, true);

        sinon.assert.notCalled(createVolume);
        sinon.assert.notCalled(volumeProto.remove);
        sinon.assert.calledOnce(dockerStub);
      });

      it('is replaced when docker holds the name for another path', async () => {
        holds({ Driver: 'local', Options: { type: 'none', o: 'bind', device: '/somewhere/else' } });

        await dockerService.appDockerCreate(nodeApp, appName, true);

        sinon.assert.callOrder(volumeProto.remove, createVolume, dockerStub);
      });

      it('makes no container when docker will not let go of a volume that stands for another path', async () => {
        holds({ Driver: 'local', Options: { type: 'none', o: 'bind', device: '/somewhere/else' } });
        volumeProto.remove.rejects(new Error('volume is in use'));

        await expect(dockerService.appDockerCreate(nodeApp, appName, true)).to.eventually.be.rejectedWith('volume is in use');

        sinon.assert.notCalled(dockerStub);
      });

      it('makes no container when docker cannot say whether it holds the volume', async () => {
        volumeProto.inspect.rejects(Object.assign(new Error('socket hang up'), { statusCode: 500 }));

        await expect(dockerService.appDockerCreate(nodeApp, appName, true)).to.eventually.be.rejectedWith('socket hang up');

        sinon.assert.notCalled(dockerStub);
      });
    });

    it('should create an app given proper parameters for specs version 1', async () => {
      const nodeApp = {
        ...baseNodeApp,
        containerPort: '9933',
        port: '31112',
        version: 1,
      };

      await dockerService.appDockerCreate(nodeApp, appName, true);

      sinon.assert.calledOnce(dockerStub);
      const actualConfig = dockerStub.firstCall.args[0];

      // Check key properties instead of exact match
      expect(actualConfig.Image).to.equal('runonflux/website');
      expect(actualConfig.name).to.equal('fluxwebsite_fluxwebsite');
      expect(actualConfig.Hostname).to.equal('website');
      expect(actualConfig.HostConfig.NanoCPUs).to.equal(800000000);
      expect(actualConfig.HostConfig.Memory).to.equal(1887436800);
      expect(actualConfig.HostConfig.Mounts).to.have.lengthOf(1);
      expect(actualConfig.HostConfig.Mounts[0]).to.deep.equal({
        Type: 'volume', Source: 'fluxvolume_fluxwebsite_fluxwebsite', Target: '/chaindata', ReadOnly: false, VolumeOptions: { Subpath: 'appdata', NoCopy: true },
      });
    });

    it('should throw error if the config is incorrect', async () => {
      const nodeApp = {
        testing: 'testing',
      };

      await expect(dockerService.appDockerCreate(nodeApp, appName, true)).to.eventually.be.rejectedWith('is not a limit');
    });

    describe('the app\'s slice', () => {
      const nodeApp = {
        ...baseNodeApp, containerPorts: [], ports: [], version: 3,
      };
      const created = () => dockerStub.firstCall.args[0];
      it('puts the container in its app\'s slice', async () => {
        Dockerode.prototype.info.resolves({ CgroupDriver: 'systemd', DriverStatus: [] });

        await dockerService.appDockerCreate(nodeApp, 'my-app', true);

        expect(created().HostConfig.CgroupParent).to.equal('flux-my\\x2dapp.slice');
      });
    });
  });
  describe('loadImage tests', () => {
    const ID = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';

    /** What the daemon writes back: newline-delimited JSON, one object per line. */
    const narration = (lines) => lines.map((line) => `${JSON.stringify(line)}\n`).join('');

    /** Deliver a body in the pieces a network actually hands over. */
    const delivered = (pieces) => {
      const stream = new PassThrough();
      process.nextTick(() => {
        pieces.forEach((piece) => stream.write(piece));
        stream.end();
      });
      return stream;
    };

    afterEach(() => {
      sinon.restore();
    });

    it('finds an id whose line arrived in two pieces', async () => {
      // The bug this covers. The narration was matched by concatenating chunks
      // and then clearing the buffer on EVERY chunk, so nothing was ever
      // carried forward: a line split across two writes matched neither half,
      // and an archive that did contain the image reported that it did not -
      // and the node went and asked more peers for thirteen megabytes it
      // already had.
      const body = narration([{ stream: `Loaded image ID: ${ID}\n` }]);
      const half = Math.floor(body.length / 2);
      sinon.stub(Dockerode.prototype, 'loadImage')
        .resolves(delivered([body.slice(0, half), body.slice(half)]));

      const loaded = await dockerService.loadImage(new PassThrough());

      expect(loaded.ids).to.deep.equal([ID]);
    });

    it('reports a tagged image too, under the name it was given', async () => {
      // Docker says "Loaded image ID:" for an untagged image and "Loaded
      // image:" for a tagged one. Reading only the first form left anything
      // tagged on the disk with nothing that could name it - carrying whatever
      // name the sender chose.
      sinon.stub(Dockerode.prototype, 'loadImage').resolves(delivered([narration([
        { stream: `Loaded image ID: ${ID}\n` },
        { stream: 'Loaded image: runonflux/website:latest\n' },
      ])]));

      const loaded = await dockerService.loadImage(new PassThrough());

      expect(loaded.ids).to.deep.equal([ID]);
      expect(loaded.tags).to.deep.equal(['runonflux/website:latest']);
    });

    it('reports every id an archive brought, not just the first', async () => {
      const second = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';
      sinon.stub(Dockerode.prototype, 'loadImage').resolves(delivered([narration([
        { stream: `Loaded image ID: ${ID}\n` },
        { stream: `Loaded image ID: ${second}\n` },
      ])]));

      const loaded = await dockerService.loadImage(new PassThrough());

      expect(loaded.ids).to.deep.equal([ID, second]);
    });

    it('says nothing arrived when the daemon named nothing', async () => {
      sinon.stub(Dockerode.prototype, 'loadImage')
        .resolves(delivered([narration([{ stream: 'The archive was empty\n' }])]));

      const loaded = await dockerService.loadImage(new PassThrough());

      expect(loaded).to.deep.equal({ ids: [], tags: [] });
    });
  });

  describe('tagImage tests', () => {
    const ID = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
    let getImageStub;

    afterEach(() => {
      if (getImageStub) getImageStub.restore();
      getImageStub = null;
    });

    it('names an image, splitting the reference the way the daemon wants it', async () => {
      // The daemon takes the repository and the tag as separate fields, so the
      // reference has to be taken apart. A registry host carries a colon of its
      // own when it names a port, which is why the tag is cut from the LAST one
      // and only when no slash follows it.
      const tag = sinon.stub().resolves();
      getImageStub = sinon.stub(Dockerode.prototype, 'getImage').returns({ tag });

      await dockerService.tagImage(ID, 'fluxregistry:5000/runonflux/flux-volume-tools:v1.1.0');

      expect(getImageStub.calledOnceWith(ID)).to.equal(true);
      sinon.assert.calledOnceWithExactly(tag, {
        repo: 'fluxregistry:5000/runonflux/flux-volume-tools',
        tag: 'v1.1.0',
        abortSignal: sinon.match.instanceOf(AbortSignal),
      });
    });

    it('defaults the tag when the reference carries none', async () => {
      const tag = sinon.stub().resolves();
      getImageStub = sinon.stub(Dockerode.prototype, 'getImage').returns({ tag });

      await dockerService.tagImage(ID, 'fluxregistry:5000/runonflux/flux-volume-tools');

      sinon.assert.calledOnceWithExactly(tag, {
        repo: 'fluxregistry:5000/runonflux/flux-volume-tools',
        tag: 'latest',
        abortSignal: sinon.match.instanceOf(AbortSignal),
      });
    });
  });

  describe('dockerPullStream', () => {
    const modemProto = Object.getPrototypeOf(new Dockerode().modem);
    let clock;
    let pullStub;
    let onFinished;
    let onProgress;

    beforeEach(() => {
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      pullStub = sinon.stub(Dockerode.prototype, 'pull').callsFake((repoTag, opts, cb) => cb(null, 'STREAM'));
      // the stream is driven by hand
      sinon.stub(modemProto, 'followProgress').callsFake((stream, finished, progress) => {
        onFinished = finished;
        onProgress = progress;
      });
      sinon.stub(log, 'info');
    });

    afterEach(() => {
      clock.restore();
      sinon.restore();
    });

    it('fails a pull whose progress stays silent for the stall window, and aborts its transfer', () => {
      const cb = sinon.stub();
      dockerService.dockerPullStream({ repoTag: 'nginx:latest', stallMs: 50 }, null, cb);
      clock.tick(49);
      sinon.assert.notCalled(cb);
      clock.tick(1);

      sinon.assert.calledOnce(cb);
      expect(cb.firstCall.args[0].message).to.include('stalled: no progress for');
      expect(pullStub.firstCall.args[1].abortSignal.aborted, 'the dead transfer is aborted').to.equal(true);
      // the error the abort surfaces afterwards does not answer a second time
      onFinished(new Error('aborted'));
      sinon.assert.calledOnce(cb);
    });

    it('ends a pull when its caller\'s signal aborts, with the signal\'s reason, and aborts its transfer', () => {
      const cb = sinon.stub();
      const controller = new AbortController();
      dockerService.dockerPullStream({ repoTag: 'nginx:latest', stallMs: 50, signal: controller.signal }, null, cb);
      const reason = new Error('stopped for its removal');
      controller.abort(reason);

      sinon.assert.calledOnceWithExactly(cb, reason, undefined);
      expect(pullStub.firstCall.args[1].abortSignal.aborted, 'the transfer is aborted').to.equal(true);
      onFinished(new Error('aborted'));
      sinon.assert.calledOnce(cb);
    });

    it('starts no pull whose caller\'s signal has already aborted', () => {
      const cb = sinon.stub();
      const controller = new AbortController();
      const reason = new Error('stopped for its removal');
      controller.abort(reason);

      dockerService.dockerPullStream({ repoTag: 'nginx:latest', signal: controller.signal }, null, cb);

      sinon.assert.calledOnceWithExactly(cb, reason, undefined);
      sinon.assert.notCalled(pullStub);
    });

    it('lets a pull whose layers keep moving run for as long as it takes', () => {
      const cb = sinon.stub();
      dockerService.dockerPullStream({ repoTag: 'nginx:latest', stallMs: 50 }, null, cb);
      for (let i = 1; i <= 5; i += 1) {
        clock.tick(40);
        onProgress({ status: 'Downloading', id: 'layer1', progressDetail: { current: i * 1024, total: 8192 } });
      }
      clock.tick(40);
      sinon.assert.notCalled(cb);

      onFinished(null, [{ status: 'Downloaded newer image' }]);
      sinon.assert.calledOnceWithExactly(cb, null, [{ status: 'Downloaded newer image' }]);
    });

    it('fails a pull whose layer keeps reporting the same byte count', () => {
      const cb = sinon.stub();
      dockerService.dockerPullStream({ repoTag: 'nginx:latest', stallMs: 50 }, null, cb);
      onProgress({ status: 'Downloading', id: 'layer1', progressDetail: { current: 1048576, total: 8411477 } });
      for (let i = 0; i < 10; i += 1) {
        clock.tick(10);
        onProgress({ status: 'Downloading', id: 'layer1', progressDetail: { current: 1048576, total: 8411477 } });
      }

      sinon.assert.calledOnce(cb);
      expect(cb.firstCall.args[0].message).to.include('stalled: no progress for');
    });

    it('counts a layer moving to its next step as progress', () => {
      const cb = sinon.stub();
      dockerService.dockerPullStream({ repoTag: 'nginx:latest', stallMs: 50 }, null, cb);
      clock.tick(40);
      onProgress({ status: 'Downloading', id: 'layer1', progressDetail: { current: 8192, total: 8192 } });
      clock.tick(40);
      onProgress({ status: 'Download complete', id: 'layer1' });
      clock.tick(40);
      onProgress({ status: 'Extracting', id: 'layer1', progressDetail: { current: 4096, total: 8192 } });
      clock.tick(40);

      sinon.assert.notCalled(cb);
    });

    it('fails the pull with the stream\'s own error', () => {
      const cb = sinon.stub();
      dockerService.dockerPullStream({ repoTag: 'nginx:latest' }, null, cb);

      onFinished(new Error('socket hang up'));

      sinon.assert.calledOnce(cb);
      expect(cb.firstCall.args[0]?.message).to.equal('socket hang up');
    });

    it('fails the pull on an {error} event in a stream that ended cleanly', () => {
      const cb = sinon.stub();
      dockerService.dockerPullStream({ repoTag: 'nginx:latest' }, null, cb);

      onFinished(null, [{ status: 'Downloading', id: 'layer1' }, { errorDetail: { message: 'unexpected EOF' }, error: 'unexpected EOF' }]);

      sinon.assert.calledOnce(cb);
      expect(cb.firstCall.args[0]?.message).to.equal('unexpected EOF');
    });
  });

  describe('getFluxDockerNetworkSubnets', () => {
    afterEach(() => sinon.restore());

    it('skips a network without an address range instead of throwing', async () => {
      sinon.stub(Dockerode.prototype, 'listNetworks').resolves([
        { Name: 'fluxDockerNetwork_a', IPAM: { Config: [{ Subnet: '172.23.1.0/24' }] } },
        { Name: 'fluxDockerNetwork_b', IPAM: { Config: [] } },
        { Name: 'fluxDockerNetwork_c', IPAM: null },
        { Name: 'fluxDockerNetwork_d' },
      ]);
      expect(await dockerService.getFluxDockerNetworkSubnets()).to.deep.equal(['172.23.1.0/24']);
    });
  });

  // A request docker never answers ends at its deadline, so the operation holding
  // the app fails and releases it.
  describe('docker requests carry their deadline', () => {
    const PROBE = config.fluxapps.dockerProbeTimeoutMs;
    const REQUEST = config.fluxapps.dockerRequestTimeoutMs;
    const SLACK = config.fluxapps.dockerStopSlackMs;
    const realSocketPath = modem.socketPath;
    let server;
    let socketPath;
    let onArrival;
    let arrived;
    let connections;
    let deadlines;

    // A daemon that takes every request and never answers one. docker-modem
    // resolves its socket path once and keeps it, so the path is set with the
    // cache cleared, and cleared again on the way out.
    before(async () => {
      socketPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'silent-docker-')), 'docker.sock');
      server = net.createServer((socket) => {
        connections.push(socket);
        socket.once('data', (data) => onArrival(data.toString().split('\r\n')[0]));
      });
      await new Promise((resolve) => { server.listen(socketPath, resolve); });
      modem.socketPath = socketPath;
      modem.socketPathCache = undefined;
    });

    after(async () => {
      modem.socketPath = realSocketPath;
      modem.socketPathCache = undefined;
      await new Promise((resolve) => { server.close(resolve); });
      fs.rmSync(path.dirname(socketPath), { recursive: true, force: true });
    });

    beforeEach(() => {
      connections = [];
      arrived = new Promise((resolve) => { onArrival = resolve; });
      deadlines = [];
      sinon.stub(AbortSignal, 'timeout').callsFake((ms) => {
        const controller = new AbortController();
        deadlines.push({ ms, controller });
        return controller.signal;
      });
    });

    afterEach(() => {
      sinon.restore();
      connections.forEach((socket) => socket.destroy());
    });

    // Waits for the request to reach the daemon, ends its deadline, and reports
    // how the call settled, or that it is still waiting.
    async function expireAndSettle(call) {
      const outcome = call.then(() => 'answered', (error) => error);
      const requestLine = await arrived;
      deadlines.forEach(({ controller }) => controller.abort());
      let timer;
      const waited = new Promise((resolve) => { timer = setTimeout(resolve, 1000, 'still waiting'); });
      const settled = await Promise.race([outcome, waited]);
      clearTimeout(timer);
      return { requestLine, settled, ms: deadlines.at(-1)?.ms };
    }

    it('ends a container listing at the read deadline', async () => {
      const { requestLine, settled, ms } = await expireAndSettle(dockerService.dockerListContainers(true));

      expect(requestLine).to.match(/^GET \/containers\/json/);
      expect(settled).to.be.an('error');
      expect(ms).to.equal(PROBE);
    });

    it('ends a stop at its own SIGKILL wait plus slack', async () => {
      stubContainerListing();
      sinon.stub(Dockerode.Container.prototype, 'inspect').resolves({ State: { Running: true } });

      const { requestLine, settled, ms } = await expireAndSettle(dockerService.appDockerStop('website', 120));

      expect(requestLine).to.match(/^POST \/containers\/.+\/stop\?t=120 /);
      expect(settled).to.be.an('error');
      expect(ms).to.equal(120000 + SLACK);
    });

    it('ends a stop that names no wait at docker\'s own ten seconds plus slack', async () => {
      stubContainerListing();
      sinon.stub(Dockerode.Container.prototype, 'inspect').resolves({ State: { Running: true } });

      const { settled, ms } = await expireAndSettle(dockerService.appDockerStop('website'));

      expect(settled).to.be.an('error');
      expect(ms).to.equal(10000 + SLACK);
    });

    it('ends a force removal at the request deadline', async () => {
      stubContainerListing();

      const { requestLine, settled, ms } = await expireAndSettle(dockerService.appDockerForceRemove('website'));

      expect(requestLine).to.match(/^DELETE \/containers\//);
      expect(settled).to.be.an('error');
      expect(ms).to.equal(REQUEST);
    });

    it('ends a container create at the request deadline', async () => {
      const { requestLine, settled, ms } = await expireAndSettle(dockerService.createContainer({ Image: 'org/web:1' }));

      expect(requestLine).to.match(/^POST \/containers\/create/);
      expect(settled).to.be.an('error');
      expect(ms).to.equal(REQUEST);
    });

    // dockerode's Network#inspect and Image#inspect do not pass a signal on.
    it('ends a network inspect at the read deadline', async () => {
      const { requestLine, settled, ms } = await expireAndSettle(dockerService.dockerNetworkInspect(dockerService.dockerGetNetwork('fluxDockerNetwork_appx')));

      expect(requestLine).to.match(/^GET \/networks\/fluxDockerNetwork_appx/);
      expect(settled).to.be.an('error');
      expect(ms).to.equal(PROBE);
    });

    it('ends an image inspect at the read deadline', async () => {
      const { requestLine, settled, ms } = await expireAndSettle(dockerService.imageExists('org/web:1'));

      expect(requestLine).to.match(/^GET \/images\/org\/web:1\/json/);
      expect(settled).to.be.an('error');
      expect(ms).to.equal(PROBE);
    });

    it('ends an image inspect with its manifests at the read deadline', async () => {
      stubContainerListing();
      sinon.stub(Dockerode.Container.prototype, 'inspect').resolves({ Image: 'sha256:running' });

      const { requestLine, settled, ms } = await expireAndSettle(dockerService.containerImageMatch('website', 'org/web:1'));

      expect(requestLine).to.match(/^GET \/images\/org\/web:1\/json\?manifests=true /);
      expect(settled).to.be.an('error');
      expect(ms).to.equal(PROBE);
    });

    it('gives a restart a stop at docker\'s own wait and a start', async () => {
      stubContainerListing();
      sinon.stub(Dockerode.Container.prototype, 'inspect').resolves({ State: { Running: true }, Mounts: [] });

      const { requestLine, settled, ms } = await expireAndSettle(dockerService.appDockerRestart('website'));

      expect(requestLine).to.match(/^POST \/containers\/.+\/restart/);
      expect(settled).to.be.an('error');
      expect(ms).to.equal(10000 + SLACK + REQUEST);
    });

    it('leaves a sized listing and a sized inspect unbounded: they walk the disks', async () => {
      const list = sinon.stub(Dockerode.prototype, 'listContainers').resolves([websiteContainer]);
      const inspect = sinon.stub(Dockerode.Container.prototype, 'inspect').resolves(inspectResponse);

      await dockerService.dockerListContainers(true, undefined, true);
      await dockerService.dockerContainerInspect('website', { size: true });

      expect(list.firstCall.args[0].abortSignal).to.equal(undefined);
      expect(inspect.firstCall.args[0]).to.deep.equal({ size: true });
    });
  });
});
