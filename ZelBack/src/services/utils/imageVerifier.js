const crypto = require('node:crypto');
const serviceHelper = require('../serviceHelper');
const { guardedRequestOptions, BLOCKED_ADDRESS_CODE } = require('./urlSecurity');

/**
 * Docker Architecture
 * @typedef {"amd64" | "arm64"} Architecture
 */

class ImageVerifier {
  static defaultDockerRegistry = 'registry-1.docker.io';

  // Flux takes images from public registries only, so a provider is a public host: a
  // dotted domain, with or without a port. A single word with a port names a registry
  // only a private network resolves (localhost, a test fleet's) and never an app's; a
  // single word without one is a Docker Hub namespace.
  static imagePattern = /^(?:(?<provider>(?:(?:[\w-]+(?:\.[\w-]+)+)(?::\d+)?)|[\w]+:\d+)\/)?\/?(?<namespace>(?:(?:[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)\/){0,2})(?<repository>[a-z0-9-_.]+\/{0,1}[a-z0-9-_.]+)[:]?(?<tag>[\w][\w.-]{0,127})?/;

  static wwwAuthHeaderPattern = /(?<scheme>Bearer|Basic)\s+realm="(?<realm>[^"]+)"(?:,\s*service="(?<service>[^"]+)")?(?:,\s*scope="(?<scope>[^"]+)")?/;

  static supportedMediaTypes = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
  ];

  /**
   * Parse www-authenticate header
   * @param {string} authHeader # www-auth header
   * @returns {object} Object of parsed header - {realm, service, scope}
   */
  static parseAuthHeader(header) {
    const match = ImageVerifier.wwwAuthHeaderPattern.exec(header);

    if (!match) return null;

    return { ...match.groups };
  }

  #abortController = new AbortController();

  #axiosInstance = null;

  #evaluationErrorDetail = '';

  #lookupErrorDetail = '';

  #parseErrorDetail = '';

  #lookupErrorMeta = null; // Stores { httpStatus, errorCode, errorType }

  #architectureSupported = false;

  #supportedArchitectures = [];

  #tagDigest = null;

  authConfigured = false;

  authVerified = false;

  evaluated = false;

  ambiguous = false;

  credentials = null;

  provider = null;

  namespace = null;

  repository = null;

  tag = null;

  /**
   * @param {string} imageTag
   * @param {{credentials?: string, architecture?: Architecture, architectureSet?: Array<Architecture>}} options
   */
  constructor(imageTag, options = {}) {
    if (typeof imageTag !== 'string') {
      this.#parseErrorDetail = 'Invalid Docker Image Tag';
      return;
    }

    this.rawImageTag = imageTag;

    this.architecture = options.architecture || 'amd64';
    this.architectureSet = options.architectureSet || ['amd64', 'arm64'];
    this.maxImageSize = options.maxImageSize || 2_000_000_000; // 2Gb

    if (options.credentials) this.addCredentials(options.credentials);

    this.#parseDockerTag();

    if (!this.parseError) this.#createAxiosInstance();
  }

  get parseError() {
    return Boolean(this.#parseErrorDetail);
  }

  get lookupError() {
    return Boolean(this.#lookupErrorDetail);
  }

  get evaluationError() {
    return Boolean(this.#evaluationErrorDetail);
  }

  get error() {
    return this.parseError || this.lookupError || this.evaluationError;
  }

  get errorDetail() {
    return this.#lookupErrorDetail || this.#parseErrorDetail || this.#evaluationErrorDetail || '';
  }

  get errorMeta() {
    return this.#lookupErrorMeta;
  }

  get parts() {
    const parts = [this.provider, this.namespace, this.repository, this.tag];
    return parts.filter((x) => x);
  }

  get useable() {
    // Namespace is optional (only Docker Hub uses it), so check for required fields only
    return !!this.provider && !!this.repository && !!this.tag;
  }

  /**
   * If this image can run on the Flux network.
   */
  get verified() {
    return this.evaluated && !this.error && this.useable;
  }

  /**
   * If this image can run on this Fluxnode.
   */
  get supported() {
    return this.verified && this.#architectureSupported;
  }

  /**
   * Get all architectures supported by this image from the manifest.
   * @returns {string[]} Array of supported architectures (e.g., ['amd64', 'arm64'])
   */
  get supportedArchitectures() {
    return this.#supportedArchitectures;
  }

  /**
   * The digest of the tag's manifest as verifyImage fetched it: the registry's
   * Docker-Content-Digest, or the sha256 of the manifest's bytes when it sends
   * none. Null when there was no manifest.
   * @returns {string|null}
   */
  get tagDigest() {
    return this.#tagDigest;
  }

  #createAxiosInstance() {
    this.#axiosInstance = serviceHelper.axiosInstance({
      baseURL: `https://${this.provider}/v2/`,
      timeout: 20_000,
      signal: this.#abortController.signal,
      headers: { Accept: ImageVerifier.supportedMediaTypes.join(', ') },
      // A registry host is attacker-chosen: an image reference carries its own
      // hostname, and the reference grammar accepts `10.0.0.5:2375/x/y:t` and
      // `localhost:8080/x/y:t` as readily as a real registry. Without this the
      // node would dial whatever it was handed and report back whether the port
      // answered - an internal port scanner driven by a spec. The guard runs on
      // each connection as it is made, so it checks the address actually dialled,
      // a name that resolves public and then private cannot slip through, and
      // every redirect the registry answers with is covered.
      ...guardedRequestOptions(),
    });
  }

  #parseDockerTag() {
    if (this.error) return;

    if (/\s/.test(this.rawImageTag)) {
      this.#parseErrorDetail = `Image tag: "${this.rawImageTag}" should not contain space characters.`;
      return;
    }

    if (this.rawImageTag.startsWith('/') || this.rawImageTag.endsWith('/')) {
      this.#parseErrorDetail = `Image tag: "${this.rawImageTag}" cannot start or end with a backslash.`;
      return;
    }

    const match = ImageVerifier.imagePattern.exec(this.rawImageTag);

    if (match === null) {
      this.#parseErrorDetail = `Image tag: ${this.rawImageTag} is not in valid format [HOST[:PORT_NUMBER]/][NAMESPACE/]REPOSITORY[:TAG]`;
      return;
    }

    const {
      groups: {
        provider, namespace, repository, tag,
      },
    } = match;

    const port = provider?.match(/:(\d+)$/)?.[1];

    if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) {
      this.#parseErrorDetail = `Image tag: ${this.rawImageTag} has registry port ${port}, which is not in 1-65535`;
      return;
    }

    this.provider = provider || ImageVerifier.defaultDockerRegistry;

    // Without doing a lookup against the dockerhub library, no way to know if a single string is
    // an image or a namespace
    if (tag === undefined) {
      if (this.provider === ImageVerifier.defaultDockerRegistry) {
        // we can't tell, so we set namespace to repository if no namespace
        this.namespace = namespace || repository;
        this.repository = namespace ? repository : '';
        this.tag = tag;
        this.ambiguous = this.repository === '';
      } else {
        // registry
        this.namespace = namespace;
        this.repository = repository;
        this.tag = '';
        // a registry is ambiguous as you can have multiple / in both namespace and repository,
        // and we don't know how it is split, until we get a tag
        this.ambiguous = true;
      }
    } else {
      // we have certainty that the image parts that we have are correct
      // Docker Hub uses 'library' namespace for official images, but other registries don't use default namespaces
      // this would be better to lookup against dockerhub library (only 150 odd images to pull via api)
      const isDockerHub = this.provider === ImageVerifier.defaultDockerRegistry;
      const defaultNamespace = isDockerHub ? 'library' : '';

      this.namespace = namespace || defaultNamespace;
      this.repository = repository;
      this.tag = tag;
      this.ambiguous = false;
    }

    // ToDo: update regex so we don't have to strip last namespace /
    if (this.namespace.slice(-1) === '/') {
      this.namespace = this.namespace.slice(0, -1);
    }
  }

  /**
   * To fetch an auth token from registry auth provider.
   * @param {object} authDetails Parsed www-authenticate header.
   */
  async #handleAuth(authDetails) {
    const {
      scheme, realm, service, scope,
    } = authDetails;

    // For Basic auth (AWS ECR), use credentials directly without token exchange
    if (scheme === 'Basic') {
      if (!this.credentials) {
        this.#lookupErrorDetail = 'Basic authentication required but no credentials provided';
        return;
      }

      // Set up Basic auth interceptor for all subsequent requests
      this.#axiosInstance.interceptors.request.use((config) => {
        const authString = `${this.credentials.username}:${this.credentials.password}`;
        const base64Auth = Buffer.from(authString).toString('base64');
        // eslint-disable-next-line no-param-reassign
        config.headers.Authorization = `Basic ${base64Auth}`;
        return config;
      });

      this.authConfigured = true;
      this.authVerified = false; // Not verified yet - will be tested on retry
      return;
    }

    // For Bearer auth with pre-obtained tokens (Azure ACR, Google GAR)
    // These cloud providers return OAuth tokens that should be used directly
    if (scheme === 'Bearer' && this.credentials && this.credentials.authType === 'bearer') {
      this.#axiosInstance.interceptors.request.use((config) => {
        // eslint-disable-next-line no-param-reassign
        config.headers.Authorization = `Bearer ${this.credentials.password}`;
        return config;
      });

      this.authConfigured = true;
      this.authVerified = true; // Token already verified by cloud provider
      return;
    }

    // For Bearer auth (Docker Hub, etc.), do token exchange. The realm is a URL the registry
    // hands back, so it is as attacker-chosen as the registry host and guarded the same way.
    const {
      data: { token },
    } = await serviceHelper
      .axiosGet(`${realm}?service=${service}&scope=${scope}`, { auth: this.credentials, ...guardedRequestOptions() })
      .catch((err) => {
        const status = err?.response?.status;

        if (ImageVerifier.isBlockedAddressError(err)) {
          this.#refuseBlockedAddress(`Refused: authentication for ${this.rawImageTag} points at a private or reserved address`);
        } else if (status === 401) {
          this.#lookupErrorDetail = `Authentication rejected for: ${this.rawImageTag}`;
          this.#lookupErrorMeta = {
            httpStatus: 401,
            errorCode: null,
            errorType: 'auth_rejected',
          };
        } else {
          this.#lookupErrorDetail = `Authentication token from ${realm} for ${scope} not available`;
          this.#lookupErrorMeta = {
            httpStatus: status || null,
            errorCode: null,
            errorType: 'auth_unavailable',
          };
        }
        return { data: { token: null } };
      });

    if (!token) return;

    this.authConfigured = true;
    this.authVerified = true; // Verified at realm endpoint
    this.#axiosInstance.interceptors.request.use((config) => {
      // eslint-disable-next-line no-param-reassign
      config.headers.Authorization = `Bearer ${token}`;
      return config;
    });
  }

  /**
   * Whether a request was refused for a private or reserved address. The refusal can arrive
   * wrapped: axios wraps what the transport raised, and a refused redirect is wrapped again by
   * the redirect library, so the whole cause chain is searched.
   * @param {Error & {code?: string, cause?: Error}} error
   * @returns {boolean}
   */
  static isBlockedAddressError(error) {
    let current = error;
    for (let depth = 0; current && depth < 8; depth += 1) {
      if (current.code === BLOCKED_ADDRESS_CODE) return true;
      current = current.cause;
    }
    return false;
  }

  /**
   * Records a refusal to dial a private or reserved address. It is permanent: the address is
   * what the spec, or the registry it names, chose, and retrying does not change it.
   * @param {string} detail
   */
  #refuseBlockedAddress(detail) {
    this.#lookupErrorDetail = detail;
    this.#lookupErrorMeta = {
      httpStatus: null,
      errorCode: BLOCKED_ADDRESS_CODE,
      errorType: 'invalid_format',
    };
  }

  /**
   * Answers a failed registry request. A 401 that names a login is answered by
   * logging in and sending the request again, with the same method.
   * @param {string} endpointUrl
   * @param {Error} error
   * @param {object} [request] The request's axios config; its `method` ('get' by
   * default) is the method the request was sent with.
   * @returns {Promise<object>} The retried response, or `{ data: null }` with the error recorded.
   */
  async #handleAxiosError(endpointUrl, error, request = {}) {
    const connectionErrors = [
      'ECONNREFUSED',
      'ECONNABORTED',
      'ERR_CANCELED',
      'ENETUNREACH',
      'ETIMEDOUT',
      'ECONNRESET',
      'ENOTFOUND',
      'EAI_AGAIN',
      'EHOSTUNREACH',
    ];

    // A refused address is not a connectivity problem: we declined to talk to it,
    // and no amount of retrying changes that. Classify it permanent before the
    // network branch below, or a spec pointing at a private address would be
    // retried forever as though the registry were flaky.
    if (ImageVerifier.isBlockedAddressError(error)) {
      this.#refuseBlockedAddress(`Refused: ${this.rawImageTag} points at a private or reserved address`);
      return { data: null };
    }

    // A request that got no HTTP response at all is a connectivity answer, not a
    // registry verdict - route it with the coded connection errors rather than
    // letting an undefined status read as an HTTP rejection below.
    if (connectionErrors.includes(error.code) || (error.request && !error.response)) {
      this.#lookupErrorDetail = `Connection Error ${error.code}: ${this.rawImageTag} not available`;
      this.#lookupErrorMeta = {
        httpStatus: null,
        errorCode: error.code,
        errorType: 'network',
      };
      return { data: null };
    }

    const httpStatus = error.response?.status;

    if (httpStatus !== 401) {
      this.#lookupErrorDetail = `Bad HTTP Status ${httpStatus}: ${this.rawImageTag} not available`;
      this.#lookupErrorMeta = {
        httpStatus,
        errorCode: null,
        // eslint-disable-next-line no-nested-ternary
        errorType: httpStatus === 429 ? 'rate_limit' : (httpStatus >= 500 ? 'server_error' : 'http_error'),
      };
      return { data: null };
    }

    if (this.authConfigured) {
      // This is the second 401 - we already set up auth and retried
      if (this.authVerified) {
        // Bearer: Credentials were verified at realm endpoint, so image doesn't exist
        this.#lookupErrorDetail = `Authentication failed: ${this.rawImageTag} not available or doesn't exist`;
        this.#lookupErrorMeta = {
          httpStatus: 401,
          errorCode: null,
          errorType: 'auth_failed',
        };
      } else {
        // Basic: Credentials weren't verified yet, so they must be invalid
        this.#lookupErrorDetail = `Authentication rejected for: ${this.rawImageTag}`;
        this.#lookupErrorMeta = {
          httpStatus: 401,
          errorCode: null,
          errorType: 'auth_rejected',
        };
      }
      return { data: null };
    }

    const authDetails = ImageVerifier.parseAuthHeader(
      error.response.headers['www-authenticate'],
    );

    if (!authDetails) {
      this.#lookupErrorDetail = `Malformed Auth Header: ${this.rawImageTag} not available`;
      this.#lookupErrorMeta = {
        httpStatus: 401,
        errorCode: null,
        errorType: 'auth_error',
      };
      return { data: null };
    }

    await this.#handleAuth(authDetails);

    if (!this.authConfigured) return { data: null };

    const { method = 'get', ...config } = request;
    return this.#axiosInstance[method](endpointUrl, config)
      .catch((err) => this.#handleAxiosError(endpointUrl, err, request));
  }

  async #evaluateImageManifest(manifestIndex) {
    this.evaluated = true;

    const evaluateSingleImage = async (manifest, architecture) => {
      let size = 0;
      let arch = architecture;

      // this can happen if we ask for a manifest list, but only get a manifest. If
      // so, we need to look up the image config to get the arch.
      if (!arch) {
        const imageConfig = await this.#fetchConfig(manifest.config.digest);
        if (this.error) return;

        arch = imageConfig.architecture;
      }

      manifest.layers.forEach((layer) => {
        size += layer.size;
      });

      if (size > this.maxImageSize) {
        this.#evaluationErrorDetail = `Docker image: ${this.rawImageTag} size is over Flux limit`;
        this.#lookupErrorMeta = {
          httpStatus: null,
          errorCode: null,
          errorType: 'size_limit',
        };
      }

      // Store architecture for single image manifests (if not already stored)
      if (arch && !this.#supportedArchitectures.includes(arch)) {
        this.#supportedArchitectures.push(arch);
      }

      if (this.architecture === arch) this.#architectureSupported = true;
    };

    const evaluateMultipleImages = async (manifest) => {
      const images = manifest.manifests.filter((m) => this.architectureSet.includes(m.platform.architecture));

      if (!images.length) {
        this.#evaluationErrorDetail = `Docker image: ${this.rawImageTag} does not have a valid architecture`;
        this.#lookupErrorMeta = {
          httpStatus: null,
          errorCode: null,
          errorType: 'unsupported_architecture',
        };
        return;
      }

      // Store all supported architectures from the manifest
      this.#supportedArchitectures = images.map((img) => img.platform.architecture);

      // Can't remember 100% but think it's AWS that rate limits to 1/s if not authed.
      // eslint-disable-next-line no-restricted-syntax
      for (const image of images) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => {
          setTimeout(r, 1_000);
        });
        // eslint-disable-next-line no-await-in-loop
        const singleManifest = await this.#fetchManifest(image.digest);

        if (this.error) return;
        // eslint-disable-next-line no-await-in-loop
        await evaluateSingleImage(singleManifest, image.platform.architecture);
      }
    };

    const { mediaType } = manifestIndex;

    switch (mediaType) {
      case 'application/vnd.oci.image.index.v1+json':
        await evaluateMultipleImages(manifestIndex);
        break;
      case 'application/vnd.oci.image.manifest.v1+json':
        await evaluateSingleImage(manifestIndex);
        break;
      case 'application/vnd.docker.distribution.manifest.list.v2+json':
        await evaluateMultipleImages(manifestIndex);
        break;
      case 'application/vnd.docker.distribution.manifest.v2+json':
        await evaluateSingleImage(manifestIndex);
        break;
      default:
        this.#evaluationErrorDetail = `Unsupported Media type: ${mediaType} for: ${this.rawImage}`;
        this.#lookupErrorMeta = {
          httpStatus: null,
          errorCode: null,
          errorType: 'unsupported_media_type',
        };
    }
  }

  async #fetchManifest(digest) {
    const manifestEndpoint = this.namespace
      ? `${this.namespace}/${this.repository}/manifests/${digest}`
      : `${this.repository}/manifests/${digest}`;

    if (digest === this.tag) return this.#fetchTagManifest(manifestEndpoint);

    const { data: imageManifest } = await this.#axiosInstance
      .get(manifestEndpoint)
      .catch((error) => this.#handleAxiosError(manifestEndpoint, error));

    return imageManifest;
  }

  /**
   * The tag's manifest, fetched as bytes so its digest is known whether or not
   * the registry sends one: a manifest's digest is the hash of its bytes, which is
   * what Docker-Content-Digest carries, and a registry may leave that header off a
   * GET (AWS ECR Public sends it on a HEAD only).
   * @param {string} manifestEndpoint
   * @returns {Promise<object|string|null>} The manifest, parsed when it is JSON.
   */
  async #fetchTagManifest(manifestEndpoint) {
    const request = { responseType: 'arraybuffer' };
    const { data, headers } = await this.#axiosInstance
      .get(manifestEndpoint, request)
      .catch((error) => this.#handleAxiosError(manifestEndpoint, error, request));
    if (data === null || data === undefined) return null;

    const body = Buffer.from(data);
    if (!this.error && body.length) {
      this.#tagDigest = headers?.['docker-content-digest'] || `sha256:${crypto.createHash('sha256').update(body).digest('hex')}`;
    }
    const text = body.toString('utf8');
    try {
      return JSON.parse(text);
    } catch (error) {
      return text;
    }
  }

  /**
   * The registry's answer was not what it was asked for. Nothing is known about
   * the image from it, and a later answer may differ.
   * @param {string} detail
   */
  #invalidReply(detail) {
    this.#lookupErrorDetail = detail;
    this.#lookupErrorMeta = {
      httpStatus: null,
      errorCode: null,
      errorType: 'invalid_reply',
    };
  }

  /**
   * The image config a manifest names. A blob is named by its digest, so an
   * answer that does not hash to it is not the config, whatever it says.
   * @param {string} digest
   * @returns {Promise<object|null>} null when the registry gave no config.
   */
  async #fetchConfig(digest) {
    const blobsEndpoint = this.namespace
      ? `${this.namespace}/${this.repository}/blobs/${digest}`
      : `${this.repository}/blobs/${digest}`;

    const request = { responseType: 'arraybuffer' };
    const { data } = await this.#axiosInstance
      .get(blobsEndpoint, request)
      .catch((error) => this.#handleAxiosError(blobsEndpoint, error, request));
    if (this.error) return null;

    const body = Buffer.from(data ?? []);
    const [algorithm, expected] = String(digest).split(':');
    const actual = ['sha256', 'sha512'].includes(algorithm)
      ? crypto.createHash(algorithm).update(body).digest('hex')
      : null;
    if (!actual || actual !== expected) {
      this.#invalidReply(`Docker image: ${this.rawImageTag} config does not match its digest ${digest}`);
      return null;
    }
    try {
      return JSON.parse(body.toString('utf8'));
    } catch (error) {
      this.#invalidReply(`Docker image: ${this.rawImageTag} config is not JSON`);
      return null;
    }
  }

  /**
   * Performs a HEAD request to get the manifest digest without downloading the full manifest.
   * @returns {Promise<string|null>} Docker-Content-Digest header value (sha256:xxx) or null on error
   */
  async fetchManifestDigestOnly() {
    if (this.error) return null;

    const manifestEndpoint = this.namespace
      ? `${this.namespace}/${this.repository}/manifests/${this.tag}`
      : `${this.repository}/manifests/${this.tag}`;

    const request = { method: 'head' };
    const response = await this.#axiosInstance
      .head(manifestEndpoint)
      .catch((error) => this.#handleAxiosError(manifestEndpoint, error, request));

    if (!response || !response.headers) return null;

    // Docker-Content-Digest header contains the digest in format sha256:xxx
    const digest = response.headers['docker-content-digest'];
    return digest || null;
  }

  /**
   * Adds credentials to the verifier.
   * @param {string|object} credentials - Either "username:password" string or {username, password} object
   */
  addCredentials(credentials) {
    // Accept object format (preferred - avoids parsing issues with passwords containing colons)
    if (credentials && typeof credentials === 'object' && credentials.username && credentials.password) {
      this.credentials = {
        username: credentials.username,
        password: credentials.password,
        authType: credentials.type, // Preserve auth type (bearer/basic)
      };
      return;
    }

    // Accept string format (backward compatible)
    // Use indexOf + substring to handle passwords containing colons correctly
    if (credentials && typeof credentials === 'string') {
      const colonIndex = credentials.indexOf(':');
      if (colonIndex === -1) {
        this.credentials = null;
        return;
      }

      const username = credentials.substring(0, colonIndex);
      const password = credentials.substring(colonIndex + 1);
      this.credentials = username && password ? { username, password } : null;
      return;
    }

    this.credentials = null;
  }

  resetErrors() {
    this.#parseErrorDetail = null;
    this.#lookupErrorDetail = null;
    this.#evaluationErrorDetail = null;
    this.#lookupErrorMeta = null;
  }

  /**
   * Allows for descriptive errors to be throw if there are any errors present.
   * Throwing resets this verifier's errors, errorMeta included, so the thrown error carries the
   * errorMeta for the caller to classify it by.
   * @returns {void}
   */
  throwIfError() {
    if (!this.error) return;

    const error = new Error(
      this.#parseErrorDetail
      || this.#lookupErrorDetail
      || this.#evaluationErrorDetail,
    );
    error.errorMeta = this.#lookupErrorMeta;
    this.resetErrors();
    throw error;
  }

  /**
   * Allows for any long running axios requests to be aborted
   */
  abort() {
    this.#abortController.abort();
  }

  /**
   * Checks that the image is available for the provided architecture set, and that the image's size
   * is less that the configured maximum image size, for the provided architecture set.
   * @returns {Promise<boolean>}
   */
  async verifyImage() {
    if (this.error) return false;

    const imageManifest = await this.#fetchManifest(this.tag);

    if (!imageManifest) return false;

    if (imageManifest.schemaVersion !== 2) {
      this.#lookupErrorDetail = `Unsupported schemaVersion: ${imageManifest.schemaVersion} for: ${this.rawImageTag}`;
      this.#lookupErrorMeta = {
        httpStatus: null,
        errorCode: null,
        errorType: 'unsupported_schema',
      };
      return false;
    }

    await this.#evaluateImageManifest(imageManifest);

    return this.verified;
  }
}

module.exports = { ImageVerifier };
