import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import tls from 'node:tls';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import axios from 'axios';
import { execInContainer } from './container.js';
import {
  getSubnetConfig, REGISTRY_ALIAS, REGISTRY_FAULTS_ALIAS, REGISTRY_FAULTS_HOST, REGISTRY_PORT, REGISTRY_REPO_HOST,
} from './subnet-config.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const caCert = readFileSync(join(__dirname, '..', '..', 'fixtures', 'registry-tls', 'ca.pem'));

// The host pushes to the registry's IP (it can't resolve the Docker network alias),
// but the cert is bound to DNS:fluxregistry — so connect to the IP yet verify the
// cert against the alias name. Nodes pull via the alias directly. Base-independent.
const REGISTRY = `https://${getSubnetConfig().registry}:5000`;

const registryClient = axios.create({
  baseURL: REGISTRY,
  httpsAgent: new https.Agent({
    ca: caCert,
    checkServerIdentity: (host, cert) => tls.checkServerIdentity(REGISTRY_ALIAS, cert),
  }),
  maxBodyLength: Infinity,
  maxContentLength: Infinity,
});

// Minimal static x86_64 ELF binary that calls sys_pause in a loop (129 bytes).
// Assembled from: _start: mov eax,34; syscall; jmp _start
// No libc, no dynamic linker, no filesystem dependencies.
const PAUSE_BINARY = Buffer.from(
  '7f454c46020101000000000000000000'
  + '02003e00010000007800400000000000'
  + '40000000000000000000000000000000'
  + '00000000400038000100000000000000'
  + '01000000050000000000000000000000'
  + '00004000000000000000400000000000'
  + '81000000000000008100000000000000'
  + '0010000000000000b8220000000f05ebf7',
  'hex',
);

function tarEntry(name, data, mode = '0100755') {
  const header = Buffer.alloc(512);
  Buffer.from(name).copy(header, 0);
  header.write(`${mode}\0`, 100, 'ascii');
  header.write('0000000\0', 108, 'ascii');
  header.write('0000000\0', 116, 'ascii');
  header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
  header.write('0000000\0', 136, 'ascii');
  header.write('        ', 148, 'ascii');
  header[156] = 48; // '0' = regular file
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i];
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  const padLen = (512 - (data.length % 512)) % 512;
  return Buffer.concat([header, data, Buffer.alloc(padLen)]);
}

function buildLayerTar(markerContent) {
  const pauseEntry = tarEntry('bin/pause', PAUSE_BINARY);
  const markerEntry = tarEntry('marker', Buffer.from(markerContent), '0100644');
  const eof = Buffer.alloc(1024);
  return zlib.gzipSync(Buffer.concat([pauseEntry, markerEntry, eof]));
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function uploadBlob(repo, data) {
  const digest = `sha256:${sha256(data)}`;

  const initRes = await registryClient.post(`/v2/${repo}/blobs/uploads/`, null, {
    headers: { 'Content-Length': '0' },
    maxRedirects: 0,
    validateStatus: (s) => s === 202,
  });

  const { location } = initRes.headers;
  const separator = location.includes('?') ? '&' : '?';
  const putUrl = `${location}${separator}digest=${digest}`;

  await registryClient.put(putUrl, data, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': data.length,
    },
    validateStatus: (s) => s === 201,
  });

  return digest;
}

// An image of one layer and a config naming `architecture` (the node's, amd64,
// unless a fixture needs an image the node cannot run).
export async function pushImage(repo, tag, markerContent = 'v1', { architecture = 'amd64' } = {}) {
  const gzippedLayer = buildLayerTar(markerContent);
  const layerDigest = await uploadBlob(repo, gzippedLayer);

  const uncompressedLayer = zlib.gunzipSync(gzippedLayer);
  const diffId = `sha256:${sha256(uncompressedLayer)}`;

  const configObj = {
    architecture,
    os: 'linux',
    config: { Entrypoint: ['/bin/pause'] },
    rootfs: { type: 'layers', diff_ids: [diffId] },
  };
  const configBuf = Buffer.from(JSON.stringify(configObj));
  const configDigest = await uploadBlob(repo, configBuf);

  const manifest = {
    schemaVersion: 2,
    mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
    config: {
      mediaType: 'application/vnd.docker.container.image.v1+json',
      size: configBuf.length,
      digest: configDigest,
    },
    layers: [{
      mediaType: 'application/vnd.docker.image.rootfs.diff.tar.gzip',
      size: gzippedLayer.length,
      digest: layerDigest,
    }],
  };

  const manifestRes = await registryClient.put(
    `/v2/${repo}/manifests/${tag}`,
    JSON.stringify(manifest),
    {
      headers: { 'Content-Type': 'application/vnd.docker.distribution.manifest.v2+json' },
      validateStatus: (s) => s === 201,
    },
  );

  return manifestRes.headers['docker-content-digest'];
}

// Path to the compiled configurable test-app binary (see test-infra/test-app).
const TEST_APP_BIN = join(__dirname, '..', '..', 'test-app', 'test-app');
// Path to the static busybox binary (see test-infra/busybox-fixture) used by app
// containers a suite needs tools inside (docker exec /bin/busybox ...).
export const BUSYBOX_BIN = join(__dirname, '..', '..', 'busybox-fixture', 'busybox');

// A directory of a layer: root's, 0755.
function tarDirectory(name) {
  const header = Buffer.alloc(512);
  Buffer.from(`${name}/`).copy(header, 0);
  header.write('0040755\0', 100, 'ascii');
  header.write('0000000\0', 108, 'ascii');
  header.write('0000000\0', 116, 'ascii');
  header.write('00000000000\0', 124, 'ascii');
  header.write('0000000\0', 136, 'ascii');
  header.write('        ', 148, 'ascii');
  header[156] = 53; // '5' = directory
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i];
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return header;
}

// The layer entries for files an image ships: each file root's and 0644, every
// directory above one root's and 0755, a directory before what is in it.
function shippedEntries(files) {
  const directories = new Set();
  Object.keys(files).forEach((file) => {
    const parts = file.split('/').slice(0, -1);
    parts.forEach((_, i) => directories.add(parts.slice(0, i + 1).join('/')));
  });
  return [
    ...[...directories].sort().map(tarDirectory),
    ...Object.entries(files).map(([file, content]) => tarEntry(file, Buffer.from(content), '0100644')),
  ];
}

function buildBinaryLayerTar(binPath, binName, markerContent, padBytes = 0, files = {}) {
  if (!existsSync(binPath)) {
    throw new Error(`fixture binary not found at ${binPath}. Build it once (see the matching test-infra/<fixture>/build.sh)`);
  }
  const binEntry = tarEntry(`bin/${binName}`, readFileSync(binPath));
  const markerEntry = tarEntry('marker', Buffer.from(markerContent), '0100644');
  // random, so the layer keeps its size compressed
  const padEntries = padBytes > 0 ? [tarEntry('pad', crypto.randomBytes(padBytes), '0100644')] : [];
  const eof = Buffer.alloc(1024);
  return zlib.gzipSync(Buffer.concat([binEntry, markerEntry, ...padEntries, ...shippedEntries(files), eof]));
}

// Push the configurable test-app image (entrypoint /bin/test-app). Exit behaviour
// is driven at run time by the app spec's environmentParameters (EXIT_CODE,
// EXIT_AFTER_S, WRITE_PROBE, ...) — see buildSeedableTestApp and
// test-infra/test-app/test-app.c.
//
// `user` sets the image's User ("10000", "10000:10000"), which is what the
// container runs as: an application image that does not run as root, as most
// published ones do not. Unset, the container runs as root.
//
// `padBytes` adds that many bytes to the image's one layer, so a node's pull of
// it takes as long as a suite needs it to under a slowed link (shapeTraffic).
export async function pushTestApp(repo, tag = 'v1', markerContent = 'testapp', { user, padBytes = 0 } = {}) {
  const gzippedLayer = buildBinaryLayerTar(TEST_APP_BIN, 'test-app', markerContent, padBytes);
  const layerDigest = await uploadBlob(repo, gzippedLayer);

  const uncompressedLayer = zlib.gunzipSync(gzippedLayer);
  const diffId = `sha256:${sha256(uncompressedLayer)}`;

  const configObj = {
    architecture: 'amd64',
    os: 'linux',
    config: { Entrypoint: ['/bin/test-app'], ...(user ? { User: String(user) } : {}) },
    rootfs: { type: 'layers', diff_ids: [diffId] },
  };
  const configBuf = Buffer.from(JSON.stringify(configObj));
  const configDigest = await uploadBlob(repo, configBuf);

  const manifest = {
    schemaVersion: 2,
    mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
    config: {
      mediaType: 'application/vnd.docker.container.image.v1+json',
      size: configBuf.length,
      digest: configDigest,
    },
    layers: [{
      mediaType: 'application/vnd.docker.image.rootfs.diff.tar.gzip',
      size: gzippedLayer.length,
      digest: layerDigest,
    }],
  };

  const manifestRes = await registryClient.put(
    `/v2/${repo}/manifests/${tag}`,
    JSON.stringify(manifest),
    {
      headers: { 'Content-Type': 'application/vnd.docker.distribution.manifest.v2+json' },
      validateStatus: (s) => s === 201,
    },
  );

  return manifestRes.headers['docker-content-digest'];
}

// ---------------------------------------------------------------------------
// Mirroring a real published image into the harness registry
// ---------------------------------------------------------------------------

// Every media type a manifest fetch may return. Sent on every request so the
// source registry answers with the index rather than resolving a platform for
// us - the whole point is to copy what is published, not one arch of it.
const MANIFEST_MEDIA_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

// Blobs and manifests are content-addressed and immutable, so a fetched one is
// good forever. The registry container is rebuilt per suite, so the PUSH happens
// every time (local, fast) but only the first fetch on a box pays for the pull.
// One cache per user rather than per clone: every clone and lineage reads the
// same bytes, and each entry is checked against its digest on read.
const IMAGE_CACHE_DIR = join(homedir(), '.cache', 'flux-e2e-images');

const sourceClient = axios.create({
  maxBodyLength: Infinity,
  maxContentLength: Infinity,
  // Raw bytes, never parsed: a digest is over the exact bytes served, so
  // re-serialising a manifest through JSON would change what it hashes to.
  responseType: 'arraybuffer',
  transformResponse: [(data) => data],
});

function digestOf(buf) {
  return `sha256:${sha256(buf)}`;
}

function cachePathFor(digest) {
  const [algo, hex] = digest.split(':');
  return join(IMAGE_CACHE_DIR, algo, hex);
}

async function readCached(digest) {
  try {
    const bytes = await readFile(cachePathFor(digest));
    // A cache entry is trusted only as far as it hashes correctly. A truncated
    // file (an interrupted gate) would otherwise be served forever.
    return digestOf(bytes) === digest ? bytes : null;
  } catch {
    return null;
  }
}

async function writeCached(digest, bytes) {
  const path = cachePathFor(digest);
  mkdirSync(dirname(path), { recursive: true });
  // Written aside and renamed into place, so parallel suites filling the same
  // entry never expose a partial file to each other.
  const staging = `${path}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  await writeFile(staging, bytes);
  await rename(staging, path);
}

// A registry answers an unauthenticated request with the challenge describing
// where to get a token. Following it rather than hardcoding ghcr.io's endpoint
// means the same code mirrors from any compliant registry.
async function tokenFromChallenge(challenge) {
  const params = {};
  for (const part of challenge.replace(/^Bearer\s+/i, '').split(',')) {
    const [key, ...rest] = part.split('=');
    params[key.trim()] = rest.join('=').trim().replace(/^"|"$/g, '');
  }
  const url = new URL(params.realm);
  if (params.service) url.searchParams.set('service', params.service);
  if (params.scope) url.searchParams.set('scope', params.scope);
  const res = await axios.get(url.toString());
  return res.data.token ?? res.data.access_token;
}

async function fetchFromSource(url, accept) {
  const headers = accept ? { Accept: accept } : {};
  const attempt = () => sourceClient.get(url, {
    headers,
    validateStatus: (s) => s === 200 || s === 401,
  });

  let res = await attempt();
  if (res.status === 401) {
    const token = await tokenFromChallenge(res.headers['www-authenticate'] ?? '');
    res = await sourceClient.get(url, {
      headers: { ...headers, Authorization: `Bearer ${token}` },
      validateStatus: (s) => s === 200,
    });
  }
  return { bytes: Buffer.from(res.data), contentType: res.headers['content-type'] };
}

async function fetchByDigest(registry, repo, kind, digest) {
  const cached = await readCached(digest);
  if (cached) return cached;

  const url = `https://${registry}/v2/${repo}/${kind}/${digest}`;
  const { bytes } = await fetchFromSource(url, kind === 'manifests' ? MANIFEST_MEDIA_TYPES : null);

  const actual = digestOf(bytes);
  if (actual !== digest) {
    throw new Error(`${url} served ${actual}, not the requested ${digest}`);
  }
  await writeCached(digest, bytes);
  return bytes;
}

async function blobExists(repo, digest) {
  const res = await registryClient.head(`/v2/${repo}/blobs/${digest}`, {
    validateStatus: (s) => s === 200 || s === 404,
  });
  return res.status === 200;
}

async function putManifest(repo, reference, bytes, mediaType) {
  const res = await registryClient.put(`/v2/${repo}/manifests/${reference}`, bytes, {
    headers: { 'Content-Type': mediaType },
    validateStatus: (s) => s === 201,
  });
  return res.headers['docker-content-digest'];
}

// Depth-first: an index is pushed only once every manifest it names is present,
// because registry:2 validates that each reference resolves at PUT time.
async function mirrorManifest(source, repo, digest) {
  const bytes = await fetchByDigest(source.registry, source.repo, 'manifests', digest);
  const manifest = JSON.parse(bytes.toString());

  for (const entry of manifest.manifests ?? []) {
    // eslint-disable-next-line no-await-in-loop
    await mirrorManifest(source, repo, entry.digest);
  }

  const referenced = [manifest.config, ...(manifest.layers ?? [])].filter(Boolean);
  for (const blob of referenced) {
    // eslint-disable-next-line no-await-in-loop
    if (await blobExists(repo, blob.digest)) continue;
    // eslint-disable-next-line no-await-in-loop
    const blobBytes = await fetchByDigest(source.registry, source.repo, 'blobs', blob.digest);
    // eslint-disable-next-line no-await-in-loop
    const pushed = await uploadBlob(repo, blobBytes);
    if (pushed !== blob.digest) {
      throw new Error(`blob ${blob.digest} pushed as ${pushed}`);
    }
  }

  const pushed = await putManifest(repo, digest, bytes, manifest.mediaType);
  if (pushed !== digest) {
    throw new Error(`manifest ${digest} pushed as ${pushed}`);
  }
  return manifest;
}

/**
 * What a tag points at, at the source.
 *
 * Asked once and then everything is copied by digest: a tag is mutable, and
 * fetching a manifest by tag and its blobs afterwards would let the two disagree
 * if it moved in between.
 *
 * @param {string} registry
 * @param {string} repo
 * @param {string} tag
 * @returns {Promise<string>} the manifest digest
 */
async function resolveTag(registry, repo, tag) {
  const url = `https://${registry}/v2/${repo}/manifests/${tag}`;
  const { bytes } = await fetchFromSource(url, MANIFEST_MEDIA_TYPES);
  const digest = digestOf(bytes);
  await writeCached(digest, bytes);
  return digest;
}

/**
 * Copy a published, digest-pinned image into the harness registry byte for byte.
 *
 * The harness runs a registry per suite on a fresh volume, so every node starts
 * with an empty image store. Left pointing at the public registry, a ten-node
 * env would pull the same image ten times per suite across a whole gate, from a
 * rate-limited anonymous endpoint - so a gate would go red whenever that
 * endpoint had a bad day. Everything else external here is stubbed for the same
 * reason.
 *
 * This is a copy of raw bytes, NOT `docker save` / `docker load`. A manifest
 * digest is taken over the manifest bytes, so preserving them is what keeps the
 * digest production pins resolving here; save/load rebuilds the manifest and
 * the pin stops matching. The registry host becomes the only difference between
 * what the fleet runs and what a node under test runs.
 *
 * Multi-arch indexes are copied whole, attestation manifests included. Those
 * carry `unknown/unknown` platforms and an in-toto payload, and registry:2
 * accepts them - which matters because an index digest covers every entry, so
 * dropping one would change it.
 *
 * @param {string} reference A digest-pinned reference, `host/repo@sha256:...`.
 * @param {string} [repo] Destination repository. Defaults to the source's.
 * @returns {Promise<string>} The same image addressed in the harness registry.
 */
export async function mirrorImage(reference, repo = null, { digest: knownDigest = null } = {}) {
  const pinned = /^([^/]+)\/(.+)@(sha256:[0-9a-f]{64})$/.exec(reference);
  const tagged = /^([^/]+)\/([^:]+):([\w][\w.-]*)$/.exec(reference);
  if (!pinned && !tagged) {
    throw new Error(`mirrorImage needs host/repo@sha256:... or host/repo:tag, got '${reference}'`);
  }

  const [, registry, sourceRepo, pointer] = pinned ?? tagged;
  const destRepo = repo ?? sourceRepo;

  // A tag is resolved at the source and then copied by digest, so the bytes
  // that arrive are the ones the tag named at that moment rather than whatever
  // it names when a blob is fetched later.
  //
  // A CALLER THAT ALREADY KNOWS THE DIGEST HANDS IT OVER, and that is the only
  // request here no cache can answer: everything else is addressed by digest and
  // served from the local store once a box has seen it. Left to the network, a
  // suite reaches the public registry to be told a constant, unretried, and a
  // dropped connection takes the suite with it.
  //
  // Nothing is taken on trust for it. fetchByDigest refuses bytes that do not hash
  // to the digest asked for, so a wrong one fails rather than mirroring the wrong
  // image; what is given up is noticing that the TAG has since moved, which is a
  // fact about the pin and belongs to whoever changes it.
  const digest = pinned ? pointer : (knownDigest ?? await resolveTag(registry, sourceRepo, pointer));

  const manifest = await mirrorManifest({ registry, repo: sourceRepo }, destRepo, digest);

  if (tagged) {
    // Pushed under the tag as well, because that is what the nodes ask for.
    await putManifest(destRepo, pointer, await fetchByDigest(registry, sourceRepo, 'manifests', digest), manifest.mediaType);
    return `${REGISTRY_REPO_HOST}/${destRepo}:${pointer}`;
  }

  return `${REGISTRY_REPO_HOST}/${destRepo}@${digest}`;
}

const EXECUTOR_PIN_FILE = join(__dirname, '..', '..', '..', 'ZelBack', 'config', 'volumeToolsImage.json');

/**
 * What the app pins, read from the app.
 *
 * Its own file rather than the config that spreads it, so this reads a value
 * instead of matching one out of source. Scraping the config coupled the runner
 * to how a pin is written down: changing its shape - a digest to a tag - broke
 * the harness rather than the thing under test. It cannot require the config
 * either, which reads the gitignored config/userconfig.js.
 *
 * @returns {{image: string, imageIds: Object<string, string>}}
 */
function publishedExecutorPin() {
  return JSON.parse(readFileSync(EXECUTOR_PIN_FILE, 'utf8'));
}

/**
 * Where the nodes should look for the executor image, without fetching anything.
 *
 * Separate from the copy because of the order the two are needed in: the
 * reference has to be known at createTestEnv time, to go into the config the
 * nodes boot with, and the copy cannot happen until after it, because the
 * registry being copied INTO is one of the containers createTestEnv starts.
 * Deriving the reference needs no registry at all - it is the published one with
 * the host swapped - so only the copy has to wait.
 *
 * Feed it to createTestEnv as
 *
 *   configOverrides: { fluxapps: { volumeOperations: { image } } }
 *
 * which is test-infra config only - no production code bends for the tests.
 *
 * @returns {string} the app's pinned image, addressed in the harness registry
 */
export function executorImageReference() {
  const { image } = publishedExecutorPin();
  return `${REGISTRY_REPO_HOST}/${image.slice(image.indexOf('/') + 1)}`;
}

/**
 * The image ids the app requires, whatever registry serves the image.
 *
 * A mirror copies manifest bytes verbatim, so the image's own config digest -
 * which is the id - is the same here as in production. Nothing about serving it
 * from the harness registry changes what a node checks.
 *
 * @returns {Object<string, string>} architecture to image id
 */
export function executorImageIds() {
  return publishedExecutorPin().imageIds;
}

/**
 * Every identifier the app will accept the image under.
 *
 * Docker files an image under this architecture's config digest on the classic
 * store and under the index digest on the containerd one, so which of them a
 * node answers to is a property of its daemon rather than of the image. A test
 * that probes for only one of them asks a question the node may be unable to
 * answer about an image it is holding perfectly well.
 *
 * @param {string} architecture - as docker reports it, e.g. amd64
 * @returns {Array<string>}
 */
export function executorAcceptedIds(architecture) {
  const { imageIds, indexId } = publishedExecutorPin();
  return [imageIds && imageIds[architecture], indexId].filter(Boolean);
}

/**
 * Puts the file operation image on a node, as one that has made a file operation has it. A node
 * fetches the image for its first operation, which waits for it for seconds only: a shrink that
 * comes before the image is made in place, and not by a copy.
 * @param {object} container The node's container.
 */
export async function holdExecutorImage(container) {
  const image = executorImageReference();
  const pulled = await execInContainer(container, `docker pull -q ${image} && docker image inspect ${image} >/dev/null`);
  if (pulled.exitCode !== 0) throw new Error(`holdExecutorImage: ${image} is not on the node: ${pulled.output}`);
}

/**
 * The executor image under the registry's second name, which has an address of its own: a node
 * configured with it fetches the image and nothing else from there, so its fetch can be held or
 * refused with every other pull of the node's working.
 * @returns {string}
 */
export function executorImageReferenceApart() {
  return executorImageReference().replace(REGISTRY_REPO_HOST, REGISTRY_FAULTS_HOST);
}

const apartRule = (verdict) => `OUTPUT -p tcp -d $(getent hosts ${REGISTRY_FAULTS_ALIAS} | awk '{print $1}') --dport 5000 -j ${verdict}`;

/**
 * Keeps a node from the registry's second name until openRegistryApart.
 * @param {object} container The node's container.
 * @param {'DROP'|'REJECT'} verdict DROP: a fetch hangs, and goes on once it is open. REJECT: it fails.
 */
export async function closeRegistryApart(container, verdict) {
  const closed = await execInContainer(container, `iptables -I ${apartRule(verdict)}`);
  if (closed.exitCode !== 0) throw new Error(`closeRegistryApart: ${closed.output}`);
}

/** Opens what closeRegistryApart closed. */
export async function openRegistryApart(container) {
  await execInContainer(container, ['DROP', 'REJECT'].map((verdict) => `while iptables -D ${apartRule(verdict)} 2>/dev/null; do :; done`).join('; '));
}

/**
 * Takes the executor image off a node, under every id a daemon can file it by.
 * @param {object} container The node's container.
 */
export async function forgetExecutorImage(container) {
  const ids = ['amd64', 'arm64'].flatMap(executorAcceptedIds);
  const left = await execInContainer(container, `for i in ${ids.join(' ')}; do docker rmi -f $i >/dev/null 2>&1; docker image inspect $i >/dev/null 2>&1 && echo $i; done; true`);
  if (left.stdout.trim()) throw new Error(`forgetExecutorImage: the node still holds ${left.stdout.trim()}`);
}

/**
 * Copy the executor image the app pins into the harness registry.
 *
 * The digest is read out of the app's own config rather than repeated here, so
 * it lives in exactly one place and rebuilding the image cannot leave the
 * harness testing a different one than the fleet runs.
 *
 * Call it from a suite's `before`, AFTER createTestEnv and before the first
 * operation - not from createTestEnv itself, because the sixty-odd suites that
 * never run a file operation should not pay for the copy. Nothing pulls the
 * image during a fleet boot or an app install; only a file operation does.
 *
 * @returns {Promise<string>} the harness reference, matching executorImageReference
 */
export async function mirrorExecutorImage() {
  // The pin carries the index digest the tag resolves to, so the mirror is told it
  // rather than asking the public registry for it once per suite. A pin without one
  // still resolves over the network.
  const pin = publishedExecutorPin();
  return mirrorImage(pin.image, null, { digest: pin.indexId ?? null });
}

// Push a static-busybox image (entrypoint sleeps so the container stays up), for
// an app container a suite needs tools inside: file inspection, network probes.
// The freestanding pause/test-app images have neither. `entrypoint` replaces the
// sleep, for an app FluxOS installs that must do something of its own, since an
// app spec cannot set one.
//
// `files` (path in the image, no leading slash -> content) are what the image ships
// beside its binary, root's as an image's files are, and `user` is the account its
// container runs as ('1000:1000'): an image as apps on the network have them, with
// content where a volume is mounted and a process that is not root.
export async function pushBusybox(repo, tag = 'v1', markerContent = 'busybox', {
  entrypoint = ['/bin/busybox', 'sleep', '2147483647'], files = {}, user = null,
} = {}) {
  const gzippedLayer = buildBinaryLayerTar(BUSYBOX_BIN, 'busybox', markerContent, 0, files);
  const layerDigest = await uploadBlob(repo, gzippedLayer);

  const uncompressedLayer = zlib.gunzipSync(gzippedLayer);
  const diffId = `sha256:${sha256(uncompressedLayer)}`;

  const configObj = {
    architecture: 'amd64',
    os: 'linux',
    config: { Entrypoint: entrypoint, ...(user ? { User: user } : {}) },
    rootfs: { type: 'layers', diff_ids: [diffId] },
  };
  const configBuf = Buffer.from(JSON.stringify(configObj));
  const configDigest = await uploadBlob(repo, configBuf);

  const manifest = {
    schemaVersion: 2,
    mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
    config: {
      mediaType: 'application/vnd.docker.container.image.v1+json',
      size: configBuf.length,
      digest: configDigest,
    },
    layers: [{
      mediaType: 'application/vnd.docker.image.rootfs.diff.tar.gzip',
      size: gzippedLayer.length,
      digest: layerDigest,
    }],
  };

  const manifestRes = await registryClient.put(
    `/v2/${repo}/manifests/${tag}`,
    JSON.stringify(manifest),
    {
      headers: { 'Content-Type': 'application/vnd.docker.distribution.manifest.v2+json' },
      validateStatus: (s) => s === 201,
    },
  );

  return manifestRes.headers['docker-content-digest'];
}

const OCI_INDEX = 'application/vnd.oci.image.index.v1+json';

// The image a tag names, published again under a new digest: an OCI index around
// the platform manifests the tag names now, with a creation annotation of its own,
// as a registry holds an image re-pushed under a fresh index. Config and layers
// are the ones already there, so it is the same image. Returns the index digest.
export async function republishImage(repo, tag) {
  const current = await registryClient.get(`/v2/${repo}/manifests/${tag}`, {
    headers: { Accept: MANIFEST_MEDIA_TYPES },
    responseType: 'arraybuffer',
    validateStatus: (s) => s === 200,
  });
  const bytes = Buffer.from(current.data);
  const named = JSON.parse(bytes.toString('utf8'));
  const manifests = Array.isArray(named.manifests)
    ? named.manifests
    : [{
      mediaType: named.mediaType,
      digest: current.headers['docker-content-digest'],
      size: bytes.length,
      platform: { architecture: 'amd64', os: 'linux' },
    }];
  const index = {
    schemaVersion: 2,
    mediaType: OCI_INDEX,
    manifests,
    annotations: { 'org.opencontainers.image.created': `${new Date().toISOString()}-${crypto.randomBytes(4).toString('hex')}` },
  };
  const put = await registryClient.put(`/v2/${repo}/manifests/${tag}`, JSON.stringify(index), {
    headers: { 'Content-Type': OCI_INDEX },
    validateStatus: (s) => s === 201,
  });
  return put.headers['docker-content-digest'];
}

export async function pushUpdatedImage(repo, tag) {
  const marker = `updated-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
  return pushImage(repo, tag, marker);
}

export async function pushBrokenImage(repo, tag) {
  const gzippedLayer = buildLayerTar('broken');
  const layerDigest = await uploadBlob(repo, gzippedLayer);

  const uncompressedLayer = zlib.gunzipSync(gzippedLayer);
  const diffId = `sha256:${sha256(uncompressedLayer)}`;

  const configObj = {
    architecture: 'amd64',
    os: 'linux',
    config: { Entrypoint: ['/nonexistent'] },
    rootfs: { type: 'layers', diff_ids: [diffId] },
  };
  const configBuf = Buffer.from(JSON.stringify(configObj));
  const configDigest = await uploadBlob(repo, configBuf);

  const manifest = {
    schemaVersion: 2,
    mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
    config: {
      mediaType: 'application/vnd.docker.container.image.v1+json',
      size: configBuf.length,
      digest: configDigest,
    },
    layers: [{
      mediaType: 'application/vnd.docker.image.rootfs.diff.tar.gzip',
      size: gzippedLayer.length,
      digest: layerDigest,
    }],
  };

  const manifestRes = await registryClient.put(
    `/v2/${repo}/manifests/${tag}`,
    JSON.stringify(manifest),
    {
      headers: { 'Content-Type': 'application/vnd.docker.distribution.manifest.v2+json' },
      validateStatus: (s) => s === 201,
    },
  );

  return manifestRes.headers['docker-content-digest'];
}

/**
 * Has one node refused by the registry: each connection it opens is reset, so a pull
 * fails at once. Every other node's go through.
 * @param {object} container node container
 * @returns {Promise<function(): Promise<void>>} Lets it reach the registry again.
 */
export async function refuseRegistry(container) {
  const resolved = await execInContainer(container, `getent hosts ${REGISTRY_ALIAS}`);
  const [ip] = resolved.output.trim().split(/\s+/);
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) throw new Error(`refuseRegistry: ${REGISTRY_ALIAS} did not resolve on the node: ${resolved.output}`);
  const rule = async (action) => {
    const r = await execInContainer(container, `iptables ${action} OUTPUT -p tcp -d ${ip} --dport ${REGISTRY_PORT} -j REJECT --reject-with tcp-reset`);
    if (r.exitCode !== 0) throw new Error(`refuseRegistry: iptables ${action}: ${r.output}`);
  };
  await rule('-I');
  return () => rule('-D');
}
