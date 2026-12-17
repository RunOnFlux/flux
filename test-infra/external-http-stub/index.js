const zlib = require('zlib');
const dgram = require('dgram');
const net = require('net');
const fs = require('fs');
const crypto = require('crypto');
const https = require('https');
const express = require('express');
const {
  PINNED_PUBLIC_HEX, SECONDARY_PUBLIC_HEX, ROGUE_PUBLIC_HEX, signBundle,
} = require('./policy-signing');

const PORT = parseInt(process.env.STUB_PORT || '3000', 10);
const CONTROL_PORT = parseInt(process.env.CONTROL_PORT || '3001', 10);
const STORAGE_PORT = parseInt(process.env.STORAGE_PORT || '443', 10);
const STORAGE_TLS_DIR = process.env.STORAGE_TLS_DIR || '/certs';
// The fleet's registry again, under its own name: every request is passed to the
// registry, except one a suite has set a fault for.
const REGISTRY_FAULTS_PORT = parseInt(process.env.REGISTRY_FAULTS_PORT || '5000', 10);
const REGISTRY_ORIGIN = process.env.REGISTRY_ORIGIN || 'https://fluxregistry:5000';

// The harness fleets live in 25.192.0.0/10 (runner/framework/subnet-config.js).
const HARNESS_NET_START = (25 * 2 ** 24) + (192 * 2 ** 16);
const HARNESS_NET_END = HARNESS_NET_START + (64 * 2 ** 16) - 1;

const GEO_MAGIC = 'FLXGEO';
const GEO_FORMAT = 2;

// The FluxOS store refuses any baseline below its truncation floor - a
// fleet-integrity constant, deliberately not configurable. The harness
// artifact therefore ships at real scale: this many one-address filler rows
// in space no harness fleet touches (16.0.0.0 up), alternating between two
// filler organisations so no reader could collapse them, ahead of the fleet
// rows. Only the binary artifact is padded; the format-1 JSON reader has no
// floor, and thirty megabytes of JSON per fetch would buy nothing.
const GEO_FILLER_ROWS = 1500000;
const GEO_FILLER_START = 16 * 2 ** 24;
const GEO_FILLER_END = GEO_FILLER_START + GEO_FILLER_ROWS - 1;
const GEO_FILLER_ORGS = ['harness:filler-0', 'harness:filler-1'];
// The class codes the artifact carries, and the only two a reader knows. Named
// here so a suite says 'residential' and the wire value stays the publisher's
// business - fluxos-network-policy's scripts/orgclasses.js is the definition.
const NETWORK_CLASS_CODES = { residential: 1, hosting: 2 };

// The artifact's country and region vocabularies, index-aligned: regions[k] is
// a region OF countries[k]. The split gives organisation k country k, so the
// region it may carry is the one belonging to that same country - a row whose
// region contradicts its country would describe a geography no real build
// publishes.
const GEO_COUNTRIES = ['DE', 'FR', 'NL', 'FI', 'BH'];
const GEO_REGIONS = ['DE-HE', 'FR-IDF', 'NL-NH', 'FI-18', 'BH-13'];
// The region-name vocabulary a real build publishes alongside the codes, keyed
// '<CC>|<name>'. An app may name its region the way ip-api does rather than by
// code, and this is what lets a node answer such an entry at region granularity
// instead of falling back to the whole country. Index-aligned with the two
// tables above: GEO_REGION_NAMES[k] names GEO_REGIONS[k] in GEO_COUNTRIES[k].
const GEO_REGION_NAMES = ['Hesse', 'Ile-de-France', 'North Holland', 'Uusimaa', 'Capital'];

let fillerBytesCache = null;

/**
 * The filler section's row bytes, identical for every artifact: encoded once,
 * reused on every regeneration. Filler org indices are 0 and 1 - the two
 * filler organisations lead the combined orgs table, so these bytes never
 * depend on the fleet split being served.
 * @returns {Buffer}
 */
function fillerBytes() {
  if (fillerBytesCache) return fillerBytesCache;
  const bytes = [];
  for (let i = 0; i < GEO_FILLER_ROWS; i += 1) {
    writeVarint(bytes, i === 0 ? GEO_FILLER_START : 0); // gap (prevEnd starts at -1)
    writeVarint(bytes, 0); // single-address row
    writeVarint(bytes, (i % 2) + 1); // filler org index + 1
    writeVarint(bytes, 1); // countries[0]
    writeVarint(bytes, 0); // no region
  }
  fillerBytesCache = Buffer.from(bytes);
  return fillerBytesCache;
}

let lastGenerated = 0;

/**
 * A distinct ISO timestamp for every regeneration. Nodes key their cached
 * per-node locations on the table's `generated` and invalidate them when it
 * changes, so two artifacts published in the same millisecond must still
 * differ or the second split is never seen.
 * @returns {string} ISO timestamp
 */
function nextGenerated() {
  lastGenerated = Math.max(Date.now(), lastGenerated + 1);
  return new Date(lastGenerated).toISOString();
}

/**
 * Which region each organisation's addresses carry.
 *
 * Organisation k takes GEO_REGIONS[k % GEO_REGIONS.length] - the region of the
 * country the split already gives it - EXCEPT the last organisation, which
 * carries none. A regioned fleet therefore holds both nodes whose region the
 * table proves and nodes whose region it does not carry, which is what the
 * region-pin semantics need on both sides: a pin is satisfied only by a proven
 * region, and a region deny catches only a proven region.
 *
 * Without regions every organisation carries none, which is the artifact every
 * other suite sees.
 * @param {number} domains How many organisations the fleet is split across
 * @param {boolean} withRegions Whether to assign regions at all
 * @returns {{table: string[], assigned: object, unassigned: string[]}}
 */
function regionAssignment(domains, withRegions) {
  const orgCount = Math.max(domains, 1);
  const assigned = {};
  for (let org = 0; org < orgCount; org += 1) {
    assigned[org] = withRegions && org !== orgCount - 1
      ? GEO_REGIONS[org % GEO_REGIONS.length]
      : null;
  }
  const taken = new Set(Object.values(assigned).filter((region) => region !== null));
  return {
    table: [...GEO_REGIONS],
    assigned,
    // regions the vocabulary publishes that no address in this artifact claims
    unassigned: GEO_REGIONS.filter((region) => !taken.has(region)),
    // the name each published region also answers to, so a suite can pin with
    // the vocabulary an app actually carries rather than the code
    names: Object.fromEntries(GEO_REGIONS.map((code, k) => [code, GEO_REGION_NAMES[k]])),
  };
}

/**
 * An iplocation artifact for the harness range. The same rows feed both served
 * representations: this object is what /iplocation.json serves, and
 * encodeGeoTable turns it into the format-2 /iplocation.bin.gz.
 *
 * `domains: 1` (the default) puts the whole fleet in one organisation, which
 * is the single-fault-domain posture the tableless fallback produced - suites
 * written against that keep their meaning while now exercising the real table
 * reader rather than skipping it.
 *
 * `domains: n` with a `subnet` (`25.196.0`) assigns that /24's addresses to n
 * organisations ROUND-ROBIN, one range per address. The harness gives its
 * nodes consecutive addresses from .10, so anything coarser than per-address
 * puts the whole fleet in one bucket; interleaving is what actually splits it.
 * Everything outside that /24 stays in one organisation, so the artifact is a
 * few hundred ranges rather than a hundred thousand.
 *
 * `withRegions` additionally gives every row the region its organisation
 * carries (see regionAssignment), as the optional fifth row element. Without
 * it the rows stay four elements long and no row claims a region, so both
 * representations are byte-identical to what a caller that never asks for
 * regions has always been served.
 *
 * `networkClasses` says which of the organisations run access networks and
 * which sell hosting - `{ 0: 'residential', 1: 'hosting' }` keyed by
 * organisation INDEX, since that is what a caller controls. Omitted, the
 * artifact carries an EMPTY orgClasses section - which is what a real build
 * carrying no verdicts publishes, and what every suite that does not care about
 * classification should see: an organisation with no verdict is one nothing
 * enforces against.
 * @param {number} domains How many organisations to split across
 * @param {string} [subnet] Dotted /24 prefix to split, e.g. '25.196.0'
 * @param {boolean} [withRegions] Whether rows carry a region
 * `countryByIp` places single addresses in another country - `{ '25.193.0.11':
 * 'FR' }` - over whatever the rows above say, keeping each address's
 * organisation. It is how a suite moves ONE node, chosen after the fleet is up,
 * without moving its neighbours.
 * @param {object} [networkClasses] Organisation index -> 'residential'|'hosting'
 * @param {object} [countryByIp] Dotted IPv4 address -> one of GEO_COUNTRIES
 * @returns {object} artifact in format 1
 */
function buildIpLocationArtifact(domains, subnet, withRegions = false, networkClasses = null, countryByIp = null) {
  const orgs = Array.from({ length: Math.max(domains, 1) }, (unused, i) => `harness:org-${i}`);
  const countries = GEO_COUNTRIES;
  const { assigned } = regionAssignment(domains, withRegions);
  // a row is [start, end, orgIdx, ccIdx] and, once regions are asked for,
  // [start, end, orgIdx, ccIdx, regionIdx] with null for "no region"
  const row = (start, end, org, cc) => (withRegions
    ? [start, end, org, cc, assigned[org] === null ? null : GEO_REGIONS.indexOf(assigned[org])]
    : [start, end, org, cc]);
  const v4 = [];
  if (domains <= 1 || !subnet) {
    v4.push(row(HARNESS_NET_START, HARNESS_NET_END, 0, 0));
  } else {
    const [a, b, c] = subnet.split('.').map(Number);
    const base = (a * 2 ** 24) + (b * 2 ** 16) + (c * 2 ** 8);
    if (base > HARNESS_NET_START) v4.push(row(HARNESS_NET_START, base - 1, 0, 0));
    for (let octet = 0; octet < 256; octet += 1) {
      const org = octet % domains;
      v4.push(row(base + octet, base + octet, org, org % countries.length));
    }
    if (base + 255 < HARNESS_NET_END) v4.push(row(base + 256, HARNESS_NET_END, 0, 0));
  }
  Object.entries(countryByIp ?? {}).forEach(([ip, cc]) => {
    const address = ip.split('.').map(Number).reduce((acc, octet) => (acc * 256) + octet, 0);
    const index = v4.findIndex(([start, end]) => start <= address && address <= end);
    if (index < 0) return;
    const [start, end, org] = v4[index];
    const pieces = [];
    if (start < address) pieces.push(row(start, address - 1, org, v4[index][3]));
    pieces.push(row(address, address, org, countries.indexOf(cc)));
    if (address < end) pieces.push(row(address + 1, end, org, v4[index][3]));
    v4.splice(index, 1, ...pieces);
  });
  return {
    format: 1,
    generated: nextGenerated(),
    sources: { harness: 'stub' },
    countries,
    continents: {
      DE: 'EU', FR: 'EU', NL: 'EU', FI: 'EU', BH: 'AS',
    },
    orgs,
    // the vocabulary a real build publishes; which of them any row claims is
    // regionAssignment's business
    regions: GEO_REGIONS,
    regionNames: Object.fromEntries(
      GEO_REGIONS.map((code, k) => [`${GEO_COUNTRIES[k]}|${GEO_REGION_NAMES[k]}`, code]),
    ),
    // Keyed by organisation TOKEN, which is what the header carries and what a
    // reader looks up - the caller names an index because that is what it
    // controls, and the two are joined here rather than in the suite.
    ...(networkClasses ? {
      orgClasses: Object.fromEntries(
        Object.entries(networkClasses)
          .filter(([index]) => orgs[Number(index)])
          .map(([index, klass]) => [orgs[Number(index)], NETWORK_CLASS_CODES[klass]]),
      ),
    } : {}),
    v4,
    v6: [],
  };
}

/**
 * Append one unsigned LEB128 varint. Plain arithmetic rather than shifts:
 * range bounds run past 2^31 (every address from 128.0.0.0), which the signed
 * 32-bit shift operators cannot carry.
 * @param {number[]} bytes Output byte list, appended in place
 * @param {number} value Non-negative integer
 */
function writeVarint(bytes, value) {
  let remaining = value;
  while (remaining >= 0x80) {
    bytes.push((remaining % 0x80) + 0x80);
    remaining = Math.floor(remaining / 0x80);
  }
  bytes.push(remaining);
}

/**
 * Encode a format-1 artifact as the format-2 wire artifact iplocation.bin.gz.
 *
 * Layout, little-endian, gzipped whole: magic FLXGEO, version byte 2, u32
 * header length, the UTF-8 JSON header, u32 row count, then five unsigned
 * LEB128 varints per row - gap (start - previousEnd - 1, previousEnd starting
 * at -1), len (end - start), then org, country and region as their table index
 * PLUS ONE, with 0 meaning "none".
 *
 * Throws on anything a strict reader rejects, so the stub cannot publish bytes
 * it presents as well-formed and are not - with one deliberate exception,
 * `pad: false`. The padded artifact is the one every suite wants: it meets the
 * reader's truncation floor (>= 1,500,000 rows), which is a fleet-integrity
 * invariant rather than a knob. `pad: false` drops the filler section and
 * publishes the fleet rows alone - a structurally valid artifact whose row
 * count is a few hundred, i.e. FLOOR BAIT BY DESIGN, and the only way a
 * harness fleet can exercise the floor at all. Everything else about the two
 * encodings is identical, header included: the filler organisations still lead
 * the orgs table, so fleet row indices do not move and the padded encoding is
 * byte-identical to what a caller that never passes `pad` has always been served.
 * @param {object} artifact Format-1 artifact
 * @param {{pad?: boolean}} [options] pad: false omits the filler rows
 * @returns {Buffer} gzipped format-2 bytes
 */
function encodeGeoTable(artifact, { pad = true } = {}) {
  const { countries, orgs, v4 } = artifact;
  const regions = artifact.regions ?? [];
  const header = Buffer.from(JSON.stringify({
    generated: artifact.generated,
    sources: artifact.sources,
    countries,
    continents: artifact.continents,
    // the two filler organisations lead, so fleet org indices shift by two
    // in the wire artifact - and by nothing anywhere else
    orgs: [...GEO_FILLER_ORGS, ...orgs],
    regions,
    // omitted when the artifact carries no regions, so a suite can publish the
    // pre-vocabulary artifact a node held before the section existed
    ...(regions.length ? { regionNames: artifact.regionNames ?? {} } : {}),
    // omitted when nothing is classified, for the same reason: a build carrying
    // no verdicts is a state the reader already handles, and it must stay
    // distinguishable from one that carries them
    // ALWAYS emitted, including as {}, because that is what the real builder
    // does. Omitting it when empty meant the stub covered a shape production
    // never produces, and did not cover the one production produces when the
    // ledger classifies nothing - the shape every node saw the day the section
    // shipped.
    orgClasses: artifact.orgClasses ?? {},
  }), 'utf8');
  const preamble = Buffer.alloc(GEO_MAGIC.length + 1 + 4);
  preamble.write(GEO_MAGIC, 0, 'ascii');
  preamble.writeUInt8(GEO_FORMAT, GEO_MAGIC.length);
  preamble.writeUInt32LE(header.length, GEO_MAGIC.length + 1);
  const rowCount = Buffer.alloc(4);
  rowCount.writeUInt32LE((pad ? GEO_FILLER_ROWS : 0) + v4.length, 0);
  const rows = [];
  let previousEnd = pad ? GEO_FILLER_END : -1;
  v4.forEach(([start, end, org, cc, region], i) => {
    if (!Number.isInteger(start) || !Number.isInteger(end) || end < start || start <= previousEnd) {
      throw new Error(`row ${i}: bounds unsorted, overlapping, below the rows already written or not integers`);
    }
    const indexes = [org === null || org === undefined ? 0 : org + 1 + GEO_FILLER_ORGS.length, (cc ?? -1) + 1, (region ?? -1) + 1];
    const limits = [orgs.length + GEO_FILLER_ORGS.length, countries.length, regions.length];
    indexes.forEach((index, column) => {
      if (!Number.isInteger(index) || index < 0 || index > limits[column]) {
        throw new Error(`row ${i}: index out of table bounds`);
      }
    });
    writeVarint(rows, start - previousEnd - 1);
    writeVarint(rows, end - start);
    indexes.forEach((index) => writeVarint(rows, index));
    previousEnd = end;
  });
  const sections = [preamble, header, rowCount];
  if (pad) sections.push(fillerBytes());
  sections.push(Buffer.from(rows));
  return zlib.gzipSync(Buffer.concat(sections));
}

/**
 * The wire artifact for whatever is being served, and the row count its header
 * claims. A caller-supplied malformed artifact (the reject-and-keep suites) has
 * no valid format-2 encoding, so the binary route serves its gzipped JSON:
 * bytes that fetch cleanly and fail the reader exactly like their JSON
 * counterpart - and no row count, because those bytes carry none.
 * @param {object|null} artifact Format-1 artifact, or null for no artifact
 * @param {{pad?: boolean}} [options] pad: false omits the filler rows
 * @returns {{bytes: Buffer|null, rowCount: number|null}}
 */
function encodeIpLocationBinary(artifact, { pad = true } = {}) {
  if (!artifact) return { bytes: null, rowCount: null };
  try {
    return {
      bytes: encodeGeoTable(artifact, { pad }),
      rowCount: (pad ? GEO_FILLER_ROWS : 0) + artifact.v4.length,
    };
  } catch {
    return { bytes: zlib.gzipSync(Buffer.from(JSON.stringify(artifact), 'utf8')), rowCount: null };
  }
}

/**
 * Fetch counters for one artifact route, from zero. Both representations are
 * counted separately: the two node lineages sharing this stub fetch different
 * ones, and a suite asserting "this node did not download the artifact again"
 * must not have its answer moved by the other route.
 * @returns {{total: number, ok: number, notModified: number, missing: number}}
 */
function newRouteCounters() {
  // byClient answers the question the totals cannot: these are one fleet's requests to one
  // stub, so "did anyone fetch" and "did THIS node fetch" are different questions and only
  // the first was askable. A suite asserting what one node did about an artifact was
  // reading a number every node writes to, and another node's entirely correct request -
  // for an artifact the bundle IT held still named - failed the assertion.
  return {
    total: 0, ok: 0, notModified: 0, missing: 0, byClient: {},
  };
}

/**
 * The fleet address a request came from, as a suite names its nodes.
 *
 * Express reports IPv4 over a dual-stack socket as ::ffff:a.b.c.d, and a suite asks with the
 * address subnet-config gave it - so the mapped form is stripped rather than left to every
 * caller to remember.
 * @param {object} req
 * @returns {string}
 */
function clientAddress(req) {
  const raw = req.socket?.remoteAddress ?? req.ip ?? '';
  return String(raw).replace(/^::ffff:/, '');
}

const IPLOCATION_JSON_ROUTE = '/iplocation.json';
const IPLOCATION_BINARY_ROUTE = '/iplocation.bin.gz';
// the same artifact as the bundle names it: a file name, not a path
const IPLOCATION_BINARY_FILE = 'iplocation.bin.gz';
// The signed bundle, at the root of what config.policy.signedBaseUrl names.
const POLICY_SIGNED_ROUTE = '/policy-signed.json';

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

// The apt repository copied out of the node image at build time, served to the fleet
// so a legacy node installs its packages from here instead of from the internet. It is
// the same tree the image seeded itself from, so a node that purges and reinstalls gets
// the file it started with.
const APT_REPO_DIR = '/repo';

/**
 * The syncthing version the node image ships, recorded by the repository build.
 * Absent only if the stub image was built against a node image without one, which is
 * a build-ordering fault worth failing loudly on rather than papering over with a
 * default that would quietly make the minimum-version check meaningless.
 */
function imageSyncthingVersion() {
  const recorded = fs.readFileSync(`${APT_REPO_DIR}/syncthing.version`, 'utf8').trim();
  if (!recorded) throw new Error(`${APT_REPO_DIR}/syncthing.version is empty`);
  return recorded;
}

const state = {
  // Nodes behind a UPnP gateway, by fleet address: the external address it reports (the
  // node's own when null), how many mappings its table holds (no limit when null), its port
  // mappings, and every action the node sent it.
  upnpGateways: {},
  // Fleet addresses whose router has UPnP off: it serves no device description.
  upnpGatewaysOff: {},
  // Bytes served INSTEAD of the signed artifact, under the signed artifact's own name. A
  // mirror or CDN answering correctly-named requests with the wrong content, which is the
  // one attack a content-addressed name cannot prevent on its own - only the digest check
  // at the consumer can. null means serve the real thing.
  ipLocationTampered: null,
  blocklist: [],
  blockedRepositories: [],
  vettedRepositories: [],
  tamperingBlocklist: [],
  // node pubkey -> [owner address]. Empty is a FACT the node acts on: it means nobody is an
  // enterprise node, which is what every suite that is not about enterprise placement wants.
  // Absent would be a different thing entirely - see the policy block below.
  enterpriseNodes: {},
  // Whether a port closed over UDP counts toward the availability check's DOS. null is
  // the document absent from the published bundle, which is the default.
  udpPortDos: null,
  // Whether the pre-install refusal over UDP is off. null is the document absent.
  udpInstallRefusalOff: null,
  // The unpaid-message allowances and submitter ranges. null is the document absent, so a
  // node uses its release defaults.
  unpaidAllowances: null,
  // Whether a node running in a container is held out of service. null is the document
  // absent, which is the default: every harness node runs in a container.
  containerDos: null,
  latestRelease: { tag_name: 'v0.0.0', name: 'stub-release' },
  geolocation: {},
  // The syncthing the node image ships, read from the repository the image was built
  // with rather than restated here. Serving the version the fleet already has is what
  // makes the boot-time check a no-op; a suite that wants the upgrade path raises this
  // instead of reaching syncthing's own service. A restated version goes stale silently:
  // it moves whenever the image is rebuilt, and a minimum every node exceeds asserts
  // nothing at all.
  moduleMinimumVersions: { syncthing: imageSyncthingVersion(), docker: '26.1.2' },
  marketplaceApps: [],
  // Fixed rates, so a price assertion is arithmetic rather than a bet on the market.
  // usdPerBtc * btcPerFlux is what the caller multiplies out, and it must equal usdPerFlux
  // so the coingecko fallback cannot change an answer.
  usdPerBtc: 100000,
  btcPerFlux: 0.000002,
  usdPerFlux: 0.2,
  // published below; null in either representation serves a 404, which leaves
  // nodes tableless on the /16 arithmetic
  ipLocation: null,
  ipLocationBinary: null,
  ipLocationVersion: 0,
  // the row count the served binary's header claims; null when the served bytes
  // are not a format-2 artifact at all
  ipLocationRowCount: null,
  // per-route fetch counters SINCE THE CURRENT ARTIFACT WAS PUBLISHED. A
  // publication is the only thing that resets them, so a suite reads them as
  // "what the fleet did about THIS artifact": which nodes downloaded it (ok),
  // which found their copy current (notModified) and which found none at all
  // (missing, a 404). The lifecycle suites assert against these rather than
  // inferring a refetch from a node's own logs.
  ipLocationFetches: {
    [IPLOCATION_JSON_ROUTE]: newRouteCounters(),
    [IPLOCATION_BINARY_ROUTE]: newRouteCounters(),
  },
  // --- the signed policy bundle ---
  //
  // This is the `signed` branch of fluxos-network-policy: the same documents served above,
  // bundled under one signature with a sequence number. It is what a node actually reads --
  // nothing fetches the plain documents any more - so it is published from the moment the
  // stub starts. A fleet whose stub served no bundle would have no policy at all, and a node
  // with no policy installs nothing: globalState.policyReady is shut and the spawner returns
  // before it considers a single app. That is not a policy suite failing, it is EVERY app
  // suite failing, so the default here has to be a good bundle.
  policySeq: 1,
  // Which key signs. 'pinned' and 'secondary' are both in the fleet's config - the second
  // is what a key rotation moves to, and pinning a key nothing has ever verified against
  // proves nothing. 'rogue' is a valid signature from a signer the fleet does not trust,
  // which is the only way to tell a refusal-to-TRUST from a refusal-to-parse.
  policySigner: 'pinned',
  // false serves 503 - the published source is reachable and not answering, which is the
  // shape a node must survive by restoring what it already verified.
  policyAvailable: true,
  // Exact bytes to serve instead of a signed bundle, for the cases that are not a bundle at
  // all: not JSON, or JSON that is not { payload_b64, sig_b64 }. Null means sign normally.
  policyBodyOverride: null,
  // the signed bytes, rebuilt by resignPolicy whenever a document or a knob above changes
  policyBundle: null,
  // Counted like the artifact routes, and for the same reason: a suite proving a node took
  // its policy from a PEER has to show the backstop was not asked, and the only side of that
  // it controls is this one.
  policyFetches: { total: 0, ok: 0, unavailable: 0 },
};

/**
 * Count one artifact fetch.
 * @param {string} route Which representation was fetched
 * @param {'ok'|'notModified'|'missing'} outcome What it was answered with
 * @param {object} req The request, for the node it came from
 */
function countIpLocationFetch(route, outcome, req) {
  const counters = state.ipLocationFetches[route];
  counters.total += 1;
  counters[outcome] += 1;
  const client = clientAddress(req);
  const forClient = counters.byClient[client] ?? { total: 0, ok: 0, notModified: 0, missing: 0 };
  forClient.total += 1;
  forClient[outcome] += 1;
  counters.byClient[client] = forClient;
}

/**
 * Publish one artifact in both representations. Both bodies and the version
 * their etags carry move in a single synchronous step, so no fetch can catch
 * the stub serving a JSON artifact and a binary from different splits.
 * @param {object|null} artifact Format-1 artifact, or null to serve 404s
 * @param {{pad?: boolean}} [options] pad: false publishes the binary without
 *   the filler rows - below the reader's truncation floor by design
 */
function serveIpLocation(artifact, { pad = true } = {}) {
  const { bytes, rowCount } = encodeIpLocationBinary(artifact, { pad });
  state.ipLocation = artifact;
  state.ipLocationBinary = bytes;
  state.ipLocationRowCount = rowCount;
  state.ipLocationVersion += 1;
  // a new artifact is a new question for the fleet: count the answers to it
  state.ipLocationFetches = {
    [IPLOCATION_JSON_ROUTE]: newRouteCounters(),
    [IPLOCATION_BINARY_ROUTE]: newRouteCounters(),
  };
}

serveIpLocation(buildIpLocationArtifact(1));

/**
 * Rebuild and re-sign the policy bundle from the documents the stub currently serves.
 *
 * Called after every change to one of them, so a suite never signs anything itself: it POSTs
 * the blocked list it wants and the fleet is offered a bundle carrying it.
 *
 * The sequence advances on every rebuild. It has to: a node refuses a bundle at or below the
 * one it holds, so a re-signed bundle at the same sequence is indistinguishable from nothing
 * having changed and the fleet would go on running the old documents. A suite that wants a
 * rollback refused sets the sequence backwards deliberately, through the control.
 *
 * @param {{bumpSeq?: boolean}} [options] bumpSeq: false re-signs at the current sequence -
 *   for the suite that changes the SIGNER without changing the content.
 */
function resignPolicy({ bumpSeq = true } = {}) {
  if (bumpSeq) state.policySeq += 1;
  const payload = {
    seq: state.policySeq,
    issued_at: new Date().toISOString(),
    // The same four names the live bundle carries. A document the node does not find reads
    // as unknown rather than empty, so all four are always present even when empty.
    documents: {
      // The typed document the readers prefer. It is served over HTTP as well, but the
      // bundle is what a current node reads - so without it here getDocument('blocklist')
      // is null on every harness fleet and the typed path is never exercised, while the
      // flat fallback passes and looks like coverage.
      blocklist: state.blocklist,
      blockedrepositories: state.blockedRepositories,
      vettedrepositories: state.vettedRepositories,
      tamperingblockednodes: state.tamperingBlocklist,
      enterprisenodes: state.enterpriseNodes,
      ...(state.udpPortDos === null ? {} : { udpportdos: state.udpPortDos }),
      ...(state.udpInstallRefusalOff === null ? {} : { udpinstallrefusaloff: state.udpInstallRefusalOff }),
      ...(state.unpaidAllowances === null ? {} : { unpaidallowances: state.unpaidAllowances }),
      ...(state.containerDos === null ? {} : { containerdos: state.containerDos }),
    },
    // Content-addressed, as the real publisher does it: the plain name is mutable and means
    // "the current table", so the bundle names the hash a fetch should produce. Derived from
    // the bytes actually served rather than restated, which is the only way it stays true
    // across a POST /iplocation.
    // THE FIELD IS `file`, AND `bytes` IS PART OF IT. Both match scripts/sign-policy.js in
    // fluxos-network-policy, which is the only publisher a node will ever meet. This entry
    // read `name` and carried no size, so a consumer reading the real shape got undefined on
    // every harness fleet while working in production - green suites over a stub that had
    // quietly agreed with nobody.
    artifacts: state.ipLocationBinary
      ? {
        [IPLOCATION_BINARY_FILE]: {
          file: `iplocation-${sha256Hex(state.ipLocationBinary)}.bin.gz`,
          sha256: sha256Hex(state.ipLocationBinary),
          bytes: state.ipLocationBinary.length,
        },
      }
      : {},
  };
  state.policyBundle = signBundle(payload, state.policySigner);
  state.policyFetches = { total: 0, ok: 0, unavailable: 0 };
  return state.policySeq;
}

resignPolicy({ bumpSeq: false });

function defaultGeoResponse(ip) {
  return {
    status: 'success',
    continent: 'Europe',
    continentCode: 'EU',
    country: 'Germany',
    countryCode: 'DE',
    region: 'HE',
    regionName: 'Hesse',
    lat: 50.1109,
    lon: 8.6821,
    query: ip,
    org: 'Hetzner Online GmbH',
    isp: 'Hetzner Online GmbH',
    as: 'AS24940 Hetzner Online GmbH',
    proxy: false,
    hosting: true,
    mobile: false,
  };
}

// --- HTTP endpoint server ---

const app = express();
app.use(express.json());

// Policy documents, served at the repo root - the fluxos-network-policy layout that
// config.policy.baseUrl names. The /helpers/ paths went with the version floor: they
// covered nodes on a release that read RunOnFlux/flux, and the floor is now above every
// such release, so there is no era left for them to cover.
//
// The typed document a node prefers. Left empty by default, which is how a node that asks
// for it falls through to the flat one below - the same shape as a release published
// before this document existed.
app.get('/blocklist.json', (req, res) => {
  res.json(state.blocklist);
});

app.get('/blockedrepositories.json', (req, res) => {
  res.json(state.blockedRepositories);
});

app.get('/vettedrepositories.json', (req, res) => {
  res.json(state.vettedRepositories);
});

app.get('/tamperingblockednodes.json', (req, res) => {
  res.json(state.tamperingBlocklist);
});

app.get('/enterprisenodes.json', (req, res) => {
  res.json(state.enterpriseNodes);
});

// The signed bundle - the `signed` branch, and the only policy route a current node reads.
// Sent as text with no parsing on either side: the signature covers the bytes as served, so
// anything that re-serialises them verifies something the signer never signed.
app.get(POLICY_SIGNED_ROUTE, (req, res) => {
  state.policyFetches.total += 1;
  if (!state.policyAvailable) {
    state.policyFetches.unavailable += 1;
    res.status(503).json({ error: 'policy source unavailable' });
    return;
  }
  state.policyFetches.ok += 1;
  res.type('application/json').send(state.policyBodyOverride ?? state.policyBundle);
});

// The IP location artifact. Served with a strong etag so the conditional
// refresh path (If-None-Match -> 304) is exercised, not just the first fetch.
app.get(IPLOCATION_JSON_ROUTE, (req, res) => {
  if (!state.ipLocation) {
    countIpLocationFetch(IPLOCATION_JSON_ROUTE, 'missing', req);
    res.status(404).json({ error: 'no artifact configured' });
    return;
  }
  const body = JSON.stringify(state.ipLocation);
  const etag = `"iplocation-${state.ipLocationVersion}"`;
  res.set('ETag', etag);
  if (req.headers['if-none-match'] === etag) {
    countIpLocationFetch(IPLOCATION_JSON_ROUTE, 'notModified', req);
    res.status(304).end();
    return;
  }
  countIpLocationFetch(IPLOCATION_JSON_ROUTE, 'ok', req);
  res.type('application/json').send(body);
});

// The same artifact in the format-2 wire encoding. Both routes stay served:
// the two node lineages sharing this stub fetch different ones. Content-Encoding
// is deliberately not set - the gzip is the artifact's own framing rather than a
// transfer encoding, and a client that transparently inflated it would hand the
// reader the wrong bytes.
app.get(IPLOCATION_BINARY_ROUTE, (req, res) => {
  if (!state.ipLocationBinary) {
    countIpLocationFetch(IPLOCATION_BINARY_ROUTE, 'missing', req);
    res.status(404).json({ error: 'no artifact configured' });
    return;
  }
  const etag = `"iplocationbin-${state.ipLocationVersion}"`;
  res.set('ETag', etag);
  if (req.headers['if-none-match'] === etag) {
    countIpLocationFetch(IPLOCATION_BINARY_ROUTE, 'notModified', req);
    res.status(304).end();
    return;
  }
  countIpLocationFetch(IPLOCATION_BINARY_ROUTE, 'ok', req);
  res.type('application/octet-stream').send(state.ipLocationBinary);
});

// The content-addressed artifact the signed bundle names. A verifying consumer fetches THIS
// rather than the mutable name above, and the name it asks for is the hash it will check, so
// serving anything else here is served-under-the-wrong-name and must 404 rather than hand
// back bytes that will fail verification and look like corruption.
app.get('/iplocation-:sha.bin.gz', (req, res) => {
  if (!state.ipLocationBinary) {
    countIpLocationFetch(IPLOCATION_BINARY_ROUTE, 'missing', req);
    res.status(404).json({ error: 'no artifact configured' });
    return;
  }
  if (req.params.sha !== sha256Hex(state.ipLocationBinary)) {
    countIpLocationFetch(IPLOCATION_BINARY_ROUTE, 'missing', req);
    res.status(404).json({ error: 'no artifact with that digest' });
    return;
  }
  countIpLocationFetch(IPLOCATION_BINARY_ROUTE, 'ok', req);
  // The name asked for is the one the bundle signed; the BODY is not. Only the consumer's
  // own digest check can catch that, which is the point of serving it.
  res.type('application/octet-stream').send(state.ipLocationTampered ?? state.ipLocationBinary);
});

// GitHub API endpoints
app.get('/repos/:owner/:repo/releases/latest', (req, res) => {
  res.json(state.latestRelease);
});

app.get('/repos/:owner/:repo', (req, res) => {
  res.json({ full_name: `${req.params.owner}/${req.params.repo}` });
});

// UPnP. upnpService is pointed here so its client never searches for a gateway by SSDP
// multicast. A node is behind a gateway only once a suite says so (control /upnp-gateway):
// every other node is served a device with no WANIPConnection service, support verification
// fails on it, and the node runs without UPnP as it does on a network with none.
//
// A node behind a gateway is served one: a WANIPConnection service whose control URL answers
// the actions upnpService sends - the external address, and adding, looking up, listing and
// deleting port mappings - from that node's own mapping table. Its table refuses what a
// router's does: a port another machine holds (718), and a new entry once it holds as many as
// its capacity (728). A mapping made with a lease is held for that long and then goes, and a
// lookup or a listing shows the seconds it has left; a mapping with none is held until it is
// removed. Adding a held mapping again restarts its lease, unless the gateway is set to keep a
// held entry as it is (as FRITZ!OS 8 and miniupnpd 1.x do); a gateway can also show every
// lease as it was asked for, never counting down (as libupnp and TP-Link SMB do), hold a lease
// shorter than its minimum for the minimum, hold a permanent mapping for a lease of its own
// (IGDv2's one week), refuse an add of a held entry, refuse a full table's add with a fault
// other than 728, and answer a lookup of any port with an empty entry (as eero does).
//
// A gateway with `cutsOnReadd` cuts a TCP port's open inbound connections whenever a mapping
// it holds for the port is added again, as the Sagemcom Fast5670 and Orange's Livebox do.
// Connections are cut on the node (the runner's router-cuts.js), so the add is answered only
// once the runner says they are.
const UPNP_SERVICE = 'urn:schemas-upnp-org:service:WANIPConnection:1';

// Drops the entries of a gateway whose lease has ended.
function expireLeases(gateway) {
  const now = Date.now();
  // eslint-disable-next-line no-param-reassign
  gateway.mappings = gateway.mappings.filter((m) => !m.expiresAt || m.expiresAt > now);
}

// The lease an entry has left, in whole seconds as a router reports it: 0 for one held
// until it is removed. A gateway that shows leases as asked shows the asked lease.
function leaseLeft(gateway, entry) {
  if (gateway.staticLeases) return entry.leaseDuration;
  return entry.expiresAt ? Math.max(1, Math.ceil((entry.expiresAt - Date.now()) / 1000)) : 0;
}

function upnpGatewayOf(req) {
  const gateway = state.upnpGateways[clientAddress(req)] ?? null;
  if (gateway) expireLeases(gateway);
  return gateway;
}

app.get('/upnp/device.xml', (req, res) => {
  if (state.upnpGatewaysOff[clientAddress(req)]) {
    res.sendStatus(404);
    return;
  }
  const services = upnpGatewayOf(req)
    ? `<serviceList><service><serviceType>${UPNP_SERVICE}</serviceType><serviceId>urn:upnp-org:serviceId:WANIPConn1</serviceId>`
      + '<controlURL>/upnp/control</controlURL><eventSubURL>/upnp/events</eventSubURL><SCPDURL>/upnp/scpd.xml</SCPDURL></service></serviceList>'
    : '<serviceList />';
  res.type('text/xml').send(
    '<?xml version="1.0"?>'
    + '<root xmlns="urn:schemas-upnp-org:device-1-0">'
    + '<device><deviceType>urn:schemas-upnp-org:device:InternetGatewayDevice:1</deviceType>'
    + '<friendlyName>flux-e2e-stub-gateway</friendlyName><manufacturer>flux-e2e</manufacturer>'
    + `<UDN>${state.upnpGateways[clientAddress(req)]?.udn ?? ''}</UDN>${services}</device>`
    + '</root>',
  );
});

function soapReply(res, action, fields) {
  const body = Object.entries(fields).map(([name, value]) => `<${name}>${value}</${name}>`).join('');
  res.type('text/xml').send(
    '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
    + 's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>'
    + `<u:${action}Response xmlns:u="${UPNP_SERVICE}">${body}</u:${action}Response>`
    + '</s:Body></s:Envelope>',
  );
}

function soapFault(res, code, description) {
  res.status(500).type('text/xml').send(
    '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><s:Fault>'
    + '<faultcode>s:Client</faultcode><faultstring>UPnPError</faultstring><detail>'
    + `<UPnPError xmlns="urn:schemas-upnp-org:control-1-0"><errorCode>${code}</errorCode><errorDescription>${description}</errorDescription></UPnPError>`
    + '</detail></s:Fault></s:Body></s:Envelope>',
  );
}

app.post('/upnp/control', express.text({ type: '*/*' }), (req, res) => {
  const gateway = upnpGatewayOf(req);
  if (!gateway) {
    soapFault(res, 401, 'Invalid Action');
    return;
  }
  const action = String(req.get('SOAPAction') || '').replace(/"/g, '').split('#')[1] || '';
  const arg = (name) => (String(req.body).match(new RegExp(`<${name}>([^<]*)</${name}>`)) || [])[1] ?? '';
  const sameEntry = (m) => m.externalPort === Number(arg('NewExternalPort')) && m.protocol === arg('NewProtocol').toUpperCase();
  const request = {
    action,
    port: Number(arg('NewExternalPort')) || null,
    protocol: arg('NewProtocol').toUpperCase() || null,
    description: arg('NewPortMappingDescription') || null,
    lease: action === 'AddPortMapping' ? Number(arg('NewLeaseDuration')) : null,
    at: new Date().toISOString(),
  };
  gateway.requests.push(request);
  // one line per request as answered, so a failed run's dump shows what the router was asked
  res.on('finish', () => console.log(`upnp ${clientAddress(req)} ${JSON.stringify(request)}`));
  switch (action) {
    case 'GetExternalIPAddress':
      soapReply(res, action, { NewExternalIPAddress: gateway.externalIp ?? clientAddress(req) });
      return;
    case 'AddPortMapping': {
      const held = gateway.mappings.find(sameEntry);
      if (held && held.internalClient !== arg('NewInternalClient')) {
        gateway.requests[gateway.requests.length - 1].refused = 718;
        soapFault(res, 718, 'ConflictInMappingEntry');
        return;
      }
      if (held && gateway.refreshFault) {
        gateway.requests[gateway.requests.length - 1].refused = gateway.refreshFault;
        soapFault(res, gateway.refreshFault, 'ActionFailed');
        return;
      }
      if (!held && gateway.capacity !== null && gateway.mappings.length >= gateway.capacity) {
        const fault = gateway.fullFault ?? 728;
        gateway.requests[gateway.requests.length - 1].refused = fault;
        soapFault(res, fault, fault === 728 ? 'NoPortMapsAvailable' : 'ActionFailed');
        return;
      }
      const protocolFault = gateway.protocolFaults?.[arg('NewProtocol').toUpperCase()];
      if (protocolFault) {
        gateway.requests[gateway.requests.length - 1].refused = protocolFault;
        soapFault(res, protocolFault, 'ActionFailed');
        return;
      }
      const lease = Number(arg('NewLeaseDuration'));
      if (lease > 0 && gateway.leaseFault) {
        gateway.requests[gateway.requests.length - 1].refused = gateway.leaseFault;
        soapFault(res, gateway.leaseFault, gateway.leaseFault === 725 ? 'OnlyPermanentLeasesSupported' : 'ActionFailed');
        return;
      }
      let kept = gateway.dropsLeases ? 0 : lease;
      if (kept === 0 && gateway.permanentAs) kept = gateway.permanentAs;
      if (kept > 0 && gateway.minimumLease && kept < gateway.minimumLease) kept = gateway.minimumLease;
      const description = arg('NewPortMappingDescription');
      // a gateway that keeps a held entry as it is answers the add and changes nothing
      if (held && gateway.keepsHeld) {
        soapReply(res, action, {});
        return;
      }
      gateway.mappings = gateway.mappings.filter((m) => !sameEntry(m));
      gateway.mappings.push({
        externalPort: Number(arg('NewExternalPort')),
        protocol: arg('NewProtocol').toUpperCase(),
        internalPort: Number(arg('NewInternalPort')),
        internalClient: arg('NewInternalClient'),
        // a FRITZ!Box stores a description with its underscores and spaces as dots
        description: gateway.fritzDescriptions ? description.replace(/[_ ]/g, '.') : description,
        leaseDuration: kept,
        ...(kept > 0 ? { expiresAt: Date.now() + kept * 1000 } : {}),
      });
      if (held) request.readd = true;
      if (held && gateway.cutsOnReadd && request.protocol === 'TCP') {
        gateway.cutsPending.push({ port: request.port, answer: () => soapReply(res, action, {}) });
        return;
      }
      // a router that takes the mapping and answers after the node has stopped waiting
      const slow = gateway.slowAdds && (!gateway.slowAdds.description || gateway.slowAdds.description === description);
      if (slow) {
        gateway.requests[gateway.requests.length - 1].answeredAfterMs = gateway.slowAdds.ms;
        setTimeout(() => soapReply(res, action, {}), gateway.slowAdds.ms);
        return;
      }
      soapReply(res, action, {});
      return;
    }
    case 'DeletePortMapping': {
      if (gateway.refuseDeletes > 0) {
        gateway.refuseDeletes -= 1;
        gateway.requests[gateway.requests.length - 1].refused = 501;
        soapFault(res, 501, 'ActionFailed');
        return;
      }
      const before = gateway.mappings.length;
      gateway.mappings = gateway.mappings.filter((m) => !sameEntry(m));
      // a router that removes the entry and answers with a fault, and answers a
      // removal of one it does not hold with the same fault, never 714
      if (gateway.deleteFault) {
        gateway.requests[gateway.requests.length - 1].refused = gateway.deleteFault;
        soapFault(res, gateway.deleteFault, 'ActionFailed');
        return;
      }
      if (gateway.mappings.length === before) soapFault(res, 714, 'NoSuchEntryInArray');
      else soapReply(res, action, {});
      return;
    }
    case 'GetSpecificPortMappingEntry': {
      if (gateway.emptyLookups) {
        soapReply(res, action, {
          NewInternalPort: '', NewInternalClient: '', NewEnabled: '', NewPortMappingDescription: '', NewLeaseDuration: '',
        });
        return;
      }
      if (gateway.lookupFault) {
        gateway.requests[gateway.requests.length - 1].refused = gateway.lookupFault;
        soapFault(res, gateway.lookupFault, 'ActionFailed');
        return;
      }
      const entry = gateway.mappings.find(sameEntry);
      if (!entry) {
        soapFault(res, 714, 'NoSuchEntryInArray');
        return;
      }
      soapReply(res, action, {
        NewInternalPort: entry.internalPort,
        NewInternalClient: entry.internalClient,
        NewEnabled: 1,
        NewPortMappingDescription: entry.description,
        NewLeaseDuration: leaseLeft(gateway, entry),
      });
      return;
    }
    case 'GetGenericPortMappingEntry': {
      if (gateway.listFault) {
        gateway.requests[gateway.requests.length - 1].refused = gateway.listFault;
        soapFault(res, gateway.listFault, 'ActionFailed');
        return;
      }
      const entry = gateway.mappings[Number(arg('NewPortMappingIndex'))];
      if (!entry) {
        soapFault(res, 713, 'SpecifiedArrayIndexInvalid');
        return;
      }
      soapReply(res, action, {
        NewRemoteHost: '',
        NewExternalPort: entry.externalPort,
        NewProtocol: entry.protocol,
        NewInternalPort: entry.internalPort,
        NewInternalClient: entry.internalClient,
        NewEnabled: 1,
        NewPortMappingDescription: entry.description,
        NewLeaseDuration: leaseLeft(gateway, entry),
      });
      return;
    }
    default:
      soapFault(res, 401, 'Invalid Action');
  }
});

// The apt repository a legacy node installs syncthing from. FluxOS writes this source
// itself (systemService addSyncthingRepository) from config.syncthing.aptSourceUrl, and
// fetches the keyring from config.syncthing.releaseKeyUrl, so both are pointed here and
// the keyring fetch, the source write, apt's HTTP transport and signature verification
// all run exactly as they do on a node - against a repository that never leaves the
// fleet network.
app.use('/apt', express.static(APT_REPO_DIR, { fallthrough: false }));

// Stats: the minimum module versions a node checks its own syncthing against at boot.
// The harness names the version its image ships, so the check is satisfied and no upgrade
// is attempted; a suite exercising the upgrade path raises it through the control port.
app.get('/getmodulesminimumversions', (req, res) => {
  res.json({ status: 'success', data: state.moduleMinimumVersions });
});

// Stats: marketplace listings. Empty by default - a suite that needs a listed app puts one
// in through the control port rather than depending on what the live marketplace holds.
app.get('/marketplace/listapps', (req, res) => {
  res.json({ status: 'success', data: state.marketplaceApps });
});

// Stats: per-spec USD pricing. Unavailable, so a node prices by the USD table it
// ships with (config fluxapps.usdprice), as it does whenever the stats service
// does not answer.
app.get('/apps/getappspecsusdprice', (req, res) => {
  res.status(503).json({ status: 'error', data: { message: 'stats pricing unavailable' } });
});

// Pricing: viprates.runonflux.io/rates. The real service answers a two-element array -
// [fiatRates, coinRates] - and the caller reads USD from the first and FLUX from the second.
app.get('/rates', (req, res) => {
  res.json([[{ code: 'USD', rate: state.usdPerBtc }], { FLUX: state.btcPerFlux }]);
});

// Pricing: the coingecko fallback, reached only when /rates above is unavailable.
app.get('/api/v3/simple/price', (req, res) => {
  res.json({ zelcash: { usd: state.usdPerFlux } });
});

// Geolocation: ip-api.com format (primary)
// An address staged `unavailable` is one neither service can locate: both answer 503.
app.get('/json/:ip', (req, res) => {
  const custom = state.geolocation[req.params.ip];
  if (custom?.unavailable) {
    res.status(503).json({ status: 'fail', message: 'unavailable' });
    return;
  }
  res.json({ ...defaultGeoResponse(req.params.ip), ...custom });
});

// Geolocation: stats.runonflux.io format (fallback)
//
// LOCATION ONLY, and deliberately so. The real service builds this collection
// by batch-querying ip-api itself for every IP on the deterministic node list,
// asking for `status,continent,continentCode,country,countryCode,region,
// regionName,lat,lon,query,org,isp` - no hosting, no proxy, no mobile, no `as`
// - and its /fluxlocation/:ip handler then projects to exactly the ten fields
// below. It has never carried `static` or `dataCenter`; this stub used to
// synthesise both from the ip-api fixture, which made the fallback look richer
// here than it is on a real node and put the one path where the classifier
// loses its contradiction signals beyond anything a suite could observe.
app.get('/fluxlocation/:ip', (req, res) => {
  const { ip } = req.params;
  const custom = state.geolocation[ip];
  if (custom?.unavailable) {
    res.status(503).json({ status: 'error', data: { message: 'unavailable' } });
    return;
  }
  const geo = { ...defaultGeoResponse(ip), ...custom };
  res.json({
    status: 'success',
    data: {
      ip,
      continent: geo.continent,
      continentCode: geo.continentCode,
      country: geo.country,
      countryCode: geo.countryCode,
      region: geo.region,
      regionName: geo.regionName,
      lat: geo.lat,
      lon: geo.lon,
      org: geo.org,
    },
  });
});

// Arbitrary bytes a node can fetch over real HTTP. The restore suites need an
// archive that actually arrives down the wire from inside the subnet, because
// the whole remote path - the download, the content-length comparison, the file
// landing in backup/remote - has no other way to be exercised.
const artifacts = new Map();

// HEAD is answered separately because the size a downloader is PROMISED and the
// bytes it actually receives have to be able to disagree - that disagreement is
// the whole subject of the short-download check, and FluxOS learns the promise
// from a HEAD (IOUtils.getRemoteFileSize).
app.head('/artifact/:name', (req, res) => {
  const artifact = artifacts.get(req.params.name);
  if (!artifact) return res.status(404).end();
  res.setHeader('content-type', 'application/gzip');
  res.setHeader('content-length', String(artifact.declaredLength ?? artifact.body.length));
  return res.end();
});

app.get('/artifact/:name', (req, res) => {
  const artifact = artifacts.get(req.params.name);
  if (!artifact) return res.status(404).json({ error: 'no such artifact' });
  res.setHeader('content-type', 'application/gzip');
  if (artifact.stallAfter != null) {
    // The first `stallAfter` bytes, then one byte a second until the transfer is
    // released or the client closes it: a download in flight, never idle, for as
    // long as a suite needs one.
    const transfer = { stalled: true, released: false, clientClosed: false };
    artifact.transfers.push(transfer);
    res.setHeader('content-length', String(artifact.body.length));
    let sent = artifact.stallAfter;
    res.write(artifact.body.subarray(0, sent));
    const drip = setInterval(() => {
      if (sent < artifact.body.length - 1) {
        res.write(artifact.body.subarray(sent, sent + 1));
        sent += 1;
      }
    }, 1000);
    transfer.release = () => {
      if (transfer.released || transfer.clientClosed) return;
      transfer.released = true;
      clearInterval(drip);
      res.end(artifact.body.subarray(sent));
    };
    res.on('close', () => {
      clearInterval(drip);
      if (!res.writableFinished) transfer.clientClosed = true;
    });
    return undefined;
  }
  if (artifact.declaredLength == null) {
    res.setHeader('content-length', String(artifact.body.length));
    return res.end(artifact.body);
  }
  // With a declared length the body is sent chunked and the connection closes
  // cleanly: the transfer SUCCEEDS and the file on disk is simply shorter than
  // HEAD promised, which is the case the received-vs-expected comparison exists
  // for. Sending a content-length that contradicts the body instead leaves the
  // client waiting for bytes that never come - that is a timeout, not a short
  // download, and it takes the suite's whole budget to find out.
  return res.end(artifact.body);
});

// --- Flux storage ---
//
// A storage link is the one address a node dereferences on a specification's
// behalf, and the node requires https and this host. Serving that name from
// inside the fleet, under a cert the nodes already trust, is what lets the
// fetch itself run in a suite.
//
// The routes live on their own listener rather than beside the artifact store,
// so a recorded request is one that arrived over TLS at this hostname - the
// record is then evidence about the rule and not merely about the stub.

const storagePayloads = new Map();
const storageRequests = [];

const storage = express();

storage.get('/:name', (req, res) => {
  // Recorded before the payload is looked up, so a request for something that
  // was never staged is still a request this node chose to make.
  storageRequests.push({
    name: req.params.name,
    at: new Date().toISOString(),
    fluxApp: req.get('flux-app') || null,
    fluxMessage: req.get('flux-message') || null,
    fluxSignature: req.get('flux-signature') || null,
  });
  const staged = storagePayloads.get(req.params.name);
  if (!staged) return res.status(404).json({ error: 'no such payload' });
  if (staged.redirectTo) {
    res.setHeader('location', staged.redirectTo);
    return res.status(302).end();
  }
  return res.json(staged.body);
});

// --- Control API ---

const control = express();
control.use(express.json());

// Registry faults, each { repo, reference, on, status, body, contentType, withoutHeaders }:
// a GET of `on` ('manifests' or 'blobs') for `repo`, and `reference` (a tag or digest)
// when it names one, is answered with status (200) and body ('') instead of the
// registry's answer; or, with withoutHeaders, passed to the registry and answered with
// its answer less those headers. Every request the name serves is recorded, faulted or
// passed on.
//
// Registry logins, by repo: a request for the repo that does not carry the token the
// name's /token hands out is answered 401 with a Bearer challenge naming that realm,
// as a registry answers an anonymous client.
const registryFaults = [];
const registryLogins = new Set();
const REGISTRY_TOKEN = 'harness-registry-token';
const registryRequests = [];
const REGISTRY_REQUESTS_KEPT = 2000;

function registryFaultFor(method, path) {
  const match = /^\/v2\/(.+)\/(manifests|blobs)\/([^/?]+)/.exec(path);
  if (method !== 'GET' || !match) return null;
  const [, repo, on, reference] = match;
  return registryFaults.find((fault) => fault.repo === repo && fault.on === on
    && (!fault.reference || fault.reference === reference)) ?? null;
}

function serveRegistry(req, res) {
  const repo = /^\/v2\/(.+)\/(?:manifests|blobs|tags)\//.exec(req.url)?.[1] ?? null;
  const login = registryLogins.has(repo);
  const challenged = login && req.headers.authorization !== `Bearer ${REGISTRY_TOKEN}`;
  const fault = challenged ? null : registryFaultFor(req.method, req.url);
  registryRequests.push({
    at: new Date().toISOString(), method: req.method, path: req.url, from: req.socket.remoteAddress?.replace(/^::ffff:/, ''), faulted: Boolean(fault), challenged,
  });
  if (registryRequests.length > REGISTRY_REQUESTS_KEPT) registryRequests.shift();
  if (req.method === 'GET' && /^\/token(?:[/?]|$)/.test(req.url)) {
    const body = Buffer.from(JSON.stringify({ token: REGISTRY_TOKEN }));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': body.length });
    res.end(body);
    return;
  }
  if (challenged) {
    res.writeHead(401, {
      'Content-Type': 'application/json',
      'Docker-Distribution-Api-Version': 'registry/2.0',
      'WWW-Authenticate': `Bearer realm="https://${req.headers.host}/token",service="${req.headers.host}",scope="repository:${repo}:pull"`,
    });
    res.end(JSON.stringify({ errors: [{ code: 'UNAUTHORIZED', message: 'authentication required' }] }));
    return;
  }
  if (fault && !fault.withoutHeaders) {
    const body = Buffer.from(fault.body ?? '');
    res.writeHead(fault.status ?? 200, {
      'Content-Type': fault.contentType ?? 'application/vnd.docker.distribution.manifest.v2+json',
      'Content-Length': body.length,
      'Docker-Distribution-Api-Version': 'registry/2.0',
    });
    res.end(body);
    return;
  }
  const target = new URL(req.url, REGISTRY_ORIGIN);
  const forwarded = { ...req.headers, host: target.host };
  if (login) delete forwarded.authorization;
  const upstream = https.request(target, {
    method: req.method,
    headers: forwarded,
    ca: fs.readFileSync(`${STORAGE_TLS_DIR}/ca.pem`),
  }, (answer) => {
    const headers = { ...answer.headers };
    // eslint-disable-next-line no-restricted-syntax
    for (const name of fault?.withoutHeaders ?? []) delete headers[name.toLowerCase()];
    res.writeHead(answer.statusCode, headers);
    answer.pipe(res);
  });
  upstream.on('error', (error) => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end(`registry unreachable: ${error.message}`);
  });
  req.pipe(upstream);
}

control.post('/registry-faults', (req, res) => {
  const {
    repo, reference = null, on = 'manifests', status = 200, body = '', contentType, withoutHeaders = null,
  } = req.body || {};
  if (!repo || !['manifests', 'blobs'].includes(on) || (withoutHeaders !== null && !Array.isArray(withoutHeaders))) {
    res.status(400).json({ error: 'repo, on as manifests or blobs, and withoutHeaders as a list when given' });
    return;
  }
  registryFaults.push({
    repo, reference, on, status, body, contentType, withoutHeaders,
  });
  res.json({ ok: true, faults: registryFaults });
});

control.post('/registry-logins', (req, res) => {
  const { repo } = req.body || {};
  if (!repo) {
    res.status(400).json({ error: 'repo' });
    return;
  }
  registryLogins.add(repo);
  res.json({ ok: true, logins: [...registryLogins] });
});

control.delete('/registry-faults', (req, res) => {
  registryFaults.length = 0;
  registryLogins.clear();
  res.json({ ok: true });
});

control.get('/registry-faults', (req, res) => {
  res.json({ faults: registryFaults, logins: [...registryLogins], requests: registryRequests });
});

control.post('/storage', (req, res) => {
  const { name, body = null, redirectTo = null } = req.body || {};
  storagePayloads.set(name, { body, redirectTo });
  res.json({ ok: true });
});

control.get('/storage-requests', (req, res) => {
  res.json({ requests: storageRequests });
});

control.post('/storage-requests/reset', (req, res) => {
  storageRequests.length = 0;
  res.json({ ok: true });
});

// Put a node behind a UPnP gateway, with no mappings yet.
control.post('/upnp-gateway', (req, res) => {
  const {
    ip, externalIp = null, capacity = null, mappings = [], refuseDeletes = 0, fritzDescriptions = false,
    cutsOnReadd = false, udn = `uuid:flux-e2e-${req.body?.ip}`,
  } = req.body || {};
  if (!ip) {
    res.status(400).json({ error: 'ip is required' });
    return;
  }
  delete state.upnpGatewaysOff[ip];
  state.upnpGateways[ip] = {
    externalIp, capacity, mappings, refuseDeletes, fritzDescriptions, cutsOnReadd, udn, requests: [], cutsPending: [],
  };
  res.json({ ok: true });
});

// The ports whose connections a gateway is cutting: each held mapping added again and not
// answered yet.
control.get('/upnp-gateway/:ip/cuts', (req, res) => {
  res.json({ ports: (state.upnpGateways[req.params.ip]?.cutsPending ?? []).map(({ port }) => port) });
});

// A port's connections are cut: its add is answered.
control.post('/upnp-gateway/:ip/cuts/:port/done', (req, res) => {
  const gateway = state.upnpGateways[req.params.ip];
  const index = gateway ? gateway.cutsPending.findIndex(({ port }) => port === Number(req.params.port)) : -1;
  if (index === -1) {
    res.status(404).json({ error: 'no cut pending for that port' });
    return;
  }
  const [cut] = gateway.cutsPending.splice(index, 1);
  cut.answer();
  res.json({ ok: true });
});

// A router that loses a mapping by itself.
control.post('/upnp-gateway/:ip/forget', (req, res) => {
  const gateway = state.upnpGateways[req.params.ip];
  if (!gateway) {
    res.status(404).json({ error: 'no gateway for that ip' });
    return;
  }
  const before = gateway.mappings.length;
  gateway.mappings = gateway.mappings.filter((m) => m.externalPort !== Number(req.body?.port));
  res.json({ ok: true, forgotten: before - gateway.mappings.length });
});

// A node's router turns UPnP off: it serves no device description, and its table and
// requests are gone. Putting the node behind a gateway again turns it back on.
control.delete('/upnp-gateway/:ip', (req, res) => {
  delete state.upnpGateways[req.params.ip];
  state.upnpGatewaysOff[req.params.ip] = true;
  res.json({ ok: true });
});

// Set how many DeletePortMapping requests a node's gateway refuses from now on,
// keeping its table and the requests it has seen.
control.post('/upnp-gateway/:ip/refuse-deletes', (req, res) => {
  const gateway = state.upnpGateways[req.params.ip];
  if (!gateway) {
    res.status(404).json({ error: 'no gateway for that ip' });
    return;
  }
  gateway.refuseDeletes = Number(req.body?.count ?? 0);
  res.json({ ok: true });
});

// Set the fault a node's gateway answers every lookup with from now on, whether
// or not it holds the entry (null: answer as the spec says), keeping its table
// and the requests it has seen.
control.post('/upnp-gateway/:ip/lookup-fault', (req, res) => {
  const gateway = state.upnpGateways[req.params.ip];
  if (!gateway) {
    res.status(404).json({ error: 'no gateway for that ip' });
    return;
  }
  gateway.lookupFault = req.body?.code ?? null;
  res.json({ ok: true });
});

// Set the fault a node's gateway answers every entry of a listing with from now
// on (null: answer as the spec says), keeping its table and the requests it has
// seen: a router that will not list its table.
control.post('/upnp-gateway/:ip/list-fault', (req, res) => {
  const gateway = state.upnpGateways[req.params.ip];
  if (!gateway) {
    res.status(404).json({ error: 'no gateway for that ip' });
    return;
  }
  gateway.listFault = req.body?.code ?? null;
  res.json({ ok: true });
});

// Set the fault a node's gateway answers every removal with from now on, while
// still carrying it out (null: answer as the spec says), keeping its table and
// the requests it has seen.
// Set whether a node's gateway answers a lookup of any port with an empty entry from now on,
// whatever it holds, keeping its table and the requests it has seen.
control.post('/upnp-gateway/:ip/empty-lookups', (req, res) => {
  const gateway = state.upnpGateways[req.params.ip];
  if (!gateway) {
    res.status(404).json({ error: 'no gateway for that ip' });
    return;
  }
  gateway.emptyLookups = req.body?.on === true;
  res.json({ ok: true });
});

control.post('/upnp-gateway/:ip/delete-fault', (req, res) => {
  const gateway = state.upnpGateways[req.params.ip];
  if (!gateway) {
    res.status(404).json({ error: 'no gateway for that ip' });
    return;
  }
  gateway.deleteFault = req.body?.code ?? null;
  res.json({ ok: true });
});

// Set the fault a node's gateway answers every mapping of one protocol with from
// now on (null: maps it as the spec says), keeping its table and the requests it
// has seen - a router that forwards TCP and refuses UDP.
control.post('/upnp-gateway/:ip/protocol-fault', (req, res) => {
  const gateway = state.upnpGateways[req.params.ip];
  if (!gateway) {
    res.status(404).json({ error: 'no gateway for that ip' });
    return;
  }
  const protocol = String(req.body?.protocol ?? '').toUpperCase();
  if (!['TCP', 'UDP'].includes(protocol)) {
    res.status(400).json({ error: 'protocol must be TCP or UDP' });
    return;
  }
  gateway.protocolFaults = { ...gateway.protocolFaults, [protocol]: req.body?.code ?? null };
  res.json({ ok: true });
});

// Set how many mappings a node's gateway holds from now on (null: no limit), and the fault
// it refuses a new one past it with (728 when absent), keeping its table and the requests it
// has seen.
control.post('/upnp-gateway/:ip/capacity', (req, res) => {
  const gateway = state.upnpGateways[req.params.ip];
  if (!gateway) {
    res.status(404).json({ error: 'no gateway for that ip' });
    return;
  }
  gateway.capacity = req.body?.capacity ?? null;
  gateway.fullFault = req.body?.fault ?? null;
  res.json({ ok: true });
});

// Set how a node's gateway treats a mapping asked for with a lease from now on: refused
// with `fault` (725 is a router that keeps permanent mappings only; null takes it), or taken
// and held as permanent when `drops`; a held entry added again left as it is when
// `keepsHeld`; every lease shown as asked when `staticLeases`; a lease shorter than
// `minimumLease` held for it; a mapping asked for with no lease held for `permanentAs`; an add
// of a held entry refused with `refreshFault`. Keeps its table and the requests it has seen.
control.post('/upnp-gateway/:ip/leases', (req, res) => {
  const gateway = state.upnpGateways[req.params.ip];
  if (!gateway) {
    res.status(404).json({ error: 'no gateway for that ip' });
    return;
  }
  gateway.leaseFault = req.body?.fault ?? null;
  gateway.dropsLeases = req.body?.drops === true;
  gateway.keepsHeld = req.body?.keepsHeld === true;
  gateway.staticLeases = req.body?.staticLeases === true;
  gateway.minimumLease = req.body?.minimumLease ?? null;
  gateway.permanentAs = req.body?.permanentAs ?? null;
  gateway.refreshFault = req.body?.refreshFault ?? null;
  res.json({ ok: true });
});

// Set how long a node's gateway takes to answer a mapping it has taken from now on - of
// mappings with `description` only, when it is given (null `ms`: answers at once). Keeps
// its table and the requests it has seen.
control.post('/upnp-gateway/:ip/slow-adds', (req, res) => {
  const gateway = state.upnpGateways[req.params.ip];
  if (!gateway) {
    res.status(404).json({ error: 'no gateway for that ip' });
    return;
  }
  const ms = req.body?.ms ?? null;
  gateway.slowAdds = ms === null ? null : { ms: Number(ms), description: req.body?.description ?? null };
  res.json({ ok: true });
});

control.get('/upnp-gateway/:ip', (req, res) => {
  const gateway = state.upnpGateways[req.params.ip] ?? null;
  if (gateway) expireLeases(gateway);
  res.json(gateway && { ...gateway, cutsPending: undefined });
});

control.get('/state', (req, res) => {
  // the wire artifact is opaque bytes; its size, its claimed row count and the
  // per-route fetch counters (ipLocationFetches) are the readable parts. The signed bundle
  // is the same: what a suite asserts on is the sequence, the signer and who fetched it,
  // never the base64.
  res.json({
    ...state,
    ipLocationBinary: undefined,
    ipLocationBinaryBytes: state.ipLocationBinary?.length ?? 0,
    policyBundle: undefined,
    policyBundleBytes: state.policyBundle?.length ?? 0,
    policyPublicKeys: {
      pinned: PINNED_PUBLIC_HEX, secondary: SECONDARY_PUBLIC_HEX, rogue: ROGUE_PUBLIC_HEX,
    },
  });
});

control.post('/blocklist', (req, res) => {
  state.blocklist = req.body;
  // RE-SIGNED, like every sibling below. This endpoint predates the bundle - on a tree
  // where the only road was blocklist.json over HTTP, setting the state WAS publishing,
  // and there was nothing to re-sign. With the bundle it is not: a suite that publishes a
  // typed blocklist and then waits for a node to act on it would wait forever, because the
  // node reads the bundle and the bundle still holds whatever was signed at boot.
  res.json({ ok: true, seq: resignPolicy() });
});

control.post('/blocked-repos', (req, res) => {
  state.blockedRepositories = req.body;
  res.json({ ok: true, seq: resignPolicy() });
});

control.post('/vetted-repos', (req, res) => {
  state.vettedRepositories = req.body;
  res.json({ ok: true, seq: resignPolicy() });
});

control.post('/tampering-blocklist', (req, res) => {
  state.tamperingBlocklist = req.body;
  res.json({ ok: true, seq: resignPolicy() });
});

// The node->owners map. `{}` is the default and means nobody is an enterprise node; a suite
// pinning an app to a node POSTs that node's pubkey with the owner allowed to place there.
control.post('/enterprise-nodes', (req, res) => {
  state.enterpriseNodes = req.body;
  res.json({ ok: true, seq: resignPolicy() });
});

control.post('/latest-release', (req, res) => {
  state.latestRelease = req.body;
  res.json({ ok: true });
});

control.post('/geolocation/:ip', (req, res) => {
  state.geolocation[req.params.ip] = req.body;
  res.json({ ok: true });
});

control.delete('/geolocation/:ip', (req, res) => {
  delete state.geolocation[req.params.ip];
  res.json({ ok: true });
});

control.post('/iplocation', (req, res) => {
  // { domains: n } serves a generated artifact splitting each /24 n ways;
  // adding { regions: true } gives each split address the region of its
  // organisation, the last organisation carrying none (see regionAssignment) -
  // omit it and the artifact carries no region at all, exactly as before.
  // { artifact: {...} } serves a caller-supplied one (malformed included, to
  // exercise reject-and-keep); { artifact: null } serves a 404 (tableless).
  // Adding { pad: false } publishes the binary WITHOUT the filler rows, i.e.
  // below the reader's truncation floor - floor bait, and the only artifact
  // here a healthy node is expected to refuse.
  // Whichever it is, both /iplocation.json and /iplocation.bin.gz follow it,
  // and the fetch counters start again from zero.
  // { tamper: true } leaves the published artifact and its signed digest alone and serves
  // DIFFERENT bytes under the signed name. Nothing else changes - same bundle, same
  // sequence, same file name - so a node that installs it has skipped the digest check.
  if (req.body.tamper === true) {
    if (!state.ipLocationBinary) {
      res.status(400).json({ error: 'nothing published to tamper with' });
      return;
    }
    const tampered = Buffer.from(state.ipLocationBinary);
    // Same LENGTH, so the size check cannot be what rejects it and the digest is the only
    // thing standing between the node and a forged location table.
    tampered[tampered.length - 1] ^= 0xff;
    state.ipLocationTampered = tampered;
    // Serving different bytes is a new question for the fleet, exactly as a publication is,
    // so the answers to it are counted from zero. Without this a suite asserting "it
    // downloaded the tampered one" could be satisfied by a fetch of the clean one that
    // happened before the swap.
    state.ipLocationFetches = {
      [IPLOCATION_JSON_ROUTE]: newRouteCounters(),
      [IPLOCATION_BINARY_ROUTE]: newRouteCounters(),
    };
    res.json({ ok: true, tampered: true, bytes: tampered.length, servedUnder: `iplocation-${sha256Hex(state.ipLocationBinary)}.bin.gz` });
    return;
  }
  state.ipLocationTampered = null;
  const pad = req.body.pad !== false;
  let regions = null; // a caller-supplied artifact has no assignment to report
  if (Object.prototype.hasOwnProperty.call(req.body, 'artifact')) {
    serveIpLocation(req.body.artifact, { pad });
  } else {
    const domains = req.body.domains ?? 1;
    const withRegions = req.body.regions === true;
    // { classes: { 0: 'residential' } } publishes a verdict for organisation 0.
    // Absent, the artifact carries an empty orgClasses section, so every node falls
    // back to deciding its own address - which is what the reader does with a
    // build that classified nothing.
    // { countryByIp: { '25.193.0.11': 'FR' } } moves single addresses to another of
    // the published countries.
    const countryByIp = req.body.countryByIp ?? null;
    const unknown = Object.values(countryByIp ?? {}).filter((cc) => !GEO_COUNTRIES.includes(cc));
    if (unknown.length) {
      res.status(400).json({ error: `countryByIp names countries the artifact does not carry: ${unknown.join(', ')}` });
      return;
    }
    serveIpLocation(
      buildIpLocationArtifact(domains, req.body.subnet, withRegions, req.body.classes ?? null, countryByIp),
      { pad },
    );
    regions = regionAssignment(domains, withRegions);
  }
  // The bundle names the artifact by content hash, so publishing a new one makes the held
  // bundle's claim false. Re-signed here rather than inside serveIpLocation so there is one
  // place that publishes at boot and one that republishes on demand.
  resignPolicy();
  res.json({
    ok: true,
    policySeq: state.policySeq,
    ranges: state.ipLocation?.v4?.length ?? 0,
    // what the served binary's header claims, filler included - null when the
    // bytes are not a format-2 artifact
    rowCount: state.ipLocationRowCount,
    padded: pad,
    bytes: state.ipLocationBinary?.length ?? 0,
    regions,
    orgClasses: state.ipLocation?.orgClasses ?? null,
  });
});

/**
 * The bundle itself, for the cases that are about the bundle rather than about a document.
 *
 * Every field is optional and they compose, so one control covers the whole refusal surface:
 *
 *   { signer: 'rogue' }        a real signature from a signer the fleet does not pin. The
 *                              only way to test an UNTRUSTED bundle - corrupting bytes gives
 *                              an invalid signature, which is a different refusal.
 *   { signer: 'secondary' }    the fleet's OTHER pinned key: a rotation, which must be
 *                              adopted exactly as the first one is.
 *   { seq: 1 }                 publish backwards, for a rollback that must be refused.
 *   { available: false }       the source stops answering (503).
 *   { body: 'not json' }       served verbatim, for what is not a bundle at all.
 *   { documents: {...} }       merged over the served documents, then signed - a VALID
 *                              bundle carrying a malformed document, which is the case a
 *                              signature cannot catch and the reader must.
 *
 * Defaults are restored by passing the opposite, or by POST /reset.
 */
control.post('/policy', (req, res) => {
  const body = req.body || {};
  if (body.documents) {
    const map = {
      blockedrepositories: 'blockedRepositories',
      vettedrepositories: 'vettedRepositories',
      tamperingblockednodes: 'tamperingBlocklist',
      enterprisenodes: 'enterpriseNodes',
      udpportdos: 'udpPortDos',
      udpinstallrefusaloff: 'udpInstallRefusalOff',
      unpaidallowances: 'unpaidAllowances',
      containerdos: 'containerDos',
    };
    for (const [name, value] of Object.entries(body.documents)) {
      if (!map[name]) return res.status(400).json({ error: `unknown document ${name}` });
      state[map[name]] = value;
    }
  }
  if (body.signer !== undefined) {
    if (!['pinned', 'secondary', 'rogue'].includes(body.signer)) {
      return res.status(400).json({ error: "signer must be 'pinned', 'secondary' or 'rogue'" });
    }
    state.policySigner = body.signer;
  }
  if (body.available !== undefined) state.policyAvailable = body.available !== false;
  if (Object.prototype.hasOwnProperty.call(body, 'body')) state.policyBodyOverride = body.body;
  // An explicit sequence replaces the bump rather than adding to it, so a suite can publish
  // backwards. Signing still happens: a rollback the fleet must refuse has to be otherwise
  // perfect, or it proves only that a broken bundle is refused.
  if (body.seq !== undefined) {
    if (!Number.isInteger(body.seq)) return res.status(400).json({ error: 'seq must be an integer' });
    state.policySeq = body.seq;
  }
  resignPolicy({ bumpSeq: body.seq === undefined });
  return res.json({
    ok: true,
    seq: state.policySeq,
    signer: state.policySigner,
    available: state.policyAvailable,
    overridden: state.policyBodyOverride !== null,
  });
});

control.post('/artifact', (req, res) => {
  const {
    name, base64, declaredLength = null, stallAfter = null,
  } = req.body || {};
  if (!name || typeof base64 !== 'string') {
    return res.status(400).json({ error: 'name and base64 are required' });
  }
  const body = Buffer.from(base64, 'base64');
  artifacts.set(name, {
    body, declaredLength, stallAfter, transfers: [],
  });
  return res.json({
    ok: true, name, bytes: body.length, declaredLength, stallAfter,
  });
});

// The transfers of a stalling artifact, oldest first.
control.get('/artifact/:name/transfers', (req, res) => {
  const artifact = artifacts.get(req.params.name);
  if (!artifact) return res.status(404).json({ error: 'no such artifact' });
  return res.json(artifact.transfers.map(({ stalled, released, clientClosed }) => ({ stalled, released, clientClosed })));
});

// Sends the rest of every held transfer of a stalling artifact.
control.post('/artifact/:name/release', (req, res) => {
  const artifact = artifacts.get(req.params.name);
  if (!artifact) return res.status(404).json({ error: 'no such artifact' });
  artifact.transfers.forEach((transfer) => transfer.release());
  return res.json({ ok: true });
});

control.post('/reset', (req, res) => {
  state.blocklist = [];
  state.blockedRepositories = [];
  state.vettedRepositories = [];
  state.tamperingBlocklist = [];
  state.enterpriseNodes = {};
  state.udpPortDos = null;
  state.udpInstallRefusalOff = null;
  state.unpaidAllowances = null;
  state.containerDos = null;
  state.latestRelease = { tag_name: 'v0.0.0', name: 'stub-release' };
  state.geolocation = {};
  artifacts.clear();
  state.ipLocationTampered = null;
  serveIpLocation(buildIpLocationArtifact(1));
  // Back to a good bundle from a trusted signer. The sequence is NOT reset: a node that has
  // already adopted one refuses anything at or below it, and a reset between suites sharing
  // a fleet would otherwise leave the fleet unable to adopt anything again.
  state.policySigner = 'pinned';
  state.policyAvailable = true;
  state.policyBodyOverride = null;
  resignPolicy();
  res.json({ ok: true, seq: state.policySeq });
});

control.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

// Every name a node asked for that nothing on the fleet could answer, with the
// node that asked. A suite asserts this is empty; when it is not, the failure
// names the host and the node instead of describing itself as slow.
control.get('/dns-attempts', (req, res) => {
  res.json({ attempts: dnsAttempts });
});

control.post('/dns-attempts/reset', (req, res) => {
  dnsAttempts.length = 0;
  res.json({ ok: true });
});

// Names this resolver answers itself instead of relaying, per record type:
// { name, records: { A: <answer>, AAAA: <answer> } }, where an answer is an address of the
// type's family, 'SERVFAIL', 'NXDOMAIN', 'NO_REPLY', or { answer, afterMs } to send that answer afterMs
// after the query arrives. NO_REPLY leaves the query unanswered. A type left out is relayed
// as any other query is. `routes: { <route>: { A, AAAA } }` answers a query that came in on
// that route with its own records instead.
// Each query for a recorded type is counted - in `served` by type, and in `via` by the route
// it came in on and type - so a suite can show the node asked the question it meant to fail,
// and by which route, rather than only that it went on to succeed.
const dnsRecords = new Map();

control.post('/dns-records', (req, res) => {
  const { name, records, routes = {} } = req.body;
  dnsRecords.set(name.toLowerCase(), {
    records, routes, served: {}, via: {},
  });
  res.json({ ok: true });
});

control.get('/dns-records', (req, res) => {
  res.json(Object.fromEntries(dnsRecords));
});

// The fleet's resolver.
//
// Blocking a network is not the same as failing loudly on it: a blocked packet
// surfaces as a timeout, and a timeout reads as slowness rather than as a node
// reaching somewhere it should not. So the nodes resolve here instead, and a name
// the fleet cannot answer comes back NXDOMAIN at once, recorded against the node
// that asked for it.
//
// Fleet names still resolve, because this relays to its own embedded Docker
// resolver at 127.0.0.11 - the same one that knows every container alias on this
// network. Relaying rather than answering means aliases need no list here and
// cannot drift from the ones the runner actually creates.
const dnsAttempts = [];

function questionName(query) {
  return parseQuestion(query).name;
}

// The query's one question: QNAME begins after the 12-byte header, as length-prefixed
// labels ending in 0, and QTYPE and QCLASS follow it. `end` is where the question stops.
function parseQuestion(query) {
  let offset = 12;
  const labels = [];
  while (offset < query.length) {
    const len = query[offset];
    if (len === 0 || len > 63) break;
    labels.push(query.subarray(offset + 1, offset + 1 + len).toString('ascii'));
    offset += len + 1;
  }
  const typeAt = offset + 1;
  return {
    name: labels.join('.'),
    type: typeAt + 2 <= query.length ? query.readUInt16BE(typeAt) : 0,
    end: typeAt + 4,
  };
}

const DNS_TYPES = { 1: 'A', 28: 'AAAA' };

// A response carrying the query's id and question, with RCODE and answers as given. Any
// additional section the query carried (an EDNS OPT record) is not echoed.
function dnsResponse(query, end, rcode, answers = []) {
  const header = Buffer.alloc(12);
  query.copy(header, 0, 0, 2);
  // QR, the query's RD, RA; then RCODE.
  header[2] = 0x80 | (query[2] & 0x01);
  header[3] = 0x80 | rcode;
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answers.length, 6);
  return Buffer.concat([header, query.subarray(12, end), ...answers]);
}

// An AAAA record for a full or compressed IPv6 address, laid out as aRecord's.
function aaaaRecord(ip) {
  const record = Buffer.alloc(28);
  record.writeUInt16BE(0xc00c, 0);
  record.writeUInt16BE(28, 2);
  record.writeUInt16BE(1, 4);
  record.writeUInt32BE(60, 6);
  record.writeUInt16BE(16, 10);
  const [head, tail = ''] = ip.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const groups = ip.includes('::')
    ? [...headGroups, ...Array(8 - headGroups.length - tailGroups.length).fill('0'), ...tailGroups]
    : headGroups;
  groups.forEach((group, index) => record.writeUInt16BE(parseInt(group, 16), 12 + index * 2));
  return record;
}

function aRecord(ip) {
  const record = Buffer.alloc(16);
  // A pointer to the question's name at offset 12, type A, class IN, TTL 60, 4 bytes.
  record.writeUInt16BE(0xc00c, 0);
  record.writeUInt16BE(1, 2);
  record.writeUInt16BE(1, 4);
  record.writeUInt32BE(60, 6);
  record.writeUInt16BE(4, 10);
  ip.split('.').forEach((octet, index) => { record[12 + index] = Number(octet); });
  return record;
}

// The answer recordedAnswer gives a query it leaves unanswered.
const NO_REPLY = Symbol('no reply');

/**
 * This resolver's own answer to a query for a name in dnsRecords, and how long after the query
 * to send it: a response, or NO_REPLY; or null to relay the query.
 * @param {Buffer} query
 * @param {string} route The listener the query came in on.
 * @returns {{response: Buffer|symbol, afterMs: number}|null}
 */
function recordedAnswer(query, route) {
  const { name, type, end } = parseQuestion(query);
  const entry = dnsRecords.get(name.toLowerCase());
  const typeName = DNS_TYPES[type];
  const record = entry && typeName ? (entry.routes[route] ?? entry.records)[typeName] : undefined;
  if (record === undefined) return null;

  entry.served[typeName] = (entry.served[typeName] ?? 0) + 1;
  entry.via[route] = entry.via[route] ?? {};
  entry.via[route][typeName] = (entry.via[route][typeName] ?? 0) + 1;
  const { answer, afterMs } = typeof record === 'object' ? record : { answer: record, afterMs: 0 };
  if (answer === 'NO_REPLY') return { response: NO_REPLY, afterMs };
  if (answer === 'SERVFAIL') return { response: dnsResponse(query, end, 2), afterMs };
  if (answer === 'NXDOMAIN') return { response: dnsResponse(query, end, 3), afterMs };
  const addressRecord = net.isIPv6(answer) ? aaaaRecord(answer) : aRecord(answer);
  return { response: dnsResponse(query, end, 0, [addressRecord]), afterMs };
}

/**
 * The fleet's resolver on one port. Port 53 is the route a node's own DNS takes ('own'); the
 * public-dns-counted network shape sends a node's queries to the public DNS servers to
 * PUBLIC_ROUTE_PORT ('public'), so a recorded name's counts tell the two routes apart.
 * @param {number} port
 * @param {string} route
 */
function startResolver(port, route) {
  const server = dgram.createSocket('udp4');

  server.on('message', (query, rinfo) => {
    if (route === BROKEN_ROUTE) {
      const { type, end } = parseQuestion(query);
      const typeName = DNS_TYPES[type] ?? String(type);
      brokenServed[typeName] = (brokenServed[typeName] ?? 0) + 1;
      if (typeName === 'AAAA') server.send(dnsResponse(query, end, 2), rinfo.port, rinfo.address);
      return;
    }

    const recorded = recordedAnswer(query, route);
    if (recorded) {
      if (recorded.response === NO_REPLY) return;
      setTimeout(() => server.send(recorded.response, rinfo.port, rinfo.address), recorded.afterMs);
      return;
    }

    const name = questionName(query);
    const upstream = dgram.createSocket('udp4');
    let settled = false;

    const answer = (response, resolved) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // answer() also runs as the upstream's own error handler, and close()
      // throws on a socket that never bound - from inside an error handler
      // nothing catches, so one unlucky query would take the resolver down for
      // the whole run. An uncloseable socket is left to the garbage collector.
      try {
        upstream.close();
      } catch {
        // nothing to close
      }
      if (!resolved) dnsAttempts.push({ name, node: rinfo.address, at: new Date().toISOString() });
      server.send(response, rinfo.port, rinfo.address);
    };

    // NXDOMAIN built from the query: same id and question, QR and RCODE 3 set.
    const refuse = () => {
      const response = Buffer.from(query);
      response[2] |= 0x80;
      response[3] = (response[3] & 0xf0) | 0x03;
      answer(response, false);
    };

    // Short, because this is the whole point: an unanswerable name must fail now
    // rather than at whatever deadline the caller happens to carry.
    const timer = setTimeout(refuse, 300);

    upstream.on('error', refuse);
    upstream.on('message', (response) => {
      const rcode = response[3] & 0x0f;
      if (rcode === 0) answer(response, true);
      else refuse();
    });

    upstream.send(query, 53, '127.0.0.11');
  });

  // A dgram socket with no 'error' listener turns any failure into an uncaught
  // exception. The failure that actually happens is the bind - port 53 already
  // held, usually by the previous run's container on its way out - and without a
  // listener the stub dies on a stack trace that mentions neither DNS nor the
  // port, while every node in the fleet silently fails to resolve anything. That
  // reads as a fleet-wide product fault and is nothing of the kind.
  //
  // Fatal on purpose: a resolver that never bound is not a resolver, and the run
  // should say so at startup rather than eighty suites later. Errors after the
  // bind cost one query and are logged, which this handler covers for free.
  let bound = false;
  server.on('error', (error) => {
    if (!bound) {
      console.error(`External HTTP stub resolver could not bind to ${port}: ${error.message}`);
      process.exit(1);
    }
    console.error(`External HTTP stub resolver socket error: ${error.message}`);
  });

  server.bind(port, () => {
    bound = true;
    console.log(`External HTTP stub resolver on port ${port} (${route})`);
  });
}

const PUBLIC_ROUTE_PORT = 5354;

// A resolver whose upstream is gone the way unbound's goes: it leaves every A query unanswered
// and answers every AAAA query SERVFAIL, whatever the name. The aaaa-servfail-dns network shape
// sends a node's own DNS here. Counted by record type.
const BROKEN_ROUTE = 'broken';
const BROKEN_ROUTE_PORT = 5355;
const brokenServed = {};

control.get('/dns-broken-served', (req, res) => {
  res.json(brokenServed);
});

startResolver(53, 'own');
startResolver(PUBLIC_ROUTE_PORT, 'public');
startResolver(BROKEN_ROUTE_PORT, BROKEN_ROUTE);

app.listen(PORT, () => {
  console.log(`External HTTP stub listening on port ${PORT}`);
});

control.listen(CONTROL_PORT, () => {
  console.log(`External HTTP stub control API on port ${CONTROL_PORT}`);
});

// Absent TLS material leaves the listener down rather than failing the stub:
// every other surface here is plain HTTP, and a fleet that registers no storage
// link never reaches this one.
const storageCert = `${STORAGE_TLS_DIR}/storage-cert.pem`;
const storageKey = `${STORAGE_TLS_DIR}/storage-key.pem`;
if (fs.existsSync(storageCert) && fs.existsSync(storageKey)) {
  const server = https.createServer(
    { cert: fs.readFileSync(storageCert), key: fs.readFileSync(storageKey) },
    storage,
  );
  server.on('error', (error) => {
    console.error(`External HTTP stub Flux storage error: ${error.message}`);
  });
  server.listen(STORAGE_PORT, () => {
    console.log(`External HTTP stub Flux storage on port ${STORAGE_PORT}`);
  });
} else {
  console.log(`External HTTP stub Flux storage off: no TLS material in ${STORAGE_TLS_DIR}`);
}

const faultsCert = `${STORAGE_TLS_DIR}/faults-cert.pem`;
const faultsKey = `${STORAGE_TLS_DIR}/faults-key.pem`;
if (fs.existsSync(faultsCert) && fs.existsSync(faultsKey)) {
  const server = https.createServer({ cert: fs.readFileSync(faultsCert), key: fs.readFileSync(faultsKey) }, serveRegistry);
  server.on('error', (error) => {
    console.error(`External HTTP stub registry faults error: ${error.message}`);
  });
  server.listen(REGISTRY_FAULTS_PORT, () => {
    console.log(`External HTTP stub registry faults on port ${REGISTRY_FAULTS_PORT}, passing to ${REGISTRY_ORIGIN}`);
  });
} else {
  console.log(`External HTTP stub registry faults off: no TLS material in ${STORAGE_TLS_DIR}`);
}
