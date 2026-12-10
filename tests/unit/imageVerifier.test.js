const net = require('net');
const axios = require('axios');
const { expect } = require('chai');
const sinon = require('sinon');

const crypto = require('node:crypto');
const registryResponses = require('./data/registryResponses');

// A config blob as a registry serves it: bytes, named by their digest.
const configBlob = (body) => {
  const bytes = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return { bytes, digest: `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}` };
};
const withConfig = (manifest, blob) => ({ ...manifest, config: { ...manifest.config, digest: blob.digest } });
const amd64Config = configBlob(registryResponses.imageConfigAmd64);
// A manifest as a registry serves it for a tag: bytes.
const manifestBytes = (manifest) => Buffer.from(JSON.stringify(manifest));

// stub out axiosGet, axiosInstance
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');

const { ImageVerifier } = require('../../ZelBack/src/services/utils/imageVerifier');
const { GuardedHttpAgent, GuardedHttpsAgent } = require('../../ZelBack/src/services/utils/urlSecurity');

describe('imageVerifier tests', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('parse repoTag tests', () => {
    it('should parse complex repository correctly', async () => {
      const repotag = 'example.repository.com:50000/complex/namespace/split/image:latest';

      const verifier = new ImageVerifier(repotag);

      expect(verifier.provider).to.eql('example.repository.com:50000');
      expect(verifier.namespace).to.eql('complex/namespace');
      expect(verifier.repository).to.eql('split/image');
      expect(verifier.tag).to.eql('latest');
    });

    ['example.repository.com:1/a/b:1', 'example.repository.com:65535/a/b:1', 'localhost:5000/a/b:1'].forEach((repotag) => {
      it(`should accept a registry port in 1-65535 (${repotag})`, () => {
        const verifier = new ImageVerifier(repotag);

        expect(verifier.parseError).to.equal(false);
      });
    });

    [['example.repository.com:0/a/b:1', '0'], ['example.repository.com:65536/a/b:1', '65536'],
      ['ghcr.io:99999/a/b:1', '99999'], ['localhost:0/a/b:1', '0']].forEach(([repotag, port]) => {
      it(`should reject a registry port outside 1-65535 as a parse error (${repotag})`, () => {
        const verifier = new ImageVerifier(repotag);

        expect(verifier.parseError).to.equal(true);
        expect(verifier.errorDetail).to.equal(`Image tag: ${repotag} has registry port ${port}, which is not in 1-65535`);
      });
    });

    it('should parse basic repository correctly', async () => {
      const repotag = 'runonflux/website:latest';

      const verifier = new ImageVerifier(repotag);

      expect(verifier.provider).to.eql('registry-1.docker.io');
      expect(verifier.namespace).to.eql('runonflux');
      expect(verifier.repository).to.eql('website');
      expect(verifier.tag).to.eql('latest');
    });

    it('should parse basic repository correctly B', async () => {
      const repotag = 'runonflux/web_site:latest';

      const verifier = new ImageVerifier(repotag);

      expect(verifier.provider).to.eql('registry-1.docker.io');
      expect(verifier.namespace).to.eql('runonflux');
      expect(verifier.repository).to.eql('web_site');
      expect(verifier.tag).to.eql('latest');
    });

    it('should parse dockerhub library images correctly', async () => {
      const repotag = 'mysql:latest';

      const verifier = new ImageVerifier(repotag);

      expect(verifier.provider).to.eql('registry-1.docker.io');
      expect(verifier.namespace).to.eql('library');
      expect(verifier.repository).to.eql('mysql');
      expect(verifier.tag).to.eql('latest');
    });

    it('should parse basic registry api correctly', async () => {
      const repotag = 'ghcr.io/iron-fish/ironfish:mytag';

      const verifier = new ImageVerifier(repotag);

      expect(verifier.provider).to.eql('ghcr.io');
      expect(verifier.namespace).to.eql('iron-fish');
      expect(verifier.repository).to.eql('ironfish');
      expect(verifier.tag).to.eql('mytag');
    });

    it('should parse namespace of registry api correctly', async () => {
      const repotag = 'public.ecr.aws/docker/library/mongo:latest';

      const verifier = new ImageVerifier(repotag);

      expect(verifier.provider).to.eql('public.ecr.aws');
      expect(verifier.namespace).to.eql('docker/library');
      expect(verifier.repository).to.eql('mongo');
      expect(verifier.tag).to.eql('latest');
    });

    it('should handle leading backslahes correctly', async () => {
      const repotag = '/nginx:latest';

      const verifier = new ImageVerifier(repotag);
      console.log(verifier);

      expect(
        () => verifier.throwIfError(),
      ).to.throw('Image tag: "/nginx:latest" cannot start or end with a backslash.');

      expect(verifier.provider).to.eql(null);
      expect(verifier.namespace).to.eql(null);
      expect(verifier.repository).to.eql(null);
      expect(verifier.tag).to.eql(null);
    });

    it('should handle trailing backslahes correctly', async () => {
      const repotag = 'nginx:latest/';

      const verifier = new ImageVerifier(repotag);
      console.log(verifier);

      expect(
        () => verifier.throwIfError(),
      ).to.throw('Image tag: "nginx:latest/" cannot start or end with a backslash.');

      expect(verifier.provider).to.eql(null);
      expect(verifier.namespace).to.eql(null);
      expect(verifier.repository).to.eql(null);
      expect(verifier.tag).to.eql(null);
    });

    it('should handle unparseable repotags correctly', async () => {
      const repotags = ['@nginx:latest'];

      repotags.forEach((tag) => {
        const verifier = new ImageVerifier(tag);
        expect(
          () => verifier.throwIfError(),
        ).to.throw(`Image tag: ${tag} is not in valid format [HOST[:PORT_NUMBER]/][NAMESPACE/]REPOSITORY[:TAG]`);

        expect(verifier.provider).to.eql(null);
        expect(verifier.namespace).to.eql(null);
        expect(verifier.repository).to.eql(null);
        expect(verifier.tag).to.eql(null);
      });
    });

    // The cost of a parse must not grow with the length of the name.
    //
    // The namespace separator used to accept an EMPTY run of hyphens, which made
    // "letters and digits separated by nothing" a legal reading - so every way of
    // cutting a plain word apart became a distinct reading to try, 2^(n-1) of them
    // for an n-character name, and all of them are explored before a non-match can
    // be reported. Measured on the pattern as it was: 0.7ms at 16 characters,
    // 148.9ms at 24, 2455.5ms at 28, 9804.3ms at 30. The same 30-character name
    // now parses in under 2ms.
    //
    // 250ms: thirty-nine times below the 9804ms the old pattern spent on this exact
    // input and a hundred times above what it costs now, so it cannot fail on a
    // slow box and cannot pass if the empty alternative comes back. Kept to 30
    // characters deliberately - the growth is exponential, so each further
    // character doubles what a reintroduction costs this suite before it fails,
    // and a synchronous regex ignores mocha's timeout so it would hang rather
    // than stop.
    it('parses a long image name in time that does not grow with its length', () => {
      const name = 'a'.repeat(30);
      const repotag = `registry.example.com:5000/${name}:v1`;

      const startedAt = process.hrtime.bigint();
      const verifier = new ImageVerifier(repotag);
      const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;

      expect(verifier.provider).to.eql('registry.example.com:5000');
      expect(verifier.repository).to.eql(name);
      expect(verifier.tag).to.eql('v1');
      expect(
        elapsedMs,
        `parsing a ${name.length}-character image name took ${elapsedMs.toFixed(1)}ms`,
      ).to.be.below(250);
    });
  });

  describe('parseAuthHeader tests', () => {
    it('should parse auth header correctly', async () => {
      const authHeader = 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:runonflux/secretwebsite:pull"';

      const result = ImageVerifier.parseAuthHeader(authHeader);

      expect(result.realm).to.eql('https://auth.docker.io/token');
      expect(result.service).to.eql('registry.docker.io');
      expect(result.scope).to.eql('repository:runonflux/secretwebsite:pull');
    });
    it('should parse auth header with underscores correctly', async () => {
      const authHeader = 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:jeffvaderflux/helloworld_params:pull"';

      const result = ImageVerifier.parseAuthHeader(authHeader);

      expect(result.realm).to.eql('https://auth.docker.io/token');
      expect(result.service).to.eql('registry.docker.io');
      expect(result.scope).to.eql('repository:jeffvaderflux/helloworld_params:pull');
    });
  });

  describe('verifyImage tests', async () => {
    let axiosGetStub;
    let axiosInterceptorsUse;

    const unauthorizedError = (auth) => {
      const error = new Error('AxiosError: Request failed with status code 401');
      error.code = 'ERR_BAD_REQUEST';
      error.response = {
        status: 401,
        statusText: 'Unauthorized',
        headers: {
          'www-authenticate': auth,
        },
      };
      return error;
    };

    beforeEach(() => {
      axiosInterceptorsUse = sinon.stub().returns();
      axiosGetStub = sinon.stub(serviceHelper, 'axiosGet');
      sinon.stub(serviceHelper, 'axiosInstance').returns({ get: axiosGetStub, interceptors: { request: { use: axiosInterceptorsUse } } });
    });

    it('should throw if connection error', async () => {
      const repotag = 'megachips/ipshow:web';

      axiosGetStub.callsFake(async (url) => {
        if (url === 'megachips/ipshow/manifests/web') {
          const error = new Error('Test Error');
          error.code = 'ENETUNREACH';
          throw error;
        }

        return { data: null };
      });

      const verifier = new ImageVerifier(repotag);

      await verifier.verifyImage();

      expect(() => verifier.throwIfError()).to.throw(`Connection Error ENETUNREACH: ${repotag} not available`);
    });

    // A registry that answers 200 with no manifest says nothing about the image: the
    // verifier has nothing to evaluate and no error to report, and its caller tells
    // this from an image with no build for the node's architecture.
    it('evaluates nothing and reports no error when the registry answers with no manifest', async () => {
      axiosGetStub.callsFake(async () => ({ data: '' }));

      const verifier = new ImageVerifier('megachips/ipshow:web', { architecture: 'amd64', architectureSet: ['amd64', 'arm64'] });

      expect(await verifier.verifyImage()).to.equal(false);
      expect(verifier.evaluated).to.equal(false);
      expect(verifier.error).to.equal(false);
      expect(verifier.supported).to.equal(false);
    });

    it('should throw if HTTP error other than 401', async () => {
      const repotag = 'megachips/ipshow:web';

      axiosGetStub.callsFake(async (url) => {
        if (url === 'megachips/ipshow/manifests/web') {
          const error = new Error('Test Error');
          error.code = 'ERR_BAD_REQUEST';
          error.response = {
            status: 500,
            statusText: 'It is busted',
          };
          throw error;
        }

        return { data: null };
      });

      const verifier = new ImageVerifier(repotag);

      await verifier.verifyImage();

      expect(() => verifier.throwIfError()).to.throw(`Bad HTTP Status 500: ${repotag} not available`);
    });

    it('should throw if www-authenticate header is malformed', async () => {
      const repotag = 'megachips/ipshow:web';

      axiosGetStub.callsFake(async (url) => {
        const authHeader = 'Bearer MalformedHeader';

        if (url === 'megachips/ipshow/manifests/web') {
          throw unauthorizedError(authHeader);
        }

        return { data: null };
      });

      const verifier = new ImageVerifier(repotag);

      await verifier.verifyImage();

      expect(() => verifier.throwIfError()).to.throw(`Malformed Auth Header: ${repotag} not available`);
    });

    it('should call auth endpoint with correct url params, and set auth details if authed', async () => {
      const repotag = 'megachips/ipshow:web';
      const authHeader = 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:megachips/ipshow:pull"';
      const expected = 'https://auth.docker.io/token?service=registry.docker.io&scope=repository:megachips/ipshow:pull';

      axiosGetStub.callsFake(async (url) => {
        if (url.match('https://auth.docker.io')) {
          return { data: { token: 'myToken' } };
        }

        if (url === 'megachips/ipshow/manifests/web') {
          throw unauthorizedError(authHeader);
        }

        return { data: null };
      });

      const verifier = new ImageVerifier(repotag);

      await verifier.verifyImage();

      sinon.assert.calledWith(axiosGetStub, expected);
      expect(verifier.authConfigured).to.equal(true);
      expect(verifier.authVerified).to.equal(true);
    });

    it('should call auth endpoint with correct url params, and not set auth details if not authed', async () => {
      const repotag = 'megachips/ipshow:web';
      const authHeader = 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:megachips/ipshow:pull"';
      const expected = 'https://auth.docker.io/token?service=registry.docker.io&scope=repository:megachips/ipshow:pull';

      axiosGetStub.callsFake(async (url) => {
        if (url.match('https://auth.docker.io')) {
          const error = new Error('Test auauthorized');
          error.response = { status: 401 };
          throw error;
        }

        if (url === 'megachips/ipshow/manifests/web') {
          throw unauthorizedError(authHeader);
        }

        return { data: null };
      });

      const verifier = new ImageVerifier(repotag);

      await verifier.verifyImage();

      sinon.assert.calledWith(axiosGetStub, expected);
      expect(verifier.authConfigured).to.equal(false);
      expect(verifier.authVerified).to.equal(false);
      expect(() => verifier.throwIfError()).to.throw(`Authentication rejected for: ${repotag}`);
    });

    it('should throw if unknown image tag', async () => {
      const repotag = 'unknown/image:tag';

      // the way this works with the registry (docker at least) is that it will deny
      // any request first off, even to non existent. It will then let you auth to a non existent
      // repository, and tell you that you're non authorized again.

      axiosGetStub.callsFake(async (url) => {
        const authHeader = 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:unknown/image:pull"';

        if (url.match('https://auth.docker.io')) {
          return { data: { token: 'mytoken' } };
        }

        if (url === 'unknown/image/manifests/tag') {
          throw unauthorizedError(authHeader);
        }

        return { data: null };
      });

      const verifier = new ImageVerifier(repotag);
      await verifier.verifyImage();

      expect(() => verifier.throwIfError()).to.throw(`Authentication failed: ${repotag} not available or doesn't exist`);
    });

    it('should not throw if a docker manifest arch matches the Flux network arches and under max size', async () => {
      const repotag = 'megachips/ipshow:web';

      axiosGetStub.callsFake(async (url) => {
        if (url === 'megachips/ipshow/manifests/web') {
          return { data: manifestBytes(withConfig(registryResponses.distributionManifestAmd64, amd64Config)) };
        }
        if (url === `megachips/ipshow/blobs/${amd64Config.digest}`) {
          return { data: amd64Config.bytes };
        }

        return { data: null };
      });

      const verifier = new ImageVerifier(repotag);
      const result = await verifier.verifyImage();

      expect(result).to.equal(true);
      expect(() => verifier.throwIfError()).to.not.throw();
    });

    // A blob is named by its digest: an answer that does not hash to it is the
    // registry failing, and says nothing about the image's architecture.
    ['{}', '', '<html><body>502 Bad Gateway</body></html>'].forEach((reply) => {
      it(`reads a config answered with ${JSON.stringify(reply)} as an invalid reply, not as an architecture`, async () => {
        const repotag = 'megachips/ipshow:web';
        axiosGetStub.callsFake(async (url) => {
          if (url === 'megachips/ipshow/manifests/web') {
            return { data: manifestBytes(withConfig(registryResponses.distributionManifestAmd64, amd64Config)) };
          }
          if (url === `megachips/ipshow/blobs/${amd64Config.digest}`) {
            return { data: Buffer.from(reply) };
          }
          return { data: null };
        });

        const verifier = new ImageVerifier(repotag);
        const result = await verifier.verifyImage();

        expect(result).to.equal(false);
        expect(verifier.errorMeta?.errorType).to.equal('invalid_reply');
        expect(verifier.supportedArchitectures).to.deep.equal([]);
        expect(() => verifier.throwIfError()).to.throw(`Docker image: ${repotag} config does not match its digest`);
      });
    });

    it('reads a config that matches its digest and is not JSON as an invalid reply', async () => {
      const repotag = 'megachips/ipshow:web';
      const notJson = configBlob('not json');
      axiosGetStub.callsFake(async (url) => {
        if (url === 'megachips/ipshow/manifests/web') {
          return { data: manifestBytes(withConfig(registryResponses.distributionManifestAmd64, notJson)) };
        }
        if (url === `megachips/ipshow/blobs/${notJson.digest}`) {
          return { data: notJson.bytes };
        }
        return { data: null };
      });

      const verifier = new ImageVerifier(repotag);
      await verifier.verifyImage();

      expect(verifier.errorMeta?.errorType).to.equal('invalid_reply');
    });

    it('reads the architecture of a config that matches its digest', async () => {
      const repotag = 'megachips/ipshow:web';
      const arm64Config = configBlob({ ...registryResponses.imageConfigAmd64, architecture: 'arm64' });
      axiosGetStub.callsFake(async (url) => {
        if (url === 'megachips/ipshow/manifests/web') {
          return { data: manifestBytes(withConfig(registryResponses.distributionManifestAmd64, arm64Config)) };
        }
        if (url === `megachips/ipshow/blobs/${arm64Config.digest}`) {
          return { data: arm64Config.bytes };
        }
        return { data: null };
      });

      const verifier = new ImageVerifier(repotag, { architecture: 'amd64' });
      await verifier.verifyImage();

      expect(verifier.error).to.equal(false);
      expect(verifier.supportedArchitectures).to.deep.equal(['arm64']);
      expect(verifier.supported).to.equal(false);
    });

    it('should throw if a docker manifest arch does not match the Flux network', async () => {
      const repotag = 'megachips/ipshow:web';

      axiosGetStub.callsFake(async (url) => {
        if (url === 'megachips/ipshow/manifests/web') {
          return { data: manifestBytes(registryResponses.distributionManifestListUnsupported) };
        }

        return { data: null };
      });

      const verifier = new ImageVerifier(repotag);
      const result = await verifier.verifyImage();

      expect(result).to.equal(false);
      expect(() => verifier.throwIfError()).to.throw(`Docker image: ${repotag} does not have a valid architecture`);
    });

    it('should throw if a docker manifest arch is over max size', async () => {
      const repotag = 'megachips/ipshow:web';

      axiosGetStub.callsFake(async (url) => {
        if (url === 'megachips/ipshow/manifests/web') {
          return { data: manifestBytes(withConfig(registryResponses.oversizeDistributionManifestAmd64, amd64Config)) };
        }
        if (url === `megachips/ipshow/blobs/${amd64Config.digest}`) {
          return { data: amd64Config.bytes };
        }

        return { data: null };
      });

      const verifier = new ImageVerifier(repotag);
      const result = await verifier.verifyImage();

      expect(result).to.equal(false);
      expect(() => verifier.throwIfError()).to.throw(`Docker image: ${repotag} size is over Flux limit`);
    });

    it('should not throw if an oci manifest arch matches the Flux network and under max size', async () => {
      const repotag = 'megachips/ipshow:web';

      axiosGetStub.callsFake(async (url) => {
        if (url === 'megachips/ipshow/manifests/web') {
          return { data: manifestBytes(withConfig(registryResponses.ociManifestAmd64, amd64Config)) };
        }
        if (url === `megachips/ipshow/blobs/${amd64Config.digest}`) {
          return { data: amd64Config.bytes };
        }

        return { data: null };
      });

      const verifier = new ImageVerifier(repotag);
      const result = await verifier.verifyImage();

      expect(result).to.equal(true);
      expect(() => verifier.throwIfError()).to.not.throw();
    });

    it('should throw if an oci manifest arch does not match the Flux network', async () => {
      const repotag = 'megachips/ipshow:web';

      axiosGetStub.callsFake(async (url) => {
        if (url === 'megachips/ipshow/manifests/web') {
          return { data: manifestBytes(registryResponses.ociIndexUnsupported) };
        }

        return { data: null };
      });

      const verifier = new ImageVerifier(repotag);
      const result = await verifier.verifyImage();

      expect(result).to.equal(false);
      expect(() => verifier.throwIfError()).to.throw(`Docker image: ${repotag} does not have a valid architecture`);
    });

    it('should throw if an oci manifest arch is not under max size', async () => {
      const repotag = 'megachips/ipshow:web';

      axiosGetStub.callsFake(async (url) => {
        if (url === 'megachips/ipshow/manifests/web') {
          return { data: manifestBytes(withConfig(registryResponses.oversizeOciManifestAmd64, amd64Config)) };
        }
        if (url === `megachips/ipshow/blobs/${amd64Config.digest}`) {
          return { data: amd64Config.bytes };
        }

        return { data: null };
      });

      const verifier = new ImageVerifier(repotag);
      const result = await verifier.verifyImage();

      expect(result).to.equal(false);
      expect(() => verifier.throwIfError()).to.throw(`Docker image: ${repotag} size is over Flux limit`);
    });

    it('should not throw if valid distribution list and manifests received', async () => {
      const clock = sinon.useFakeTimers();

      const repotag = 'megachips/ipshow:web';

      const amd64Sha = 'sha256:2c62993fdc4eef2077030894893391a8d1b4b785106f25495af734e474c7c019';
      const arm64Sha = 'sha256:fe983a72f65856381bbf5376f5bd1f3a6961ee83bfd7f0d35e087ac655b3688a';

      axiosGetStub.callsFake(async (url) => {
        if (url === 'megachips/ipshow/manifests/web') {
          return { data: manifestBytes(registryResponses.distributionManifestList) };
        }

        if (url === `megachips/ipshow/manifests/${amd64Sha}`) {
          return { data: registryResponses.distributionManifestAmd64 };
        }

        if (url === `megachips/ipshow/manifests/${arm64Sha}`) {
          return { data: registryResponses.distributionManifestArm64 };
        }

        return { data: null };
      });

      const verifier = new ImageVerifier(repotag);
      const promise = verifier.verifyImage();

      // because of aws ratelimiting, we send one per second
      await clock.tickAsync(1000);
      sinon.assert.calledTwice(axiosGetStub);
      await clock.tickAsync(1000);

      const result = await promise;

      expect(result).to.equal(true);
      sinon.assert.calledThrice(axiosGetStub);
      expect(() => verifier.throwIfError()).to.not.throw();
    });

    it('should not throw if valid oci index and manifests received', async () => {
      const clock = sinon.useFakeTimers();

      const repotag = 'megachips/ipshow:web';

      const amd64Sha = 'sha256:d4990507327f4d08aaf57d9c7e2e0250260e9f6ef7fa0e0bfe822c37ad2e1b2f';
      const arm64Sha = 'sha256:dcc6b4356cc567e868a96085402ecc10555a3d2a5b4a7d5e86172b21fe2a7890';

      axiosGetStub.callsFake(async (url) => {
        if (url === 'megachips/ipshow/manifests/web') {
          return { data: manifestBytes(registryResponses.ociIndex) };
        }

        if (url === `megachips/ipshow/manifests/${amd64Sha}`) {
          return { data: registryResponses.ociManifestAmd64 };
        }

        if (url === `megachips/ipshow/manifests/${arm64Sha}`) {
          return { data: registryResponses.ociManifestArm64 };
        }

        return { data: null };
      });

      const verifier = new ImageVerifier(repotag);
      const promise = verifier.verifyImage();

      // because of aws ratelimiting, we send one per second
      await clock.tickAsync(1000);
      sinon.assert.calledTwice(axiosGetStub);
      await clock.tickAsync(1000);

      const result = await promise;

      expect(result).to.equal(true);
      sinon.assert.calledThrice(axiosGetStub);
      expect(() => verifier.throwIfError()).to.not.throw();
    });

    it('should mark image as useable if image validates and an arch matches local system', async () => {
      const clock = sinon.useFakeTimers();

      const repotag = 'megachips/ipshow:web';

      const amd64Sha = 'sha256:d4990507327f4d08aaf57d9c7e2e0250260e9f6ef7fa0e0bfe822c37ad2e1b2f';
      const arm64Sha = 'sha256:dcc6b4356cc567e868a96085402ecc10555a3d2a5b4a7d5e86172b21fe2a7890';

      axiosGetStub.callsFake(async (url) => {
        if (url === 'megachips/ipshow/manifests/web') {
          return { data: manifestBytes(registryResponses.ociIndex) };
        }

        if (url === `megachips/ipshow/manifests/${amd64Sha}`) {
          return { data: registryResponses.ociManifestAmd64 };
        }

        if (url === `megachips/ipshow/manifests/${arm64Sha}`) {
          return { data: registryResponses.ociManifestArm64 };
        }

        return { data: null };
      });

      const verifier = new ImageVerifier(repotag, { architecture: 'arm64' });
      const promise = verifier.verifyImage();

      // because of aws ratelimiting, we send one per second
      await clock.tickAsync(2000);

      const result = await promise;

      expect(result).to.equal(true);
      expect(() => verifier.throwIfError()).to.not.throw();
      expect(verifier.supported).to.equal(true);
    });

    it('should mark image as not useable if image validates and an arch does not match local system', async () => {
      const clock = sinon.useFakeTimers();

      const repotag = 'megachips/ipshow:web';

      const amd64Sha = 'sha256:d4990507327f4d08aaf57d9c7e2e0250260e9f6ef7fa0e0bfe822c37ad2e1b2f';
      const arm64Sha = 'sha256:dcc6b4356cc567e868a96085402ecc10555a3d2a5b4a7d5e86172b21fe2a7890';

      axiosGetStub.callsFake(async (url) => {
        if (url === 'megachips/ipshow/manifests/web') {
          return { data: manifestBytes(registryResponses.ociIndex) };
        }

        if (url === `megachips/ipshow/manifests/${amd64Sha}`) {
          return { data: registryResponses.ociManifestAmd64 };
        }

        if (url === `megachips/ipshow/manifests/${arm64Sha}`) {
          return { data: registryResponses.ociManifestArm64 };
        }

        return { data: null };
      });

      const verifier = new ImageVerifier(repotag, { architecture: 'mips64' });
      const promise = verifier.verifyImage();

      // because of aws ratelimiting, we send one per second
      await clock.tickAsync(2000);

      const result = await promise;

      expect(result).to.equal(true);
      expect(() => verifier.throwIfError()).to.not.throw();
      expect(verifier.supported).to.equal(false);
    });

    it('keeps the digest the registry gave for the tag, not for the manifests it names', async () => {
      const clock = sinon.useFakeTimers();
      const amd64Sha = 'sha256:d4990507327f4d08aaf57d9c7e2e0250260e9f6ef7fa0e0bfe822c37ad2e1b2f';
      const arm64Sha = 'sha256:dcc6b4356cc567e868a96085402ecc10555a3d2a5b4a7d5e86172b21fe2a7890';
      axiosGetStub.callsFake(async (url) => {
        if (url === 'megachips/ipshow/manifests/web') {
          return { data: manifestBytes(registryResponses.ociIndex), headers: { 'docker-content-digest': 'sha256:tagdigest' } };
        }
        if (url === `megachips/ipshow/manifests/${amd64Sha}`) {
          return { data: registryResponses.ociManifestAmd64, headers: { 'docker-content-digest': amd64Sha } };
        }
        if (url === `megachips/ipshow/manifests/${arm64Sha}`) {
          return { data: registryResponses.ociManifestArm64, headers: { 'docker-content-digest': arm64Sha } };
        }
        return { data: null };
      });

      const verifier = new ImageVerifier('megachips/ipshow:web', { architecture: 'mips64' });
      const promise = verifier.verifyImage();
      await clock.tickAsync(2000);
      await promise;

      expect(verifier.tagDigest).to.equal('sha256:tagdigest');
    });

    it('takes the tag\'s digest from the manifest\'s bytes when the registry sends none with it', async () => {
      const clock = sinon.useFakeTimers();
      const amd64Sha = 'sha256:d4990507327f4d08aaf57d9c7e2e0250260e9f6ef7fa0e0bfe822c37ad2e1b2f';
      const arm64Sha = 'sha256:dcc6b4356cc567e868a96085402ecc10555a3d2a5b4a7d5e86172b21fe2a7890';
      const served = manifestBytes(registryResponses.ociIndex);
      axiosGetStub.callsFake(async (url) => {
        if (url === 'megachips/ipshow/manifests/web') return { data: served, headers: {} };
        if (url === `megachips/ipshow/manifests/${amd64Sha}`) return { data: registryResponses.ociManifestAmd64 };
        if (url === `megachips/ipshow/manifests/${arm64Sha}`) return { data: registryResponses.ociManifestArm64 };
        return { data: null };
      });

      const verifier = new ImageVerifier('megachips/ipshow:web', { architecture: 'mips64' });
      const promise = verifier.verifyImage();
      await clock.tickAsync(2000);
      await promise;

      expect(verifier.tagDigest).to.equal(`sha256:${crypto.createHash('sha256').update(served).digest('hex')}`);
    });

    it('has no digest for the tag when the registry gives no manifest', async () => {
      axiosGetStub.callsFake(async () => ({ data: '' }));

      const verifier = new ImageVerifier('megachips/ipshow:web', { architecture: 'amd64', architectureSet: ['amd64', 'arm64'] });
      await verifier.verifyImage();

      expect(verifier.tagDigest).to.equal(null);
    });
  });

  describe('errorMeta tests', () => {
    let axiosInstanceStub;
    // eslint-disable-next-line no-unused-vars
    let axiosGetStub;

    beforeEach(() => {
      axiosGetStub = sinon.stub(serviceHelper, 'axiosGet').resolves({ data: [] });
      axiosInstanceStub = sinon.stub(serviceHelper, 'axiosInstance');
    });

    it('should return null errorMeta when no error occurs', async () => {
      const repotag = 'megachips/ipshow:web';

      axiosInstanceStub.returns({
        get: sinon.stub().resolves({ data: registryResponses.dockerManifestV2 }),
        interceptors: { request: { use: sinon.stub() } },
      });

      const verifier = new ImageVerifier(repotag);
      await verifier.verifyImage();

      expect(verifier.errorMeta).to.be.null;
    });

    it('should populate errorMeta with network error type', async () => {
      const repotag = 'megachips/ipshow:web';

      const networkError = new Error('Connection Error ECONNREFUSED: image not available');
      networkError.code = 'ECONNREFUSED';

      axiosInstanceStub.returns({
        get: sinon.stub().rejects(networkError),
        interceptors: { request: { use: sinon.stub() } },
      });

      const verifier = new ImageVerifier(repotag);
      await verifier.verifyImage();

      expect(verifier.errorMeta).to.not.be.null;
      expect(verifier.errorMeta.errorType).to.equal('network');
      expect(verifier.errorMeta.errorCode).to.equal('ECONNREFUSED');
      expect(verifier.errorMeta.httpStatus).to.be.null;
    });

    it('should populate errorMeta with network error type for a connect timeout on every address', async () => {
      const repotag = 'indifferentbroccoli/runescape-dragonwilds-server-docker:latest';

      // What axios throws when no address completes its TCP handshake in time: an
      // AggregateError with code ETIMEDOUT, and no response at all.
      const timeoutError = new Error('');
      timeoutError.name = 'AggregateError';
      timeoutError.code = 'ETIMEDOUT';
      timeoutError.errors = [new Error('connect ETIMEDOUT 54.83.85.171:443')];

      axiosInstanceStub.returns({
        get: sinon.stub().rejects(timeoutError),
        interceptors: { request: { use: sinon.stub() } },
      });

      const verifier = new ImageVerifier(repotag);
      await verifier.verifyImage();

      expect(verifier.errorMeta.errorType).to.equal('network');
      expect(verifier.errorMeta.errorCode).to.equal('ETIMEDOUT');
      expect(verifier.errorMeta.httpStatus).to.be.null;
      // Checked last: throwIfError resets the errors, errorMeta included.
      expect(() => verifier.throwIfError()).to.throw(`Connection Error ETIMEDOUT: ${repotag} not available`);
    });

    function rejectWith(error) {
      axiosInstanceStub.returns({
        get: sinon.stub().rejects(error),
        interceptors: { request: { use: sinon.stub() } },
      });
    }

    // A coded connection error is a network error even when it fails before axios has a
    // request object, as an abort before sending does.
    ['ECONNREFUSED', 'ECONNABORTED', 'ERR_CANCELED', 'ENETUNREACH', 'ETIMEDOUT', 'ECONNRESET',
      'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH'].forEach((code) => {
      it(`should populate errorMeta with network error type for a coded connection error (${code})`, async () => {
        const repotag = 'megachips/ipshow:web';
        const error = new Error('no response');
        error.code = code;
        rejectWith(error);

        const verifier = new ImageVerifier(repotag);
        await verifier.verifyImage();

        expect(verifier.errorMeta.errorType).to.equal('network');
        expect(verifier.errorMeta.errorCode).to.equal(code);
        expect(() => verifier.throwIfError()).to.throw(`Connection Error ${code}: ${repotag} not available`);
      });
    });

    // A request that was sent and got no response is a network error whatever the code: the
    // TLS handshake failures among them.
    ['CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'EPROTO',
      'ERR_SSL_WRONG_VERSION_NUMBER'].forEach((code) => {
      it(`should populate errorMeta with network error type for a request sent without a response (${code})`, async () => {
        const repotag = 'megachips/ipshow:web';
        const error = new Error('no response');
        error.code = code;
        error.request = {};
        rejectWith(error);

        const verifier = new ImageVerifier(repotag);
        await verifier.verifyImage();

        expect(verifier.errorMeta.errorType).to.equal('network');
        expect(verifier.errorMeta.errorCode).to.equal(code);
      });
    });

    it('should not treat a request that could not be made as a network error', async () => {
      // What axios throws for a registry port out of range: no request was ever sent.
      const repotag = 'megachips/ipshow:web';
      const error = new Error('Invalid URL');
      error.code = 'ERR_INVALID_URL';
      rejectWith(error);

      const verifier = new ImageVerifier(repotag);
      await verifier.verifyImage();

      expect(verifier.errorMeta.errorType).to.equal('http_error');
      expect(() => verifier.throwIfError()).to.throw(`Bad HTTP Status undefined: ${repotag} not available`);
    });

    it('should not treat a request the registry answered as a network error', async () => {
      const repotag = 'megachips/ipshow:web';
      const error = new Error('Request failed with status code 404');
      error.code = 'ERR_BAD_REQUEST';
      error.request = {};
      error.response = { status: 404, headers: {} };
      rejectWith(error);

      const verifier = new ImageVerifier(repotag);
      await verifier.verifyImage();

      expect(verifier.errorMeta.errorType).to.equal('http_error');
      expect(() => verifier.throwIfError()).to.throw(`Bad HTTP Status 404: ${repotag} not available`);
    });

    it('should not treat an error without a code or a response as a network error', async () => {
      const repotag = 'megachips/ipshow:web';

      axiosInstanceStub.returns({
        get: sinon.stub().rejects(new Error('something else went wrong')),
        interceptors: { request: { use: sinon.stub() } },
      });

      const verifier = new ImageVerifier(repotag);
      await verifier.verifyImage();

      expect(verifier.errorMeta.errorType).to.equal('http_error');
      expect(() => verifier.throwIfError()).to.throw(`Bad HTTP Status undefined: ${repotag} not available`);
    });

    it('should populate errorMeta with rate_limit error type for 429', async () => {
      const repotag = 'megachips/ipshow:web';

      const rateLimitError = new Error('Too many requests');
      rateLimitError.response = { status: 429 };

      axiosInstanceStub.returns({
        get: sinon.stub().rejects(rateLimitError),
        interceptors: { request: { use: sinon.stub() } },
      });

      const verifier = new ImageVerifier(repotag);
      await verifier.verifyImage();

      expect(verifier.errorMeta).to.not.be.null;
      expect(verifier.errorMeta.errorType).to.equal('rate_limit');
      expect(verifier.errorMeta.httpStatus).to.equal(429);
      expect(verifier.errorMeta.errorCode).to.be.null;
    });

    it('should populate errorMeta with server_error type for 5xx', async () => {
      const repotag = 'megachips/ipshow:web';

      const serverError = new Error('Server error');
      serverError.response = { status: 503 };

      axiosInstanceStub.returns({
        get: sinon.stub().rejects(serverError),
        interceptors: { request: { use: sinon.stub() } },
      });

      const verifier = new ImageVerifier(repotag);
      await verifier.verifyImage();

      expect(verifier.errorMeta).to.not.be.null;
      expect(verifier.errorMeta.errorType).to.equal('server_error');
      expect(verifier.errorMeta.httpStatus).to.equal(503);
    });

    it('should populate errorMeta with size_limit error type', async () => {
      const repotag = 'megachips/ipshow:web';

      // Create manifest with oversized image
      const oversizedManifest = {
        schemaVersion: 2,
        mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        config: {
          digest: amd64Config.digest,
        },
        layers: [
          { size: 3_000_000_000 }, // 3GB - over the 2GB limit
        ],
      };

      axiosInstanceStub.returns({
        get: sinon.stub().callsFake(async (url) => ({ data: url.includes('/blobs/') ? amd64Config.bytes : manifestBytes(oversizedManifest) })),
        interceptors: { request: { use: sinon.stub() } },
      });

      const verifier = new ImageVerifier(repotag, { maxImageSize: 2_000_000_000 });
      await verifier.verifyImage();

      expect(verifier.errorMeta).to.not.be.null;
      expect(verifier.errorMeta.errorType).to.equal('size_limit');
    });

    it('should populate errorMeta with unsupported_architecture error type', async () => {
      const repotag = 'megachips/ipshow:web';

      // Create manifest list with only arm64
      const arm64OnlyIndex = {
        schemaVersion: 2,
        mediaType: 'application/vnd.docker.distribution.manifest.list.v2+json',
        manifests: [
          {
            digest: 'sha256:test',
            platform: { architecture: 'arm64' },
          },
        ],
      };

      axiosInstanceStub.returns({
        get: sinon.stub().resolves({ data: manifestBytes(arm64OnlyIndex) }),
        interceptors: { request: { use: sinon.stub() } },
      });

      const verifier = new ImageVerifier(repotag, { architectureSet: ['amd64'] }); // Only allow amd64
      await verifier.verifyImage();

      expect(verifier.errorMeta).to.not.be.null;
      expect(verifier.errorMeta.errorType).to.equal('unsupported_architecture');
    });

    it('should reset errorMeta when resetErrors is called', async () => {
      const repotag = 'megachips/ipshow:web';

      const networkError = new Error('Connection Error');
      networkError.code = 'ECONNREFUSED';

      axiosInstanceStub.returns({
        get: sinon.stub().rejects(networkError),
        interceptors: { request: { use: sinon.stub() } },
      });

      const verifier = new ImageVerifier(repotag);
      await verifier.verifyImage();

      expect(verifier.errorMeta).to.not.be.null;

      verifier.resetErrors();

      expect(verifier.errorMeta).to.be.null;
    });
  });

  describe('fetchManifestDigestOnly', () => {
    const digest = 'sha256:6a3df739b6312289e87d70947d900669c1b3087474ece5814b9c01bbf2e6dde3';
    let tokenStub;
    let headStub;
    let getStub;

    const unauthorized = (challenge) => {
      const error = new Error('Request failed with status code 401');
      error.response = { status: 401, headers: { 'www-authenticate': challenge } };
      return error;
    };

    beforeEach(() => {
      tokenStub = sinon.stub(serviceHelper, 'axiosGet').resolves({ data: { token: 'registry-token' } });
      headStub = sinon.stub();
      getStub = sinon.stub().resolves({ data: Buffer.alloc(0), headers: {} });
      sinon.stub(serviceHelper, 'axiosInstance').returns({
        head: headStub, get: getStub, interceptors: { request: { use: sinon.stub() } },
      });
    });

    it('logs in on a Bearer challenge and reads the digest from a second HEAD', async () => {
      headStub.onFirstCall().rejects(unauthorized('Bearer realm="https://public.ecr.aws/token/",service="public.ecr.aws",scope="aws"'));
      headStub.onSecondCall().resolves({ data: '', headers: { 'docker-content-digest': digest } });

      const verifier = new ImageVerifier('public.ecr.aws/docker/library/nginx:latest');

      expect(await verifier.fetchManifestDigestOnly()).to.equal(digest);
      expect(tokenStub.calledOnce).to.equal(true);
      expect(headStub.callCount).to.equal(2);
      expect(headStub.secondCall.args[0]).to.equal('docker/library/nginx/manifests/latest');
      expect(getStub.called).to.equal(false);
    });

    it('logs in on a Basic challenge with credentials and reads the digest from a second HEAD', async () => {
      headStub.onFirstCall().rejects(unauthorized('Basic realm="https://registry.example.com"'));
      headStub.onSecondCall().resolves({ data: '', headers: { 'docker-content-digest': digest } });

      const verifier = new ImageVerifier('registry.example.com/team/app:v1');
      verifier.addCredentials('user:secret');

      expect(await verifier.fetchManifestDigestOnly()).to.equal(digest);
      expect(headStub.callCount).to.equal(2);
      expect(getStub.called).to.equal(false);
    });

    it('returns null, with the refusal recorded, when the HEAD after the login is refused too', async () => {
      headStub.rejects(unauthorized('Bearer realm="https://auth.example.com/token",service="registry.example.com",scope="repository:team/app:pull"'));

      const verifier = new ImageVerifier('registry.example.com/team/app:v1');

      expect(await verifier.fetchManifestDigestOnly()).to.equal(null);
      expect(headStub.callCount).to.equal(2);
      expect(getStub.called).to.equal(false);
      expect(verifier.errorMeta.errorType).to.equal('auth_failed');
    });

    it('fetches the tag manifest after a login with a GET for its bytes', async () => {
      const manifest = withConfig(registryResponses.ociManifestAmd64, amd64Config);
      getStub.onFirstCall().rejects(unauthorized('Bearer realm="https://auth.example.com/token",service="registry.example.com",scope="repository:team/app:pull"'));
      getStub.onSecondCall().resolves({ data: manifestBytes(manifest), headers: { 'docker-content-digest': digest } });
      getStub.onThirdCall().resolves({ data: amd64Config.bytes, headers: {} });

      const verifier = new ImageVerifier('registry.example.com/team/app:v1', { architecture: 'amd64', architectureSet: ['amd64', 'arm64'] });

      expect(await verifier.verifyImage()).to.equal(true);
      expect(getStub.secondCall.args).to.deep.equal(['team/app/manifests/v1', { responseType: 'arraybuffer' }]);
      expect(headStub.called).to.equal(false);
      expect(verifier.tagDigest).to.equal(digest);
    });
  });

  describe('SSRF guard', () => {
    // No axios stub here on purpose: the guard is in the transport itself, so
    // stubbing it would test nothing. An address is refused as its connection
    // is about to be made, before any packet is sent.
    it('refuses a registry that resolves to a loopback address', async () => {
      const verifier = new ImageVerifier('127.0.0.1:9999/ns/repo:tag');

      const result = await verifier.verifyImage();

      expect(result).to.equal(false);
      expect(() => verifier.throwIfError()).to.throw(/private or reserved address/);
    });

    it('refuses a private-range registry', async () => {
      const verifier = new ImageVerifier('10.0.0.5:5000/ns/repo:tag');

      await verifier.verifyImage();

      expect(verifier.error).to.equal(true);
      expect(verifier.errorDetail).to.match(/private or reserved address/);
    });

    it('classes a refusal permanent, so it is never retried as a flaky registry', async () => {
      // The name resolved and we declined to dial it. Reading that as a network
      // blip would retry a spec pointing at an internal address forever.
      const verifier = new ImageVerifier('169.254.169.254:80/ns/repo:tag');

      await verifier.verifyImage();

      expect(verifier.errorMeta.errorType).to.equal('invalid_format');
      expect(verifier.errorMeta.errorCode).to.equal('EBLOCKEDADDRESS');
    });

    describe('a registry at an encoded internal address', () => {
      // A local listener stands in for an internal service. It counts TCP connections, so a
      // refusal that came after the connection was made would still be caught.
      let internal;
      let port;
      let connections;

      before((done) => {
        internal = net.createServer((socket) => { connections += 1; socket.destroy(); });
        internal.listen(0, '127.0.0.1', () => { ({ port } = internal.address()); done(); });
      });

      after(() => {
        internal.close();
      });

      beforeEach(() => {
        connections = 0;
      });

      it('reaches the internal service through an encoded address without the guard', async () => {
        // Canary: the encoded form does reach the listener, so a zero below is the guard.
        await axios.get(`https://2130706433:${port}/v2/`).catch(() => {});

        expect(connections).to.equal(1);
      });

      ['2130706433', '127.1'].forEach((host) => {
        it(`refuses ${host} as a registry without connecting`, async () => {
          const verifier = new ImageVerifier(`${host}:${port}/ns/repo:tag`);

          await verifier.verifyImage();

          expect(connections).to.equal(0);
          expect(verifier.errorMeta.errorType).to.equal('invalid_format');
          expect(verifier.errorMeta.errorCode).to.equal('EBLOCKEDADDRESS');
        });
      });
    });

    describe('requests a registry chooses', () => {
      let axiosInstanceStub;
      let axiosGetStub;

      beforeEach(() => {
        axiosInstanceStub = sinon.stub(serviceHelper, 'axiosInstance');
        axiosGetStub = sinon.stub(serviceHelper, 'axiosGet');
      });

      afterEach(() => {
        sinon.restore();
      });

      function registryAnswers(error) {
        axiosInstanceStub.returns({
          get: sinon.stub().rejects(error),
          interceptors: { request: { use: sinon.stub() } },
        });
      }

      function bearerChallenge(realm) {
        const error = new Error('Request failed with status code 401');
        error.response = {
          status: 401,
          headers: { 'www-authenticate': `Bearer realm="${realm}",service="registry.example.com",scope="repository:ns/repo:pull"` },
        };
        return error;
      }

      // How a refusal reaches the verifier when the registry redirected: axios wraps the
      // redirect library's error, which wraps the refusal.
      function wrappedRefusal() {
        const refusal = new Error('Refusing to connect');
        refusal.code = 'EBLOCKEDADDRESS';
        const redirectFailure = new Error('Redirected request failed');
        redirectFailure.code = 'ERR_FR_REDIRECTION_FAILURE';
        redirectFailure.cause = refusal;
        const axiosError = new Error('Redirected request failed');
        axiosError.code = 'ERR_FR_REDIRECTION_FAILURE';
        axiosError.request = {};
        axiosError.cause = redirectFailure;
        return axiosError;
      }

      it('makes its registry requests through the guarded agents', () => {
        registryAnswers(new Error('unused'));

        // eslint-disable-next-line no-new
        new ImageVerifier('registry.example.com/ns/repo:tag');

        const options = axiosInstanceStub.firstCall.args[0];
        expect(options.httpAgent).to.be.instanceOf(GuardedHttpAgent);
        expect(options.httpsAgent).to.be.instanceOf(GuardedHttpsAgent);
      });

      it('classes a refused redirect from the registry permanent, not as a network error', async () => {
        registryAnswers(wrappedRefusal());

        const verifier = new ImageVerifier('registry.example.com/ns/repo:tag');
        await verifier.verifyImage();

        expect(verifier.errorMeta.errorType).to.equal('invalid_format');
        expect(verifier.errorDetail).to.match(/private or reserved address/);
      });

      ['http://10.0.0.5:2375/token', 'http://167772165:2375/token'].forEach((realm) => {
        it(`refuses a token realm at an internal address (${realm})`, async () => {
          // The real transport: the refusal comes from the agent the realm is requested through.
          axiosGetStub.restore();
          registryAnswers(bearerChallenge(realm));

          const verifier = new ImageVerifier('registry.example.com/ns/repo:tag');
          await verifier.verifyImage();

          expect(verifier.errorMeta.errorType).to.equal('invalid_format');
          expect(verifier.errorDetail).to.equal('Refused: authentication for registry.example.com/ns/repo:tag points at a private or reserved address');
        });
      });

      it('requests a token realm through the guarded agents', async () => {
        registryAnswers(bearerChallenge('https://auth.example.com/token'));
        axiosGetStub.rejects(new Error('unused'));

        const verifier = new ImageVerifier('registry.example.com/ns/repo:tag');
        await verifier.verifyImage();

        sinon.assert.calledOnce(axiosGetStub);
        const options = axiosGetStub.firstCall.args[1];
        expect(options.httpAgent).to.be.instanceOf(GuardedHttpAgent);
        expect(options.httpsAgent).to.be.instanceOf(GuardedHttpsAgent);
      });

      it('classes a refused token request permanent, not as an unavailable token service', async () => {
        registryAnswers(bearerChallenge('https://auth.example.com/token'));
        axiosGetStub.rejects(wrappedRefusal());

        const verifier = new ImageVerifier('registry.example.com/ns/repo:tag');
        await verifier.verifyImage();

        expect(verifier.errorMeta.errorType).to.equal('invalid_format');
        expect(verifier.errorDetail).to.equal('Refused: authentication for registry.example.com/ns/repo:tag points at a private or reserved address');
      });
    });
  });
});
