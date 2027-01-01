const crypto = require('crypto');
const express = require('express');
const secp256k1 = require('secp256k1');
const fs = require('fs');
const path = require('path');
const zmq = require('zeromq');

const app = express();
app.use(express.json());

if (process.env.FLUX_TEST_HARNESS !== 'true') {
  console.error('FLUX_TEST_HARNESS=true is required. This stub must only run inside the test harness.');
  process.exit(1);
}

const FLUXD_PORT = Number(process.env.FLUXD_PORT) || 16124;
// The port fluxd publishes in fluxd.json to a node whose unit passes the node key
// as a credential. It differs from FLUXD_PORT, fluxd's default, so a node that
// reaches fluxd here can only have read the published port.
const FLUXD_PUBLISHED_PORT = Number(process.env.FLUXD_PUBLISHED_PORT) || 16125;
const BENCHD_PORT = Number(process.env.BENCHD_PORT) || 16224;
const CONTROL_PORT = Number(process.env.CONTROL_PORT) || 18232;

// Reported software versions — single source of truth so every RPC stays consistent
// and a version bump is a one-line change. BENCH_VERSION must satisfy FluxOS's
// config.minimumFluxBenchAllowedVersion (currently 6.2.0) or the node DOS-flags itself.
const DAEMON_VERSION = 6010050;
const DAEMON_PROTOCOL_VERSION = 170019;
const DAEMON_WALLET_VERSION = 60000;
const DAEMON_SUBVERSION = '/Flux:6.1.0/';
const BENCH_VERSION = '6.3.1';
const FLUX_VERSION = '8.0.0';

// No fallback on purpose. This was a third copy of the chain start and it was
// the stale one, so any path that started the stub without the variable put the
// whole chain below the v8 fork and ran every suite on the pre-fork branch of
// every rule keyed on it - silently, and looking exactly like a product bug.
// The chain start has one home (runner/framework/chain-start.cjs) and test-env
// always passes it; a stub started without it is misconfigured, not defaulted.
if (!process.env.INITIAL_HEIGHT) {
  throw new Error('daemon-stub: INITIAL_HEIGHT is required - the chain start comes from runner/framework/chain-start.cjs, never from a default here');
}
let currentHeight = Number(process.env.INITIAL_HEIGHT);
// The block every listed node last confirmed in until it confirms here: the chain's
// start, so each starts within its confirmation expiry, as a listed node is.
const CHAIN_START_HEIGHT = currentHeight;
let deterministicNodeList = [];
let originalNodeList = [];
let pendingBlocks = [];
// The active chain's hash at each height a fork replaced; every other height is
// `000000000000stub<height>`.
const forkedHashes = new Map();
// Headers of the blocks a fork left behind, hash -> { height, previousblockhash }:
// fluxd keeps a stale branch's headers and answers getblockheader for them.
const staleHeaders = new Map();
let forkCount = 0;
let mempool = [];

function hashAt(height) {
  return forkedHashes.get(height) ?? `000000000000stub${height}`;
}

// An error a handler throws to answer with fluxd's RPC error code; any other
// throw answers -1.
function rpcError(code, message) {
  return Object.assign(new Error(message), { rpcCode: code });
}

// height -> block time, epoch seconds. A block's time is fixed when it is mined,
// or when it is first asked about if it predates this stub, and every later read
// returns the same value - as the chain does, where every node reads one header
// time for a block whenever it fetches it.
const blockTimes = new Map();

function blockTimeOf(height) {
  if (!blockTimes.has(height)) blockTimes.set(height, Math.floor(Date.now() / 1000));
  return blockTimes.get(height);
}

const nodeStatusOverrides = new Map();
// ip -> { namesCollateral }: every call answers -28, as a fluxd loading its chain
// does; namesCollateral answers getfluxnodestatus with LOADING_CHAIN and the
// node's collateral, as a fluxd that reports its status while loading does.
const rpcFailures = new Map();
// Decryptions fluxbench refuses: { appName, key (one spec's wrapped key) or null, ip or null }.
const decryptRefusals = [];
// ip -> Map(method -> Set(resolve)). A held method does not answer until the suite
// releases it. Failing an RPC ends the operation waiting on it; holding one keeps
// that operation open, which is how a suite decides when it is in flight.
const rpcHolds = new Map();
// One method failing for one node: ip -> method -> how many more calls fail.
const rpcMethodFailures = new Map();
// ip -> false. Absent means ArcaneOS, which is what 85% of the real fleet runs
// and what every suite that does not care about this should see: a node reading
// systemsecure=true is never a residential-DOS target.
const nonArcaneNodes = new Map();
// Listed ips of nodes whose benchmark has not finished: fluxbench reports it
// running and signs no confirmation for them.
const benchmarksRunning = new Set();
// What stands in for the key behind fluxbench's encryptmessage on every Arcane node.
const STUB_NODE_AUTH_KEY = 'harness-node-auth';
const requestJournal = [];
// real ip -> the login (`user:password`) fluxd accepts from that node, as fluxd's
// cookie: a node with one is answered 401 without it. Other nodes are not asked
// for a login.
const fluxdLogins = new Map();
// real ip -> refusals held unanswered until released (DELETE /fluxd-refusals/hold).
const refusalHolds = new Map();
const MAX_JOURNAL_SIZE = 10000;

const seededAddressDeltas = [];
const seededAddressTxids = [];
const seededTransactions = new Map();

const fixturesDir = process.env.FIXTURES_DIR || path.join(__dirname, '..', 'fixtures');

const NODE_COUNT = Number(process.env.NODE_COUNT) || 16;

// Default-base baseline from the committed fixture. The harness assigns per-run
// addresses and POSTs the rendered list to /set-node-list (which also resets this
// baseline), so the IP convention lives only in runner/framework/subnet-config.js.
try {
  const listPath = path.join(fixturesDir, 'deterministic-list.json');
  if (fs.existsSync(listPath)) {
    const fullList = JSON.parse(fs.readFileSync(listPath, 'utf-8'));
    originalNodeList = fullList.slice(0, NODE_COUNT);
    deterministicNodeList = [...originalNodeList];
  }
} catch (e) {
  console.error('Failed to load deterministic list:', e.message);
}

// -- Node keys and runtime key certificates --
//
// fluxd holds each node's node key and certifies the key FluxOS signs with
// (`certifyruntimekey`): "this key speaks for this collateral until this time",
// signed by the node key in use, under the label FLUXRTK1. A node certifies only
// while the suite says its fluxd does: a fluxd before the identity release has no
// such command, and a node beside it signs with its configured key.
//
// Real fluxd answers certifyruntimekey on fluxos.sock alone; here it is answered
// over the RPC port, the one a harness node reaches fluxd on.
const RUNTIME_KEY_LABEL = Buffer.from('FLUXRTK1', 'ascii');
// The chain every identity signature names, as an identity-release fluxd reports it
// (getblockchaininfo `chain_id`). The harness's own certificates use the same file.
const { chainId: CHAIN_ID } = require('./chain-id.json');
// By node IP: the chain its fluxd is on, where not CHAIN_ID - a fluxd on a fork.
const nodeChains = new Map();
const chainOf = (ip) => nodeChains.get(ip) ?? CHAIN_ID;
// fluxd's certificate life.
const CERTIFICATE_LIFE_S = 7 * 24 * 60 * 60;
// Each key fixture's private key, by its public key.
const privateKeyOf = new Map();
try {
  const keysDir = path.join(fixturesDir, 'keys');
  for (const file of fs.readdirSync(keysDir)) {
    const key = JSON.parse(fs.readFileSync(path.join(keysDir, file), 'utf-8'));
    if (key.pubkey && key.privkey) privateKeyOf.set(key.pubkey, Buffer.from(key.privkey, 'hex'));
  }
} catch (e) {
  console.error('Failed to load key fixtures:', e.message);
}
// Node IPs whose fluxd is a release with neither getindexinfo nor getzmqnotifications,
// so their FluxOS reads its indexes and ZMQ endpoints from flux.conf.
const releasedFluxdNodes = new Set();
// Node IPs whose fluxd certifies: of the identity release, which reports the identity
// upgrade in getblockchaininfo.
const certifyingNodes = new Set();
// The identity upgrade's activation height on this chain.
let identityActivationHeight = 0;
// The identity upgrade's branch id, which getblockchaininfo's `features.identity` carries.
const IDENTITY_BRANCH_ID = '76b809bb';
// By node IP: how long the certificates fluxd gives it last, in seconds, where not CERTIFICATE_LIFE_S.
const certificateLives = new Map();
// Node IPs whose fluxd refuses to certify, as one whose key store will not sign does.
const certifyRefused = new Set();
// A node key set but not yet in force, by node IP: {pubkey, privkey, since}.
const pendingNodeKeys = new Map();

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest();
}

/**
 * fluxd's certificate for a runtime key: the expiry (uint32 little-endian), then the
 * node key's compact signature over SHA256d(FLUXRTK1 || chain || SHA256(txid reversed ||
 * index uint32LE || runtime key || expiry)).
 * @param {{txhash: string, outidx: string|number}} node
 * @param {string} runtimeKey Compressed, hex.
 * @param {Buffer} privateKey The node key.
 * @param {number} notAfter Unix seconds.
 * @param {string} chainId The chain the node's fluxd is on.
 * @returns {string} Base64, 69 bytes.
 */
function runtimeCertificate(node, runtimeKey, privateKey, notAfter, chainId) {
  const index = Buffer.alloc(4);
  index.writeUInt32LE(Number(node.outidx));
  const expiry = Buffer.alloc(4);
  expiry.writeUInt32LE(notAfter);
  const covered = sha256(Buffer.concat([
    Buffer.from(node.txhash, 'hex').reverse(), index, Buffer.from(runtimeKey, 'hex'), expiry,
  ]));
  const digest = sha256(sha256(Buffer.concat([RUNTIME_KEY_LABEL, Buffer.from(chainId, 'hex'), covered])));
  const { signature, recid } = secp256k1.ecdsaSign(digest, privateKey);
  return Buffer.concat([expiry, Buffer.from([31 + recid]), Buffer.from(signature)]).toString('base64');
}

function nodeBySourceIp(sourceIp) {
  const clean = sourceIp.replace('::ffff:', '');
  const listed = deterministicNodeList.find((n) => n.ip.split(':')[0] === clean);
  if (listed) return listed;
  const moved = movedNodes.get(clean);
  if (moved) {
    return deterministicNodeList.find((n) => n.ip.split(':')[0] === moved)
      || originalNodeList.find((n) => n.ip.split(':')[0] === moved) || null;
  }
  // A node that has really moved arrives from its NEW address while its list entry
  // still says where it was - which is exactly the state an address change puts it
  // in, before the chain catches up. It is the same node, and failing to recognise
  // it here costs it its own identity: every answer about it falls back to the
  // not-found defaults, so it reads its own address as 127.0.0.1, decides it is not
  // in the confirmed list, and skips the availability check that would have told it
  // what happened.
  for (const [realIp, override] of reportedAddresses) {
    if (String(override.reported).split(':')[0] === clean) {
      return deterministicNodeList.find((n) => n.ip.split(':')[0] === realIp) || null;
    }
  }
  // A node fluxd has decided a new address for calls from it.
  for (const [realIp, decided] of decidedAddresses) {
    if (decided.address === clean) return deterministicNodeList.find((n) => n.ip.split(':')[0] === realIp) || null;
  }
  // Nor is it anyone else once it is told a further move: until its container
  // moves again it still arrives from the address it was moved to before.
  for (const [realIp, former] of formerReportedAddresses) {
    if (former.has(clean)) return deterministicNodeList.find((n) => n.ip.split(':')[0] === realIp) || null;
  }
  // A machine running on another node's collateral is answered as that node: its
  // collateral, its status and its list entry are the ones the chain holds.
  const alias = collateralAliases.get(clean);
  if (alias) return deterministicNodeList.find((n) => n.ip.split(':')[0] === alias) || null;
  // A node the list no longer holds is still the machine it was: its own daemon
  // and benchmark answer with its collateral, key and address. Only the list,
  // and what a mined confirmation changes, leave it out.
  return originalNodeList.find((n) => n.ip.split(':')[0] === clean) || null;
}

// Nodes whose container a suite moved: the address it now holds -> the address
// its list entry carries. Its requests from there are that node's, whatever its
// answers are moved to.
const movedNodes = new Map();

// Machines that run on another node's collateral: real ip -> the real ip of the
// listed node they run as. Each is a machine of its own all the same, so what its
// benchmark measures, and what its confirmation carries, is its own address.
const collateralAliases = new Map();

// The address benchmark measures for the machine a request comes from, or null
// when it is not one running on another node's collateral.
function aliasedOwnAddress(sourceIp, node) {
  const clean = sourceIp.replace('::ffff:', '');
  if (!collateralAliases.has(clean) || !node) return null;
  const [, port] = node.ip.split(':');
  return port ? `${clean}:${port}` : clean;
}

// Where a node really is, versus where the network is told it is.
//
// A node's list entry carries ONE address and the stub uses it for two different
// jobs: matching the address a request ARRIVES from, to work out whose request it
// is, and answering every chain-facing question about where that node lives.
// Moving the second by editing the entry breaks the first - the node stops being
// findable by its own requests - so the override sits beside the list, keyed by
// where the node really is, and only the ANSWERS move. The container keeps its
// address and nothing is renumbered underneath it.
//
// Every answer that names a node's address reads through here: getbenchmarks
// (which is what a node's own getLocalSocketAddress reads, and so what it believes
// about itself), getpublicip, its status, and the deterministic list the network is
// served. One dial rather than one per RPC - a suite that moves an address means
// all of them, and a per-RPC dial is how a suite comes to move an answer the
// product never reads.
const reportedAddresses = new Map(); // real ip -> { reported, scope }
// real ip -> the decided_address fluxd reports for the node: { address, peers, changed }.
// Only a node given one is beside a fluxd that decides addresses.
const decidedAddresses = new Map();
// The addresses each node was reported at before the one it is reported at now:
// real ip -> Set of ips.
const formerReportedAddresses = new Map();

// Reports the node at real ip `key` at `override`, keeping the address it was
// reported at before as one of its own.
function reportAddress(key, override) {
  const before = reportedAddresses.get(key);
  if (before && before.reported !== override.reported) {
    if (!formerReportedAddresses.has(key)) formerReportedAddresses.set(key, new Set());
    formerReportedAddresses.get(key).add(String(before.reported).split(':')[0]);
  }
  reportedAddresses.set(key, override);
}

// Two facts, and a real address change separates them for as long as it takes the
// chain to catch up: where the network says the node lives, and what benchmark's
// public-IP probe reads right now. `all` moves both. `publicip` moves only the
// probe - benchmark still reports the old address as the node's own, the node is
// still listed there, and only getpublicip has noticed. That is the state a node
// is actually in when its address moves, and it is what lets it detect the move at
// all: the two answers disagreeing IS the detection. `benchmark` is the state after
// it: benchmark reports the new address as the node's own, and the network still
// lists it at the old one.
function overrideFor(node) {
  if (!node) return null;
  return reportedAddresses.get(node.ip.split(':')[0]) || null;
}

// Where the chain lists the node at real ip `key`, or null where it lists it at
// its own address: an `all` override's address, or the one a mined confirmation
// listed it at while benchmark reports another. What benchmark reports never
// moves it; only a mined confirmation does.
function listedAddressFor(key) {
  const o = reportedAddresses.get(key);
  if (!o) return null;
  return o.scope === 'all' ? o.reported : (o.listed ?? null);
}

// The address the network believes this node has.
function reportedAddressOf(node) {
  if (!node) return null;
  return listedAddressFor(node.ip.split(':')[0]) ?? node.ip;
}

// The address benchmark tells the node it has. Moves under `benchmark` and `all`. A
// `benchmarkPort` is the port benchmark still reports while the node's confirmation
// carries another: FluxBench reads FluxOS's port at each countersign, and its report
// lags it.
function benchmarkAddressOf(node) {
  if (!node) return null;
  const o = overrideFor(node);
  if (!o || (o.scope !== 'all' && o.scope !== 'benchmark')) return node.ip;
  return o.benchmarkPort ? `${o.reported.split(':')[0]}:${o.benchmarkPort}` : o.reported;
}

// What benchmark's public-IP probe answers, which moves under either scope.
function publicIpAnswerFor(node) {
  if (!node) return null;
  const o = overrideFor(node);
  return (o ? o.reported : node.ip).split(':')[0];
}

// Nodes hidden from their PEERS' view of the network, but never from their own.
//
// This is what makes a node unreachable to the fleet deterministically. Asked
// whether it can reach a node, a peer consults its node list FIRST and answers
// "not available" outright when the address is not in it - no probe, no timeout,
// no dependence on how fast anything answers. Blocking packets instead only makes
// the probe slow, and a slow probe is a different answer from an absent one: the
// asker times out on the PEER and never learns it is unreachable.
//
// The node still sees ITSELF, because it has its own confirmed-list gate to pass
// before it will run the availability check at all. Hiding it from everyone,
// itself included, stops the check ever running.
const hiddenFromPeers = new Set(); // real ip -> hidden from other nodes' lists
// Nodes benchmark has no address for, as fluxbench has none when no public-IP
// service answers it: getbenchmarks reports none and getpublicip fails.
const unresolvedNodes = new Set(); // real ip

// The list as a given requester sees it: every entry at its reported address,
// minus any node hidden from that requester. A run with nothing hidden and nothing
// moved serves the very same objects it always did.
function publishedNodeList(sourceIp) {
  const asker = sourceIp ? sourceIp.replace('::ffff:', '') : null;
  const visible = hiddenFromPeers.size
    ? deterministicNodeList.filter((n) => {
      const ip = n.ip.split(':')[0];
      return !hiddenFromPeers.has(ip) || ip === asker;
    })
    : deterministicNodeList;
  return publishReported(visible);
}

function publishReported(list) {
  return list.map((n) => {
    const listedAt = listedAddressFor(n.ip.split(':')[0]);
    const pending = pendingNodeKeys.get(n.ip.split(':')[0]);
    const entry = pending
      ? { ...withLastConfirmed(n), identity_pending_node_pubkey: pending.pubkey }
      : withLastConfirmed(n);
    return listedAt ? { ...entry, ip: listedAt } : entry;
  });
}

/**
 * The address-index deltas of the blocks this stub has built: one per output
 * paying a requested address, with the transaction's position in its block as
 * `blockindex`, as fluxd reports them.
 * @param {{addresses?: string[], start?: number, end?: number}} query
 * @returns {object[]}
 */
// A transaction in a mined block, as fluxd's txindex answers it verbosely: with its
// block, and each input's address as the spent index gives it.
function minedTransaction(txid) {
  // eslint-disable-next-line no-restricted-syntax
  for (const block of pendingBlocks) {
    const tx = (block.tx || []).find((t) => t.txid === txid);
    if (tx) {
      return {
        ...tx,
        height: block.height,
        blockhash: block.hash,
        confirmations: currentHeight - block.height + 1,
        time: block.time,
        blocktime: block.time,
      };
    }
  }
  return null;
}

function blockAddressDeltas({ addresses = [], start = 0, end = Infinity }) {
  const wanted = new Set(addresses);
  const deltas = [];
  pendingBlocks
    .filter((block) => block.height >= start && block.height <= end)
    .sort((a, b) => a.height - b.height)
    .forEach((block) => {
      (block.tx || []).forEach((tx, blockindex) => {
        (tx.vout || []).forEach((vout, index) => {
          const address = vout.scriptPubKey?.addresses?.[0];
          if (!wanted.has(address)) return;
          deltas.push({
            satoshis: vout.valueSat, txid: tx.txid, index, blockindex, height: block.height, address,
          });
        });
      });
    });
  return deltas;
}

// Nodes whose daemon is behind the chain's tip, as one catching up or
// re-syncing is: real ip -> the height it holds as its own.
const daemonsBehind = new Map();

// The height the daemon serving `sourceIp` holds: its own while it is behind,
// the chain's tip otherwise.
function localHeightFor(sourceIp) {
  const node = sourceIp ? nodeBySourceIp(sourceIp) : null;
  const behind = node ? daemonsBehind.get(node.ip.split(':')[0]) : undefined;
  return behind === undefined ? currentHeight : Math.min(behind, currentHeight);
}

const rpcHandlers = {
  certifyruntimekey: (params, sourceIp) => {
    const ip = sourceIp.replace('::ffff:', '');
    if (!certifyingNodes.has(ip)) throw rpcError(-32601, 'Method not found');
    const runtimeKey = params[0];
    if (typeof runtimeKey !== 'string' || !/^0[23][0-9a-f]{64}$/.test(runtimeKey)) {
      throw rpcError(-8, 'not a compressed public key');
    }
    if (certifyRefused.has(ip)) throw rpcError(-1, 'the key store did not sign');
    const node = nodeBySourceIp(sourceIp);
    const privateKey = node && privateKeyOf.get(node.pubkey);
    if (!privateKey) throw rpcError(-1, 'this daemon holds no node key');
    const notAfter = Math.floor(Date.now() / 1000) + (certificateLives.get(ip) ?? CERTIFICATE_LIFE_S);
    const answer = {
      collateral: `${node.txhash}:${Number(node.outidx)}`,
      node_pubkey: node.pubkey,
      not_after: notAfter,
      certificate: runtimeCertificate(node, runtimeKey, privateKey, notAfter, chainOf(ip)),
    };
    const pending = pendingNodeKeys.get(node.ip.split(':')[0]);
    if (pending) {
      answer.pending_node_pubkey = pending.pubkey;
      answer.pending_since = pending.since;
      answer.pending_certificate = runtimeCertificate(node, runtimeKey, pending.privkey, notAfter, chainOf(ip));
    }
    return answer;
  },

  // headers is the chain's tip whatever the daemon holds: a daemon behind it
  // knows the headers before it has the blocks.
  getblockchaininfo: (params, sourceIp) => ({
    chain: 'main',
    blocks: localHeightFor(sourceIp),
    headers: currentHeight,
    bestblockhash: hashAt(localHeightFor(sourceIp)),
    difficulty: 1000,
    verificationprogress: 1,
    chainwork: '0000000000000000000000000000000000000000000000000000000000000001',
    ...(certifyingNodes.has(sourceIp.replace('::ffff:', '')) ? { chain_id: chainOf(sourceIp.replace('::ffff:', '')) } : {}),
    features: certifyingNodes.has(sourceIp.replace('::ffff:', ''))
      ? {
        identity: {
          name: 'Identity',
          activationheight: identityActivationHeight,
          status: localHeightFor(sourceIp) >= identityActivationHeight ? 'active' : 'pending',
          branchid: IDENTITY_BRANCH_ID,
        },
      }
      : {},
  }),

  getblockcount: (params, sourceIp) => localHeightFor(sourceIp),

  getindexinfo: (params, sourceIp) => {
    if (releasedFluxdNodes.has(sourceIp.replace('::ffff:', ''))) throw rpcError(-32601, 'Method not found');
    return {
      addressindex: { synced: true, best_block_height: currentHeight },
      spentindex: { synced: true, best_block_height: currentHeight },
      timestampindex: { synced: true, best_block_height: currentHeight },
    };
  },

  getzmqnotifications: (params, sourceIp) => {
    if (releasedFluxdNodes.has(sourceIp.replace('::ffff:', ''))) throw rpcError(-32601, 'Method not found');
    return zmqNotificationsFor(sourceIp);
  },

  getinfo: () => ({
    version: DAEMON_VERSION,
    protocolversion: DAEMON_PROTOCOL_VERSION,
    walletversion: DAEMON_WALLET_VERSION,
    balance: 0,
    blocks: currentHeight,
    timeoffset: 0,
    connections: deterministicNodeList.length,
    proxy: '',
    difficulty: 1000,
    testnet: false,
    errors: '',
  }),

  getnetworkinfo: (params, sourceIp) => {
    const node = sourceIp ? nodeBySourceIp(sourceIp) : null;
    const decided = node ? decidedAddresses.get(node.ip.split(':')[0]) : undefined;
    return {
      version: DAEMON_VERSION,
      subversion: DAEMON_SUBVERSION,
      protocolversion: DAEMON_PROTOCOL_VERSION,
      localservices: '0000000000000005',
      timeoffset: 0,
      connections: deterministicNodeList.length,
      networks: [],
      relayfee: 0.000001,
      localaddresses: [],
      // A fluxd that decides addresses (9.2.0) reports the one its peers see the
      // node at; one that does not reports no such field.
      ...(decided ? { decided_address: decided } : {}),
    };
  },

  getpeerinfo: () => [],

  getchaintips: () => [
    { height: currentHeight, hash: hashAt(currentHeight), branchlen: 0, status: 'active' },
  ],

  getbestblockhash: (params, sourceIp) => hashAt(localHeightFor(sourceIp)),

  getblockhash: (params) => {
    const height = params[0];
    const pending = pendingBlocks.find((b) => b.height === height);
    return pending?.hash ?? hashAt(height);
  },

  // A height above the asking node's chain is refused as fluxd refuses it.
  getblock: (params, sourceIp) => {
    const hashOrHeight = params[0];
    const verbosity = params[1] || 1;
    const asNum = Number(hashOrHeight);
    const byHeight = typeof hashOrHeight === 'number' || /^\d{1,12}$/.test(String(hashOrHeight));
    if (byHeight && asNum > localHeightFor(sourceIp)) throw rpcError(-8, 'Block height out of range');

    const pending = pendingBlocks.find((b) => b.height === asNum || b.height === hashOrHeight || b.hash === hashOrHeight);
    if (pending) {
      const fluxnodeTxs = verbosity === 2 ? fluxnodeTxsAt(pending.height) : [];
      return {
        ...pending,
        // Read live: the chain moves on after a block is pushed.
        confirmations: currentHeight - pending.height + 1,
        ...(fluxnodeTxs.length ? { tx: [...(pending.tx || []), ...fluxnodeTxs] } : {}),
      };
    }

    const height = !Number.isNaN(asNum) ? asNum : currentHeight;
    const block = {
      hash: hashAt(height),
      confirmations: currentHeight - height + 1,
      size: 1000,
      height,
      version: 4,
      merkleroot: '0000000000000000000000000000000000000000000000000000000000000000',
      tx: [],
      time: blockTimeOf(height),
      nonce: 0,
      difficulty: 1000,
      previousblockhash: height > 0 ? hashAt(height - 1) : undefined,
      nextblockhash: height < currentHeight ? hashAt(height + 1) : undefined,
    };

    if (verbosity === 2) {
      block.tx = fluxnodeTxsAt(height);
    }

    return block;
  },

  getblockheader: (params) => {
    const hash = params[0];
    const stale = staleHeaders.get(hash);
    if (stale) {
      return {
        hash, confirmations: -1, height: stale.height, version: 4, previousblockhash: stale.previousblockhash, time: blockTimeOf(stale.height),
      };
    }
    const pending = pendingBlocks.find((b) => b.hash === hash);
    const forkedHeight = [...forkedHashes].find(([, forked]) => forked === hash)?.[0];
    const stubHeight = /stub(\d+)$/.exec(hash);
    const height = pending?.height ?? forkedHeight ?? (stubHeight ? Number(stubHeight[1]) : currentHeight);
    return {
      hash,
      confirmations: currentHeight - height + 1,
      height,
      version: 4,
      previousblockhash: pending?.previousblockhash ?? hashAt(height - 1),
      time: blockTimeOf(height),
    };
  },

  getmempoolinfo: () => ({ size: 0, bytes: 0, usage: 0 }),
  getrawmempool: () => [...mempool, ...pooledConfirmationTxids.values()],

  viewdeterministicfluxnodelist: (params, sourceIp) => publishedNodeList(sourceIp),

  getfluxnodestatus: (params, sourceIp) => {
    const node = nodeBySourceIp(sourceIp);
    const clean = sourceIp.replace('::ffff:', '');
    const override = nodeStatusOverrides.get(clean);
    return {
      status: override?.status ?? 'CONFIRMED',
      collateral: node ? node.collateral : 'COutPoint(0000000000000000000000000000000000000000000000000000000000000000, 0)',
      txhash: node ? node.txhash : '0000000000000000000000000000000000000000000000000000000000000000',
      outidx: node ? node.outidx : '0',
      ip: node ? reportedAddressOf(node) : '127.0.0.1',
      network: '',
      added_height: node ? node.added_height : currentHeight - 1000,
      confirmed_height: node ? node.confirmed_height : currentHeight - 500,
      last_confirmed_height: node ? withLastConfirmed(node).last_confirmed_height : currentHeight - 10,
      last_paid_height: node ? node.last_paid_height : currentHeight - 100,
      tier: node ? node.tier : 'CUMULUS',
      payment_address: node ? node.payment_address : 'stub-payment-address',
      pubkey: node ? node.pubkey : 'stub-pubkey',
      activesince: node ? String(node.activesince) : String(Math.floor(Date.now() / 1000) - 86400),
      lastpaid: node ? String(node.lastpaid) : String(Math.floor(Date.now() / 1000) - 3600),
      amount: '1000.00',
      rank: node ? node.rank : 1,
      node_pubkey: node ? node.pubkey : 'stub-pubkey',
      ...(node && pendingNodeKeys.has(node.ip.split(':')[0])
        ? { identity_pending_node_pubkey: pendingNodeKeys.get(node.ip.split(':')[0]).pubkey }
        : {}),
    };
  },

  getfluxnodecount: () => ({
    total: deterministicNodeList.length,
    stable: deterministicNodeList.length,
    enabled: deterministicNodeList.length,
    'inqueue-total': 0,
    'ipv4-total': deterministicNodeList.length,
    'ipv6-total': 0,
    'onion-total': 0,
  }),

  getdoslist: () => [],
  getstartlist: () => [],

  listfluxnodes: (params, sourceIp) => publishedNodeList(sourceIp),

  getrawtransaction: (params) => {
    const txid = params[0];
    const verbose = params[1] || 0;
    if (verbose && seededTransactions.has(txid)) {
      return seededTransactions.get(txid);
    }
    const mined = verbose ? minedTransaction(txid) : null;
    if (mined) return mined;
    if (verbose) {
      const collateralAmounts = { CUMULUS: 1000, NIMBUS: 12500, STRATUS: 40000 };
      const node = deterministicNodeList.find((n) => n.txhash === txid);
      const outidx = node ? Number(node.outidx) : 0;
      const amount = node ? (collateralAmounts[node.tier] || 1000) : 0;
      const vout = [];
      for (let i = 0; i <= outidx; i++) {
        vout.push({
          value: i === outidx ? amount : 0,
          n: i,
          scriptPubKey: { addresses: [node ? node.payment_address : 'stub-address'] },
        });
      }
      return {
        txid,
        version: 1,
        locktime: 0,
        vin: [],
        vout,
        blockhash: hashAt(currentHeight),
        confirmations: 1,
        time: Math.floor(Date.now() / 1000),
        blocktime: Math.floor(Date.now() / 1000),
      };
    }
    return '0100000000000000000000';
  },

  // A confirmation carries the address fluxbench measured for the node, and the
  // next block mines it: the node's list entry and status move there then. It is
  // answered as fluxd answers, with its txid, and held in the mempool until mined.
  // Under FLUXD_CONFIRMATION_RULES it is refused as fluxd's mempool refuses one:
  // while the node has one pooled, to another address under
  // CONFIRM_ADDRESS_CHANGE_BLOCKS after its last, to the same address under
  // CONFIRM_SAME_ADDRESS_BLOCKS. fluxbench signs it only once its benchmark has
  // finished and passed, and a benchmark does not pass while the node's FluxOS
  // refuses its login phrase, as it does out of service.
  createconfirmationtransaction: async (params, sourceIp) => {
    const node = nodeBySourceIp(sourceIp);
    if (!node) return { status: 'Fail to send', txid: '', raw: '' };
    const o = overrideFor(node);
    const realIp = node.ip.split(':')[0];
    const aliased = aliasedOwnAddress(sourceIp, node);
    const address = aliased ?? (o ? o.reported : node.ip);
    const benchmark = await benchmarkVerdict(node, sourceIp, address);
    if (benchmark !== 'complete') {
      throw rpcError(-25, `Benchmark failed to sign new confirmation transaction: Benchmarking hasn't completed, please wait until benchmarking has completed. Current status : ${benchmark}\n`);
    }
    confirmationsSent += 1;
    const txid = `stubconfirm${currentHeight + 1}n${confirmationsSent}${node.txhash}`;
    if (FLUXD_CONFIRMATION_RULES && confirmationRefusal(node, address)) {
      console.log(`Confirmation of ${address} for ${realIp} refused: ${confirmationRefusal(node, address)}`);
      return { status: 'Fail to send', txid, raw: 'stub-confirmation-tx-hex' };
    }
    pendingConfirmations.set(realIp, address);
    pooledConfirmationTxids.set(realIp, txid);
    pooledConfirmationSeconds.set(realIp, signedSecond());
    if (aliased) confirmationsFromAliases.add(realIp);
    else confirmationsFromAliases.delete(realIp);
    return { status: 'Successfully Sent', txid, raw: 'stub-confirmation-tx-hex' };
  },

  // A confirmation handed to the node's fluxd again. fluxd announces a transaction its
  // mempool already holds to its peers once more and answers its txid; one it does not
  // hold it would have to take afresh, which this stub does not do.
  sendrawtransaction: (params, sourceIp) => {
    const node = nodeBySourceIp(sourceIp);
    const txid = node ? pooledConfirmationTxids.get(node.ip.split(':')[0]) : null;
    if (params[0] !== 'stub-confirmation-tx-hex' || !txid) throw rpcError(-25, 'Missing inputs');
    return txid;
  },

  getaddressbalance: () => ({ balance: 0, received: 0 }),
  getaddressutxos: () => [],
  getaddresstxids: () => (seededAddressTxids.length > 0 ? seededAddressTxids : []),
  getaddressdeltas: (params) => [...seededAddressDeltas, ...blockAddressDeltas(params[0] || {})],

  listunspent: () => [],
  validateaddress: (params) => ({
    isvalid: true,
    address: params[0],
    ismine: false,
    iswatchonly: false,
    isscript: false,
  }),

  signmessage: (params) => `stub-signature-for-${params[1]}`,

  getconnectioncount: () => deterministicNodeList.length,
  getdifficulty: () => 1000,
  getmininginfo: () => ({ blocks: currentHeight, difficulty: 1000, networkhashps: 0 }),
  getblocksubsidy: () => ({ miner: 37.5, founders: 0 }),

  getspentinfo: () => null,
  gettxout: () => null,

  help: () => 'Flux daemon stub - all methods stubbed for E2E testing',
  stop: () => 'Flux daemon stopping (stub)',
};

const benchHandlers = {
  getbenchmarks: (params, sourceIp) => {
    const node = nodeBySourceIp(sourceIp);
    const tier = node ? node.tier.toLowerCase() : 'cumulus';
    const specs = {
      cumulus: { cores: 4, ram: 7.5, ssd: 240, hdd: 0, ddwrite: 200, eps: 500, ping: 5, download_speed: 200, upload_speed: 100 },
      nimbus: { cores: 8, ram: 31, ssd: 480, hdd: 0, ddwrite: 300, eps: 1000, ping: 3, download_speed: 500, upload_speed: 250 },
      stratus: { cores: 16, ram: 62, ssd: 960, hdd: 0, ddwrite: 400, eps: 2000, ping: 2, download_speed: 1000, upload_speed: 500 },
    };
    const s = specs[tier] || specs.cumulus;
    const unresolved = node && unresolvedNodes.has(node.ip.split(':')[0]);
    return {
      ipaddress: unresolved ? '' : (node ? (aliasedOwnAddress(sourceIp, node) ?? benchmarkAddressOf(node)) : '127.0.0.1'),
      cores: s.cores,
      ram: s.ram,
      ssd: s.ssd,
      hdd: s.hdd,
      ddwrite: s.ddwrite,
      totalstorage: s.ssd + s.hdd,
      disksinfo: [],
      eps: s.eps,
      ping: s.ping,
      download_speed: s.download_speed,
      upload_speed: s.upload_speed,
      bench_version: BENCH_VERSION,
      flux_version: FLUX_VERSION,
      architecture: 'amd64',
      // The ArcaneOS attestation residentialNodeDosService reads. A node absent
      // from the override map is attested.
      systemsecure: !nonArcaneNodes.has(node ? node.ip.split(':')[0] : ''),
      thunder: false,
      real_cores: s.cores,
      speed: 3000,
    };
  },

  getstatus: (params, sourceIp) => {
    const node = nodeBySourceIp(sourceIp);
    return {
      status: 'online',
      benchmarking: node && benchmarksRunning.has(node.ip.split(':')[0]) ? 'running' : 'complete',
      flux: true,
    };
  },

  getpublicip: (params, sourceIp) => {
    const node = nodeBySourceIp(sourceIp);
    if (node && unresolvedNodes.has(node.ip.split(':')[0])) throw new Error('Ipaddress gathered is not valid: ');
    const own = aliasedOwnAddress(sourceIp, node);
    if (own) return own.split(':')[0];
    // fluxbench keeps the address getpublicip measures as its own: getbenchmarks
    // reports it from then on.
    const o = overrideFor(node);
    if (o && o.scope === 'publicip') o.scope = 'benchmark';
    return node ? publicIpAnswerFor(node) : '127.0.0.1';
  },

  getpublickey: (params, sourceIp) => {
    const node = nodeBySourceIp(sourceIp);
    return node ? node.pubkey : 'stub-pubkey';
  },

  getinfo: () => ({
    version: BENCH_VERSION,
    rpcport: BENCHD_PORT,
  }),

  // The known AES key, unless the request matches a refusal (/decrypt-refuse):
  // then the answer fluxbench gives for a key it cannot unwrap.
  decryptrsamessage: (params, sourceIp) => {
    let request = {};
    try {
      request = JSON.parse(params[0]);
    } catch {
      // not a request a refusal can name
    }
    const node = nodeBySourceIp(sourceIp);
    const ip = node ? node.ip.split(':')[0] : null;
    const refused = decryptRefusals.some((refusal) => refusal.appName === request.appName
      && (refusal.key === null || refusal.key === request.message)
      && (refusal.ip === null || refusal.ip === ip));
    if (refused) return JSON.stringify({ status: 'error', message: 'Unable to decrypt the key' });
    return JSON.stringify({
      status: 'ok',
      message: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    });
  },

  // As fluxbench answers on an Arcane node: the same ciphertext for the same
  // identity and message on every node, and none on a node marked not secure.
  encryptmessage: (params, sourceIp) => {
    const node = nodeBySourceIp(sourceIp);
    if (nonArcaneNodes.has(node ? node.ip.split(':')[0] : '')) throw new Error('System not Secure');
    const request = JSON.parse(params[0]);
    const message = crypto.createHmac('sha256', STUB_NODE_AUTH_KEY)
      .update(`${request.fluxID}|${request.appName}|${request.message}`)
      .digest('base64');
    return JSON.stringify({ message, status: 'ok' });
  },

  help: () => 'Flux benchmark stub',
  stop: () => 'Flux benchmark stopping (stub)',
};

// What fluxbench's status is for `node` when it is asked to sign `address`: running
// while its benchmark has not finished, failed_flux when the node's FluxOS does not
// give it a login phrase, complete otherwise. FluxOS is asked where the request came
// from, at FluxOS's port as fluxbench reads it to countersign: the port of `address`.
async function benchmarkVerdict(node, sourceIp, address) {
  if (benchmarksRunning.has(node.ip.split(':')[0])) return 'running';
  const port = String(address).split(':')[1] || '16127';
  const host = sourceIp.replace('::ffff:', '');
  let refusal;
  try {
    const response = await fetch(`http://${host}:${port}/id/loginphrase`, { signal: AbortSignal.timeout(15000) });
    const body = await response.json();
    if (body?.status === 'success') return 'complete';
    refusal = body?.data?.message ?? JSON.stringify(body);
  } catch (error) {
    refusal = error.message;
  }
  console.log(`Confirmation for ${node.ip} not signed: FluxOS answered ${refusal}`);
  return 'failed_flux';
}

// One JSON-RPC request's response object.
async function answerRpc(handlers, request, sourceIp, port) {
  const { method, params, id } = request ?? {};
  const cleanIp = sourceIp.replace('::ffff:', '');

  if (!method) {
    return { body: { result: null, error: { code: -32600, message: 'Missing method' }, id } };
  }

  requestJournal.push({
    method, sourceIp: cleanIp, port, timestamp: Date.now(),
  });
  if (requestJournal.length > MAX_JOURNAL_SIZE) requestJournal.shift();

  if (rpcFailures.has(cleanIp)) {
    const statusAsked = method.toLowerCase() === 'getfluxnodestatus';
    if (statusAsked && rpcFailures.get(cleanIp).namesCollateral) {
      const node = nodeBySourceIp(cleanIp);
      return { body: { result: { status: 'LOADING_CHAIN', collateral: node?.collateral ?? null }, error: null, id } };
    }
    return { body: { result: null, error: { code: -28, message: 'Loading block index...' }, id } };
  }

  const lowerMethod = method.toLowerCase();

  const failing = rpcMethodFailures.get(cleanIp);
  if (failing && failing.get(lowerMethod) > 0) {
    failing.set(lowerMethod, failing.get(lowerMethod) - 1);
    return { body: { result: null, error: { code: -1, message: `${lowerMethod} failed by the harness` }, id } };
  }

  const hold = rpcHolds.get(cleanIp)?.get(lowerMethod);
  const released = hold && new Promise((resolve) => { hold.waiters.add(resolve); });
  if (hold && !hold.handled) await released;

  const handler = handlers[lowerMethod];

  if (!handler) {
    console.log(`Unhandled RPC method: ${method} from ${sourceIp}`);
    return { body: { result: null, error: { code: -32601, message: 'Method not found' }, id } };
  }

  try {
    const result = typeof handler === 'function' ? await handler.call(handlers, params || [], sourceIp) : handler;
    if (hold?.handled) await released;
    return { body: { result, error: null, id } };
  } catch (e) {
    console.error(`RPC error for ${method} from ${sourceIp}:`, e.message);
    return { body: { result: null, error: { code: e.rpcCode ?? -1, message: e.message }, id } };
  }
}

// fluxd's HTTP status for a request sent alone: 200 for a result, 400 for an
// invalid request, 404 for an unknown method, 500 for any other error.
function fluxdStatus({ error }) {
  if (!error) return 200;
  if (error.code === -32600) return 400;
  if (error.code === -32601) return 404;
  return 500;
}

// Answered as fluxd answers. A batch is an array of requests, answered 200 by an
// array of their responses in order, each with its own error; an empty batch by
// an empty array. The bench port answers every request sent alone 200, except one
// without a method (400).
async function handleRpc(handlers, req, res, { statusFor } = {}) {
  if (!Array.isArray(req.body)) {
    const { body } = await answerRpc(handlers, req.body, req.ip, req.socket.localPort);
    const status = statusFor ? statusFor(body) : (body.error?.code === -32600 ? 400 : 200);
    return res.status(status).json(body);
  }
  const answers = await Promise.all(req.body.map((request) => answerRpc(handlers, request, req.ip, req.socket.localPort)));
  return res.json(answers.map(({ body }) => body));
}

// The `user:password` of an HTTP Basic Authorization header, or null.
function basicLogin(header) {
  const match = /^Basic (.+)$/.exec(header || '');
  return match ? Buffer.from(match[1], 'base64').toString('utf8') : null;
}

// fluxd refuses a login other than its cookie with 401 and an empty body.
async function refuseUnlessLoggedIn(req, res) {
  const ip = req.ip.replace('::ffff:', '');
  const login = fluxdLogins.get(ip);
  if (login === undefined || basicLogin(req.headers.authorization) === login) return false;
  const held = refusalHolds.get(ip);
  if (held) await new Promise((resolve) => { held.add(resolve); });
  res.status(401).set('WWW-Authenticate', 'Basic realm="jsonrpc"').end();
  return true;
}

// -- Fluxd RPC server: fluxd's default port and the port it publishes --
const fluxd = express();
fluxd.use(express.json());
fluxd.post('/', async (req, res) => {
  try {
    if (await refuseUnlessLoggedIn(req, res)) return;
    await handleRpc(rpcHandlers, req, res, { statusFor: fluxdStatus });
  } catch (err) {
    console.error('fluxd rpc:', err);
  }
});
fluxd.listen(FLUXD_PORT, () => console.log(`Fluxd stub listening on port ${FLUXD_PORT}`));
fluxd.listen(FLUXD_PUBLISHED_PORT, () => console.log(`Fluxd stub listening on port ${FLUXD_PUBLISHED_PORT}`));

// -- Fluxbenchd RPC server --
const benchd = express();
benchd.use(express.json());
benchd.post('/', (req, res) => { handleRpc(benchHandlers, req, res).catch((err) => { console.error('benchd rpc:', err); }); });
benchd.listen(BENCHD_PORT, () => console.log(`Fluxbenchd stub listening on port ${BENCHD_PORT}`));

// Confirmations sent since the last block: real ip -> the address each carries, and
// the txid each is pooled under until mined.
const pendingConfirmations = new Map();
const pooledConfirmationTxids = new Map();
// real ip -> the second its pooled confirmation was signed in
const pooledConfirmationSeconds = new Map();
const signedSecond = () => Math.floor(Date.now() / 1000);
let confirmationsSent = 0;
// real ip -> blocks a node's pooled confirmation stays unmined (/confirmation-hold)
const confirmationHolds = new Map();
// Confirmations the network's mempools hold apart from the node's own fluxd, as one
// relayed to miners before the node's fluxd replaced it: real ip -> { address,
// signedAt, blocks }, mined once `blocks` more blocks have passed, in place of the
// node's own for that block (/confirmation-in-network).
const networkConfirmations = new Map();
// fluxd's mempool rules for a confirmation, applied when FLUXD_CONFIRMATION_RULES is set:
// FLUXNODE_CONFIRM_UPDATE_MIN_HEIGHT_IP_CHANGE_V1 and the same-address reconfirm floor,
// and of two confirmations of one node the one signed in a later second stays: a
// valid one sent while another is pooled takes its place.
const FLUXD_CONFIRMATION_RULES = process.env.FLUXD_CONFIRMATION_RULES === 'true';
const CONFIRM_ADDRESS_CHANGE_BLOCKS = 5;
const CONFIRM_SAME_ADDRESS_BLOCKS = 500;

/**
 * Why fluxd's mempool would refuse a confirmation of `address` for `node` now, or null.
 * @param {object} node The node's list entry.
 * @param {string} address
 * @returns {string|null}
 */
function confirmationRefusal(node, address) {
  const realIp = node.ip.split(':')[0];
  const listed = listedAddressFor(realIp) ?? node.ip;
  const since = currentHeight - (lastConfirmedHeights.get(realIp) ?? 0);
  if (address !== listed && since < CONFIRM_ADDRESS_CHANGE_BLOCKS) return `another address ${since} blocks after its last confirmation`;
  if (address === listed && since <= CONFIRM_SAME_ADDRESS_BLOCKS) return `the listed address ${since} blocks after its last confirmation`;
  if (pendingConfirmations.has(realIp) && signedSecond() <= pooledConfirmationSeconds.get(realIp)) return 'signed no later than the one pooled';
  return null;
}
// Real ips of listed nodes whose pending confirmation another machine on the same
// collateral sent.
const confirmationsFromAliases = new Set();
// The fluxnode confirmations each built block carries, by height, and the block
// each node last confirmed in (real ip -> height).
const fluxnodeTxsByHeight = new Map();
const lastConfirmedHeights = new Map();
const FLUXNODE_TXS_KEPT = 1000;

// HOW OFTEN A NODE CONFIRMS. fluxd has a node confirm 500 to 640 blocks after
// its last confirmation (FLUXNODE_CONFIRM_UPDATE_MIN_HEIGHT_V3 and
// _EXPIRATION_HEIGHT_V4); a confirmation carrying a new address is sent at
// once. Here a node confirms every CONFIRMATION_INTERVAL_BLOCKS (default 1)
// after its last confirmation, at its own offset in the list, and a
// confirmation it sends is mined in the next block. A schedule set for one
// node through /confirmation-schedule replaces the fleet's interval for it.
const CONFIRMATION_INTERVAL_BLOCKS = Number(process.env.CONFIRMATION_INTERVAL_BLOCKS) || 1;
const STARTED_AT_HEIGHT = currentHeight;
// real ip -> interval, for a node given its own schedule
const confirmationIntervals = new Map();
// real ip -> the height its next confirmation is due at
const confirmationDue = new Map();

const realIpOf = (node) => node.ip.split(':')[0];
const intervalOf = (node) => confirmationIntervals.get(realIpOf(node)) ?? CONFIRMATION_INTERVAL_BLOCKS;
// The first height at or above `height` at the node's offset in the fleet's interval.
function scheduledFrom(node, height) {
  const offset = deterministicNodeList.indexOf(node) % CONFIRMATION_INTERVAL_BLOCKS;
  return height + ((((offset - height) % CONFIRMATION_INTERVAL_BLOCKS) + CONFIRMATION_INTERVAL_BLOCKS) % CONFIRMATION_INTERVAL_BLOCKS);
}

// `sigtime` is when the node signed it: the second it was pooled for one the node
// sent, which a hold keeps however late it is mined, and the block's time for one
// the fleet's schedule makes.
function confirmationTx(node, height, ip, sigtime = blockTimeOf(height)) {
  return {
    txid: `stubconfirm${height}${node.txhash}`,
    version: 5,
    type: 'Confirming a fluxnode',
    collateral: node.collateral,
    txhash: node.txhash,
    outidx: node.outidx,
    ip,
    sigtime,
    update_type: 1,
    vin: [],
    vout: [],
  };
}

// The confirmations a block carries. A block from before this stub started
// carries the fleet schedule's, at each node's listed address, so an explorer
// that starts at the fleet's first block knows every node within one interval;
// at an interval of one block the first block mined confirms every node.
function fluxnodeTxsAt(height) {
  if (fluxnodeTxsByHeight.has(height)) return fluxnodeTxsByHeight.get(height);
  if (CONFIRMATION_INTERVAL_BLOCKS === 1 || height > STARTED_AT_HEIGHT) return [];
  return deterministicNodeList
    .filter((node) => scheduledFrom(node, height) === height)
    .map((node) => confirmationTx(node, height, node.ip));
}

// Mine the confirmations due in this block: every node that sent one since the
// last block, and every node whose interval has run. One carrying an address
// other than the node's own moves its list entry and status there, as a node's
// IP-change confirmation does on chain; one carrying the address it already
// has moves an entry an earlier one moved back.
function mineConfirmations() {
  // A held confirmation stays pooled through this block.
  const held = new Map();
  confirmationHolds.forEach((blocks, realIp) => {
    if (!pendingConfirmations.has(realIp)) return;
    if (blocks <= 0) {
      confirmationHolds.delete(realIp);
      return;
    }
    held.set(realIp, pendingConfirmations.get(realIp));
    pendingConfirmations.delete(realIp);
    confirmationHolds.set(realIp, blocks - 1);
  });
  // The node's own pooled confirmation waits a block behind one the network mines.
  const heldSeconds = new Map();
  networkConfirmations.forEach((confirmation, realIp) => {
    if (confirmation.blocks > 0) {
      confirmation.blocks -= 1;
      return;
    }
    networkConfirmations.delete(realIp);
    if (pendingConfirmations.has(realIp)) {
      held.set(realIp, pendingConfirmations.get(realIp));
      heldSeconds.set(realIp, pooledConfirmationSeconds.get(realIp));
    }
    pendingConfirmations.set(realIp, confirmation.address);
    pooledConfirmationSeconds.set(realIp, confirmation.signedAt);
  });
  // eslint-disable-next-line no-restricted-syntax
  for (const [realIp, address] of pendingConfirmations) {
    const node = deterministicNodeList.find((n) => n.ip.split(':')[0] === realIp);
    const current = reportedAddresses.get(realIp);
    // Benchmark reporting another address than the one mined leaves it there:
    // the confirmation moves the list entry alone.
    const benchmarkElsewhere = current && current.scope !== 'all' && current.reported !== address;
    if (!node) {
      // not listed: nothing to move
    } else if (confirmationsFromAliases.has(realIp) && address !== node.ip) {
      // Another machine on the collateral confirmed from where it is: the chain lists
      // the collateral there, and the listed node's own machine still measures its
      // own address.
      const own = current && current.scope !== 'all' ? current.reported : node.ip;
      reportedAddresses.set(realIp, { reported: own, scope: 'benchmark', listed: address });
    } else if (address !== node.ip) {
      if (benchmarkElsewhere) reportedAddresses.set(realIp, { ...current, listed: address });
      else reportAddress(realIp, { reported: address, scope: 'all' });
    } else if (current?.scope === 'all' || current?.reported === node.ip) {
      reportedAddresses.delete(realIp);
      formerReportedAddresses.delete(realIp);
    } else if (current) {
      const { listed, ...benchmarkOnly } = current;
      reportedAddresses.set(realIp, benchmarkOnly);
    }
  }
  const confirming = deterministicNodeList.filter((node) => pendingConfirmations.has(realIpOf(node))
    || currentHeight >= (confirmationDue.get(realIpOf(node)) ?? scheduledFrom(node, currentHeight)));
  const signedAt = new Map(confirming.filter((node) => pendingConfirmations.has(realIpOf(node)))
    .map((node) => [realIpOf(node), pooledConfirmationSeconds.get(realIpOf(node))]));
  pendingConfirmations.clear();
  confirmationsFromAliases.clear();
  confirming.forEach((node) => pooledConfirmationTxids.delete(realIpOf(node)));
  held.forEach((address, realIp) => pendingConfirmations.set(realIp, address));
  heldSeconds.forEach((seconds, realIp) => pooledConfirmationSeconds.set(realIp, seconds));
  fluxnodeTxsByHeight.set(currentHeight, confirming.map((node) => {
    lastConfirmedHeights.set(realIpOf(node), currentHeight);
    confirmationDue.set(realIpOf(node), currentHeight + intervalOf(node));
    return confirmationTx(node, currentHeight, reportedAddressOf(node), signedAt.get(realIpOf(node)));
  }));
  fluxnodeTxsByHeight.delete(currentHeight - FLUXNODE_TXS_KEPT);
}

// A list entry as fluxd reports it, last_confirmed_height the block that last
// confirmed the node.
function withLastConfirmed(node) {
  const height = lastConfirmedHeights.get(node.ip.split(':')[0]) ?? CHAIN_START_HEIGHT;
  return { ...node, last_confirmed_height: height };
}

// -- Block ticker --
const BLOCK_INTERVAL_MS = Number(process.env.BLOCK_INTERVAL_MS) || 5000;
const TICKER_AUTOSTART = process.env.TICKER_AUTOSTART !== 'false';
// { appHash, valueSat } of each app payment the next block carries
const pendingAppTxQueue = [];
let tickerHandle = null;

function tickBlock() {
  currentHeight += 1;
  blockTimeOf(currentHeight);
  mineConfirmations();
  const txs = [];
  while (pendingAppTxQueue.length > 0) {
    const { appHash, valueSat } = pendingAppTxQueue.shift();
    txs.push(buildAppRegistrationTx(appHash, currentHeight, valueSat));
  }
  if (txs.length > 0) {
    pendingBlocks.push({
      hash: hashAt(currentHeight),
      size: 1000,
      height: currentHeight,
      version: 4,
      merkleroot: '0000000000000000000000000000000000000000000000000000000000000000',
      tx: txs,
      time: blockTimeOf(currentHeight),
      nonce: 0,
      difficulty: 1000,
      previousblockhash: hashAt(currentHeight - 1),
    });
    console.log(`Block ${currentHeight}: ${txs.length} app tx(s)`);
  }
  announceBlock(currentHeight);
}

function startTicker() {
  if (tickerHandle) return false;
  tickerHandle = setInterval(tickBlock, BLOCK_INTERVAL_MS);
  console.log(`Block ticker started (${BLOCK_INTERVAL_MS}ms interval)`);
  return true;
}

function stopTicker() {
  if (!tickerHandle) return false;
  clearInterval(tickerHandle);
  tickerHandle = null;
  console.log('Block ticker stopped');
  return true;
}

if (TICKER_AUTOSTART) {
  startTicker();
} else {
  console.log('Block ticker paused (TICKER_AUTOSTART=false). POST /ticker/start to begin.');
}

// -- ZMQ publisher --
//
// One PUB socket, as fluxd binds one, carrying hashblock and hashblockheight for
// every block this stub makes. A message is three frames: topic, payload, and a
// little-endian uint32 sequence counted per topic from zero, which a publisher
// restart sets back to zero as a fluxd restart does.
//
// getzmqnotifications tells a node the topics in zmqTopicsByNode for its address,
// at ZMQ_ENDPOINT; a node with none set is told of none, as a fluxd without zmqpub
// settings answers, and keeps to polling.

const ZMQ_PORT = Number(process.env.ZMQ_PORT) || 16123;
const ZMQ_ENDPOINT = process.env.ZMQ_ENDPOINT || `tcp://127.0.0.1:${ZMQ_PORT}`;
const ZMQ_TOPICS = ['hashblock', 'hashblockheight'];

let publisher = null;
const nextSequence = new Map();
const zmqTopicsByNode = new Map();
const mutedTopics = new Set();
// Sends are chained so a node reads blocks in the order they were made.
let sendChain = Promise.resolve();

function sequenceFrame(seq) {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(seq, 0);
  return buf;
}

// The 32 bytes a block's hash is published as: the stub's hashes are labels, not hex.
function hashBytes(height) {
  return crypto.createHash('sha256').update(hashAt(height)).digest();
}

function publish(topic, payload) {
  if (!publisher) return;
  const seq = nextSequence.get(topic) ?? 0;
  nextSequence.set(topic, seq + 1);
  if (mutedTopics.has(topic)) return;
  const frames = [Buffer.from(topic, 'utf8'), payload, sequenceFrame(seq)];
  sendChain = sendChain
    .then(() => publisher.send(frames))
    .catch((e) => console.error(`ZMQ publish of ${topic} seq ${seq} failed: ${e.message}`));
}

function announceBlock(height) {
  const hash = hashBytes(height);
  const heightFrame = Buffer.alloc(4);
  heightFrame.writeUInt32LE(height, 0);
  publish('hashblock', hash);
  publish('hashblockheight', Buffer.concat([hash, heightFrame]));
}

async function bindPublisher() {
  publisher = new zmq.Publisher();
  // A port closed a moment ago can still be held; rebinding retries for two seconds.
  for (let attempt = 0; ; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await publisher.bind(`tcp://0.0.0.0:${ZMQ_PORT}`);
      console.log(`ZMQ publisher bound on ${ZMQ_PORT}, announced as ${ZMQ_ENDPOINT}`);
      return;
    } catch (e) {
      if (attempt === 19) throw e;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setTimeout(resolve, 100); });
    }
  }
}

bindPublisher().catch((e) => {
  console.error(`ZMQ publisher failed to bind: ${e.message}`);
  process.exit(1);
});

function zmqNotificationsFor(sourceIp) {
  const node = sourceIp ? nodeBySourceIp(sourceIp) : null;
  const topics = node ? zmqTopicsByNode.get(node.ip.split(':')[0]) ?? [] : [];
  return topics.map((topic) => ({ type: `pub${topic}`, address: ZMQ_ENDPOINT, hwm: 1000 }));
}

// -- Test harness control API --
const control = express();
control.use(express.json());

control.get('/state', (req, res) => {
  res.json({
    currentHeight,
    nodeCount: deterministicNodeList.length,
    pendingBlocks: pendingBlocks.length,
    pendingAppTxQueue: pendingAppTxQueue.length,
    blockIntervalMs: BLOCK_INTERVAL_MS,
    tickerRunning: tickerHandle !== null,
    statusOverrides: nodeStatusOverrides.size,
    rpcFailures: rpcFailures.size,
    nonArcaneNodes: [...nonArcaneNodes.keys()],
    benchmarksRunning: [...benchmarksRunning],
  });
});

control.post('/ticker/start', (req, res) => {
  const started = startTicker();
  res.json({ tickerRunning: true, started });
});

control.post('/ticker/stop', (req, res) => {
  const stopped = stopTicker();
  res.json({ tickerRunning: false, stopped });
});

// What an app payment pays when its queue entry names no amount.
const APP_PAYMENT_SAT = 200000000;

function buildAppRegistrationTx(appHash, height, valueSat = APP_PAYMENT_SAT) {
  const opReturnHex = Buffer.from(appHash, 'utf-8').toString('hex');
  return {
    txid: `apptx-${appHash.substring(0, 16)}-${height}`,
    version: 1,
    vin: [{ txid: 'prev-tx-stub', vout: 0, address: 'stub-sender-address' }],
    vout: [
      {
        valueSat,
        scriptPubKey: {
          addresses: ['t3NryfAQLGeFs9jEoeqsxmBN2QLRaRKFLUX'],
          asm: '',
        },
      },
      {
        valueSat: 0,
        scriptPubKey: {
          addresses: [],
          asm: `OP_RETURN ${opReturnHex}`,
        },
      },
    ],
  };
}

control.post('/advance-block', (req, res) => {
  const { block, appHash } = req.body;
  currentHeight += 1;
  blockTimeOf(currentHeight);
  mineConfirmations();
  const txs = [];
  if (appHash) {
    txs.push(buildAppRegistrationTx(appHash, currentHeight));
  }
  while (pendingAppTxQueue.length > 0) {
    const { appHash: queued, valueSat } = pendingAppTxQueue.shift();
    txs.push(buildAppRegistrationTx(queued, currentHeight, valueSat));
  }
  if (block) {
    block.height = block.height || currentHeight;
    block.hash = block.hash || hashAt(currentHeight);
    block.previousblockhash = block.previousblockhash || hashAt(block.height - 1);
    block.time = block.time ?? blockTimeOf(block.height);
    block.tx = [...(block.tx || []), ...txs];
    pendingBlocks.push(block);
  } else if (txs.length > 0) {
    pendingBlocks.push({
      hash: hashAt(currentHeight),
      size: 1000,
      height: currentHeight,
      version: 4,
      merkleroot: '0000000000000000000000000000000000000000000000000000000000000000',
      tx: txs,
      time: blockTimeOf(currentHeight),
      nonce: 0,
      difficulty: 1000,
      previousblockhash: hashAt(currentHeight - 1),
    });
    console.log(`Block ${currentHeight}: ${txs.length} app tx(s) (manual advance)`);
  }
  announceBlock(currentHeight);
  res.json({ currentHeight });
});

control.post('/set-height', (req, res) => {
  currentHeight = req.body.height;
  res.json({ currentHeight });
});

// A node's container moved from one address to another: { from, to }, bare
// addresses. Its requests from `to` are the node's from then on; what the stub
// answers about it stays with /node-address.
control.post('/node-moved', (req, res) => {
  const { from, to } = req.body || {};
  if (!from || !to) return res.status(400).json({ error: 'from and to are required' });
  const node = movedNodes.get(from) ?? from;
  movedNodes.delete(from);
  movedNodes.set(to, node);
  return res.json({ node, at: to });
});

// Machines that run on another node's collateral, replacing any set before:
// { aliases: { '<real ip>': '<real ip of the listed node it runs as>' } }.
control.post('/collateral-aliases', (req, res) => {
  collateralAliases.clear();
  Object.entries((req.body || {}).aliases || {}).forEach(([ip, as]) => collateralAliases.set(String(ip).split(':')[0], String(as).split(':')[0]));
  res.json({ aliases: Object.fromEntries(collateralAliases) });
});

control.post('/set-node-list', (req, res) => {
  // Update the restore/reset baseline too, so /node-list/restore and /reset stay
  // consistent with the per-run addresses the harness assigns (not the fixture's).
  deterministicNodeList = req.body.nodes;
  originalNodeList = [...req.body.nodes];
  res.json({ nodeCount: deterministicNodeList.length });
});

// Move where a node is said to be. `:ip` is where it really is - the address its
// requests arrive from, which never changes - and `reported` is the address that
// then answers for it. Sending no `reported` puts it back to the truth.
//
// `scope: 'all'` (default) moves every chain-facing answer together: benchmark's
// reply about the node itself, getpublicip, its status, and its list entry. That is
// an address change already settled everywhere.
//
// `scope: 'benchmark'` moves benchmark's public-IP probe and its reply about the
// node itself, and leaves its status and list entry where they were: a node that
// has noticed the move, before the chain has caught up.
//
// `scope: 'publicip'` moves only benchmark's public-IP probe. Everything else still
// says the node is where it was. That is the state a node is in the moment its
// address moves and before the chain has caught up. As fluxbench does, the first
// getpublicip answer moves benchmark's reply about the node itself too: the scope
// becomes `benchmark`.
// Hide a node from its PEERS' view of the network, or put it back. The node keeps
// seeing itself, which is what lets it still run the availability check that then
// comes back "unreachable" - deterministically, because a peer answers from its
// list rather than from a probe.
control.post('/node-visibility/:ip', (req, res) => {
  const key = String(req.params.ip).split(':')[0];
  const node = deterministicNodeList.find((n) => n.ip.split(':')[0] === key);
  if (!node) return res.status(404).json({ error: `no node in the list at ${key}` });
  const hidden = (req.body || {}).hidden !== false;
  if (hidden) hiddenFromPeers.add(key);
  else hiddenFromPeers.delete(key);
  return res.json({ node: key, hiddenFromPeers: hidden });
});

control.post('/benchmark-unresolved/:ip', (req, res) => {
  const key = String(req.params.ip).split(':')[0];
  const unresolved = (req.body || {}).unresolved !== false;
  if (unresolved) unresolvedNodes.add(key);
  else unresolvedNodes.delete(key);
  return res.json({ node: key, unresolved });
});

// A node's pooled confirmation, and the next one it sends, stays unmined for { blocks }.
control.post('/confirmation-hold/:ip', (req, res) => {
  const key = String(req.params.ip).split(':')[0];
  const blocks = Number((req.body || {}).blocks);
  if (!Number.isInteger(blocks) || blocks < 0) return res.status(400).json({ error: 'blocks must be a whole number' });
  confirmationHolds.set(key, blocks);
  return res.json({ node: key, blocks });
});

// A confirmation of a node at its listed address, signed now, that the network's mempools
// hold apart from the node's own fluxd and mine after { blocks }. Posted again for a node
// that has one, it sets only the blocks left.
control.post('/confirmation-in-network/:ip', (req, res) => {
  const key = String(req.params.ip).split(':')[0];
  const node = deterministicNodeList.find((n) => realIpOf(n) === key);
  if (!node) return res.status(404).json({ error: `no node in the list at ${key}` });
  const blocks = Number((req.body || {}).blocks);
  if (!Number.isInteger(blocks) || blocks < 0) return res.status(400).json({ error: 'blocks must be a whole number' });
  const confirmation = networkConfirmations.get(key) ?? { address: listedAddressFor(key) ?? node.ip, signedAt: signedSecond() };
  networkConfirmations.set(key, { ...confirmation, blocks });
  return res.json({ node: key, ...networkConfirmations.get(key) });
});

// A node's pooled confirmation leaves the mempool unmined, as a fluxd restart drops it.
control.post('/confirmation-drop/:ip', (req, res) => {
  const key = String(req.params.ip).split(':')[0];
  const dropped = pendingConfirmations.delete(key);
  pooledConfirmationTxids.delete(key);
  confirmationHolds.delete(key);
  return res.json({ node: key, dropped });
});

// A node's pooled confirmation leaves its own fluxd's mempool and stays in its peers', as
// a restart of its fluxd leaves it: it is still mined.
control.post('/confirmation-forget/:ip', (req, res) => {
  const key = String(req.params.ip).split(':')[0];
  return res.json({ node: key, forgotten: pooledConfirmationTxids.delete(key), pending: pendingConfirmations.has(key) });
});

control.post('/node-address/:ip', (req, res) => {
  const key = String(req.params.ip).split(':')[0];
  const node = deterministicNodeList.find((n) => n.ip.split(':')[0] === key);
  if (!node) return res.status(404).json({ error: `no node in the list at ${key}` });

  const { reported, scope = 'all', benchmarkPort = null } = req.body || {};
  if (!reported) {
    // Benchmark is back at once; a move the chain made is undone the way it
    // was made, by a confirmation the next block mines.
    const listed = listedAddressFor(key);
    if (listed) {
      reportAddress(key, { reported: node.ip, scope: 'benchmark', listed });
      pendingConfirmations.set(key, node.ip);
    } else {
      reportedAddresses.delete(key);
      formerReportedAddresses.delete(key);
    }
    return res.json({ node: key, reported: node.ip, scope: null });
  }
  if (!['all', 'benchmark', 'publicip'].includes(scope)) {
    return res.status(400).json({ error: `scope must be 'all', 'benchmark' or 'publicip', got '${scope}'` });
  }
  if (benchmarkPort !== null && (scope !== 'benchmark' || !Number.isInteger(benchmarkPort))) {
    return res.status(400).json({ error: `benchmarkPort is a port under scope 'benchmark', got ${benchmarkPort} under '${scope}'` });
  }

  // A bare address keeps the node's own port. The api port is what its peers reach
  // it on, and moving that is a different change from moving the address.
  const value = String(reported);
  const realPort = node.ip.split(':')[1];
  const full = value.includes(':') || !realPort ? value : `${value}:${realPort}`;
  // Under `all` the node notices at once, as benchmark does, and the chain moves
  // its list entry when the next block mines the confirmation it sends there.
  // What benchmark reports never moves the list entry: the address the chain
  // lists the node at stays until a block mines a confirmation elsewhere.
  const listed = listedAddressFor(key);
  const keepListed = listed ? { listed } : {};
  if (scope === 'all') {
    if (reportedAddresses.get(key)?.scope !== 'all') reportAddress(key, { reported: full, scope: 'benchmark', ...keepListed });
    pendingConfirmations.set(key, full);
  } else {
    reportAddress(key, {
      reported: full, scope, ...keepListed, ...(benchmarkPort ? { benchmarkPort } : {}),
    });
    // A fluxd that decides the node's address confirms a changed one itself, from its
    // decided IP and the port FluxOS publishes: mined in the next block.
    const decided = decidedAddresses.get(key)?.address;
    if (decided && scope === 'benchmark') pendingConfirmations.set(key, `${decided.split(':')[0]}:${full.split(':')[1] ?? realPort ?? 16127}`);
  }
  return res.json({
    node: key, reported: full, scope, benchmarkPort,
  });
});

control.post('/queue-app-tx', (req, res) => {
  const { appHash, valueSat = APP_PAYMENT_SAT } = req.body;
  if (!appHash) return res.status(400).json({ error: 'appHash required' });
  if (!Number.isSafeInteger(valueSat) || valueSat <= 0) return res.status(400).json({ error: 'valueSat must be a positive integer' });
  pendingAppTxQueue.push({ appHash, valueSat });
  return res.json({ queued: true, queueLength: pendingAppTxQueue.length, nextBlockHeight: currentHeight + 1 });
});

control.post('/add-block-fixture', (req, res) => {
  pendingBlocks.push(req.body.block);
  res.json({ pendingBlocks: pendingBlocks.length });
});

// Replaces the active chain from fromHeight to the tip with a branch of the same
// length: new hashes, and none of the replaced blocks' transactions. The branch's first
// block carries a payment of each of `appHashes`. The replaced blocks' headers stay
// answerable, as fluxd's do for a stale branch.
control.post('/mempool', (req, res) => {
  mempool = Array.isArray(req.body?.txids) ? req.body.txids : [];
  res.json({ mempool });
});

control.post('/fork', (req, res) => {
  const fromHeight = Number(req.body?.fromHeight);
  if (!Number.isInteger(fromHeight) || fromHeight < 1 || fromHeight > currentHeight) {
    return res.status(400).json({ error: `fromHeight must be a height from 1 to the tip ${currentHeight}` });
  }
  const replaced = [];
  for (let height = fromHeight; height <= currentHeight; height += 1) {
    const pending = pendingBlocks.find((b) => b.height === height);
    replaced.push({ height, hash: hashAt(height), previousblockhash: pending?.previousblockhash ?? hashAt(height - 1) });
  }
  forkCount += 1;
  replaced.forEach(({ height, hash, previousblockhash }) => {
    staleHeaders.set(hash, { height, previousblockhash });
    forkedHashes.set(height, `000000000000fork${forkCount}h${height}`);
  });
  pendingBlocks = pendingBlocks.filter((b) => b.height < fromHeight);
  const { appHashes = [] } = req.body;
  if (appHashes.length) {
    pendingBlocks.push({
      hash: hashAt(fromHeight),
      size: 1000,
      height: fromHeight,
      version: 4,
      merkleroot: '0000000000000000000000000000000000000000000000000000000000000000',
      tx: appHashes.map((appHash) => buildAppRegistrationTx(appHash, fromHeight)),
      time: blockTimeOf(fromHeight),
      nonce: 0,
      difficulty: 1000,
      previousblockhash: hashAt(fromHeight - 1),
    });
  }
  console.log(`Fork ${forkCount}: blocks ${fromHeight}..${currentHeight} replaced`);
  return res.json({ fromHeight, tip: currentHeight, replaced: replaced.map((b) => b.hash) });
});

control.delete('/pending-blocks', (req, res) => {
  pendingBlocks = [];
  res.json({ cleared: true });
});

// -- Per-node status overrides --
//
// THE LITERAL ROUTES COME FIRST, and the parameterised ones refuse the word.
// Express matches in registration order, so with '/:ip' first a DELETE of
// '/node-status/all' reached it with ip='all' and deleted the key 'all' - a
// no-op that answered { cleared: true }. Nothing failed, nothing logged, and
// four suites had been calling a clear that never cleared anything. The guard
// below is the half that makes a future reordering LOUD instead of silent.

control.post('/node-status/all', (req, res) => {
  const { status } = req.body;
  if (!status) return res.status(400).json({ error: 'status required' });
  for (const node of deterministicNodeList) {
    nodeStatusOverrides.set(node.ip.split(':')[0], { status });
  }
  res.json({ status, count: deterministicNodeList.length });
});

control.delete('/node-status/all', (req, res) => {
  nodeStatusOverrides.clear();
  res.json({ cleared: true });
});

control.post('/node-status/:ip', (req, res) => {
  if (req.params.ip === 'all') return res.status(500).json({ error: 'route order regressed: /node-status/all must be registered first' });
  const { status } = req.body;
  if (!status) return res.status(400).json({ error: 'status required' });
  nodeStatusOverrides.set(req.params.ip, { status });
  return res.json({ ip: req.params.ip, status });
});

control.delete('/node-status/:ip', (req, res) => {
  if (req.params.ip === 'all') return res.status(500).json({ error: 'route order regressed: /node-status/all must be registered first' });
  nodeStatusOverrides.delete(req.params.ip);
  return res.json({ ip: req.params.ip, cleared: true });
});

control.get('/node-status', (req, res) => {
  res.json(Object.fromEntries(nodeStatusOverrides));
});

// -- Deterministic list manipulation --

control.post('/node-list/remove/:ip', (req, res) => {
  const ip = req.params.ip;
  const before = deterministicNodeList.length;
  deterministicNodeList = deterministicNodeList.filter((n) => n.ip.split(':')[0] !== ip);
  res.json({ ip, removed: deterministicNodeList.length < before, nodeCount: deterministicNodeList.length });
});

control.post('/node-list/add', (req, res) => {
  const node = req.body ?? {};
  if (!node.ip || !node.pubkey || !node.txhash) return res.status(400).json({ error: 'a node needs an ip, a pubkey and a txhash' });
  const ip = node.ip.split(':')[0];
  if (deterministicNodeList.some((n) => n.ip.split(':')[0] === ip)) return res.status(409).json({ error: `${ip} is already listed` });
  deterministicNodeList.push(node);
  return res.json({ ip, nodeCount: deterministicNodeList.length });
});

// Another node of the same operator listed at this address in place of the one
// there: its signing key and tier, a collateral of its own, active since the time
// given (epoch seconds). One step, so no node list read finds the address empty.
control.post('/node-list/replace/:ip', (req, res) => {
  const ip = req.params.ip;
  const index = deterministicNodeList.findIndex((n) => n.ip.split(':')[0] === ip);
  if (index < 0) return res.status(404).json({ error: `${ip} is not listed` });
  const { txhash, activesince } = req.body ?? {};
  if (!/^[0-9a-f]{64}$/.test(txhash ?? '') || !Number.isInteger(activesince)) {
    return res.status(400).json({ error: 'a node needs a txhash and an activesince in epoch seconds' });
  }
  deterministicNodeList[index] = {
    ...deterministicNodeList[index], txhash, outidx: '0', collateral: `COutPoint(${txhash}, 0)`, activesince,
  };
  return res.json(deterministicNodeList[index]);
});

control.post('/node-list/restore/:ip', (req, res) => {
  const ip = req.params.ip;
  const original = originalNodeList.find((n) => n.ip.split(':')[0] === ip);
  if (!original) return res.status(404).json({ error: `${ip} not in original list` });
  const exists = deterministicNodeList.some((n) => n.ip.split(':')[0] === ip);
  if (!exists) deterministicNodeList.push(original);
  return res.json({ ip, restored: !exists, nodeCount: deterministicNodeList.length });
});

control.post('/node-list/reset', (req, res) => {
  deterministicNodeList = [...originalNodeList];
  res.json({ nodeCount: deterministicNodeList.length });
});

// -- Per-node tier control --

control.post('/node-tier/:ip', (req, res) => {
  const ip = req.params.ip;
  const { tier } = req.body;
  if (!tier || !['CUMULUS', 'NIMBUS', 'STRATUS'].includes(tier)) {
    return res.status(400).json({ error: 'tier must be CUMULUS, NIMBUS, or STRATUS' });
  }
  const node = deterministicNodeList.find((n) => n.ip.split(':')[0] === ip);
  if (!node) return res.status(404).json({ error: `node ${ip} not found` });
  node.tier = tier;
  const amounts = { CUMULUS: 1000, NIMBUS: 12500, STRATUS: 40000 };
  return res.json({ ip, tier, collateral: amounts[tier] });
});

// -- ArcaneOS attestation control --

control.post('/system-secure/:ip', (req, res) => {
  const { secure } = req.body;
  if (typeof secure !== 'boolean') {
    return res.status(400).json({ error: 'secure must be a boolean' });
  }
  if (secure) nonArcaneNodes.delete(req.params.ip);
  else nonArcaneNodes.set(req.params.ip, false);
  return res.json({ ip: req.params.ip, systemsecure: secure });
});

control.delete('/system-secure', (req, res) => {
  nonArcaneNodes.clear();
  res.json({ cleared: true });
});

// -- Benchmark progress control --

control.post('/benchmark-running/:ip', (req, res) => {
  const { running } = req.body;
  if (typeof running !== 'boolean') {
    return res.status(400).json({ error: 'running must be a boolean' });
  }
  if (running) benchmarksRunning.add(req.params.ip);
  else benchmarksRunning.delete(req.params.ip);
  return res.json({ ip: req.params.ip, running });
});

control.delete('/benchmark-running', (req, res) => {
  benchmarksRunning.clear();
  res.json({ cleared: true });
});

// -- RPC failure simulation --
//
// Literal before parameterised, and the guard, for the same reason as
// /node-status above: enableAllRpcFailure and disableAllRpcFailure were both
// reaching '/rpc-fail/:ip' with ip='all' and answering success.

control.post('/rpc-fail/all', (req, res) => {
  for (const node of deterministicNodeList) {
    rpcFailures.set(node.ip.split(':')[0], { namesCollateral: false });
  }
  res.json({ rpcFailing: true, count: deterministicNodeList.length });
});

control.post('/released-fluxd/:ip', (req, res) => {
  releasedFluxdNodes.add(req.params.ip);
  res.json({ ip: req.params.ip, releasedFluxd: true });
});

control.delete('/rpc-fail/all', (req, res) => {
  rpcFailures.clear();
  res.json({ rpcFailing: false, cleared: true });
});

control.post('/rpc-fail/:ip', (req, res) => {
  if (req.params.ip === 'all') return res.status(500).json({ error: 'route order regressed: /rpc-fail/all must be registered first' });
  rpcFailures.set(req.params.ip, { namesCollateral: req.query.namesCollateral === '1' });
  return res.json({ ip: req.params.ip, rpcFailing: true });
});

control.delete('/rpc-fail/:ip', (req, res) => {
  if (req.params.ip === 'all') return res.status(500).json({ error: 'route order regressed: /rpc-fail/all must be registered first' });
  rpcFailures.delete(req.params.ip);
  return res.json({ ip: req.params.ip, rpcFailing: false });
});

function releaseHolds(ip) {
  const heldMethods = rpcHolds.get(ip);
  if (!heldMethods) return 0;
  let released = 0;
  for (const { waiters } of heldMethods.values()) {
    for (const resolve of waiters) {
      resolve();
      released += 1;
    }
    waiters.clear();
  }
  rpcHolds.delete(ip);
  return released;
}

control.delete('/rpc-hold/all', (req, res) => {
  let released = 0;
  for (const ip of [...rpcHolds.keys()]) released += releaseHolds(ip);
  res.json({ held: false, released });
});

// Refuse unwrapping an app's key: every spec of it, or the one whose wrapped key
// is `key`, on every node or on `ip`.
control.post('/decrypt-refuse', (req, res) => {
  const { appName, key = null, ip = null } = req.body;
  if (!appName) return res.status(400).json({ error: 'appName is required' });
  decryptRefusals.push({ appName, key, ip });
  return res.json({ refusals: decryptRefusals.length });
});
control.delete('/decrypt-refuse', (req, res) => {
  decryptRefusals.length = 0;
  res.json({ refusals: 0 });
});

// Fail `method` for one node `times` times, then answer it as usual.
control.post('/rpc-fail-method/:ip', (req, res) => {
  const { method, times = 1 } = req.body;
  if (!method) return res.status(400).json({ error: 'method is required' });
  if (!Number.isInteger(times) || times < 1) return res.status(400).json({ error: 'times must be a positive integer' });
  const lower = String(method).toLowerCase();
  if (!rpcMethodFailures.has(req.params.ip)) rpcMethodFailures.set(req.params.ip, new Map());
  rpcMethodFailures.get(req.params.ip).set(lower, times);
  return res.json({ ip: req.params.ip, method: lower, times });
});
control.delete('/rpc-fail-method/:ip', (req, res) => {
  rpcMethodFailures.delete(req.params.ip);
  res.json({ ip: req.params.ip, cleared: true });
});

control.post('/rpc-hold/:ip', (req, res) => {
  if (req.params.ip === 'all') return res.status(500).json({ error: 'route order regressed: /rpc-hold/all must be registered first' });
  const { method, handled = false } = req.body;
  if (!method) return res.status(400).json({ error: 'method is required' });
  const lower = String(method).toLowerCase();
  if (!rpcHolds.has(req.params.ip)) rpcHolds.set(req.params.ip, new Map());
  const heldMethods = rpcHolds.get(req.params.ip);
  if (!heldMethods.has(lower)) heldMethods.set(lower, { handled: Boolean(handled), waiters: new Set() });
  return res.json({ ip: req.params.ip, method: lower, handled: heldMethods.get(lower).handled, held: true });
});

control.delete('/rpc-hold/:ip', (req, res) => {
  if (req.params.ip === 'all') return res.status(500).json({ error: 'route order regressed: /rpc-hold/all must be registered first' });
  const released = releaseHolds(req.params.ip);
  return res.json({ ip: req.params.ip, held: false, released });
});

// -- Decided addresses --

// The address fluxd decides one node is at, as fluxd 9.2.0 reports it in
// getnetworkinfo's decided_address; `address: null` makes it a fluxd that decides
// none.
control.post('/decided-address/:ip', (req, res) => {
  const key = String(req.params.ip).split(':')[0];
  if (!deterministicNodeList.some((n) => n.ip.split(':')[0] === key)) return res.status(404).json({ error: `no node in the list at ${key}` });
  const { address } = req.body || {};
  if (address === null || address === undefined) {
    decidedAddresses.delete(key);
    return res.json({ node: key, decided: null });
  }
  const decided = { address: String(address).split(':')[0], peers: 8, changed: Math.floor(Date.now() / 1000) };
  decidedAddresses.set(key, decided);
  return res.json({ node: key, decided });
});

// -- Logins --

// The login fluxd accepts from one node: its cookie, `user:password`.
control.post('/fluxd-login/:ip', (req, res) => {
  const { login } = req.body;
  if (typeof login !== 'string' || !login.includes(':')) return res.status(400).json({ error: 'login must be user:password' });
  fluxdLogins.set(req.params.ip, login);
  return res.json({ ip: req.params.ip, login });
});

control.delete('/fluxd-login/:ip', (req, res) => {
  fluxdLogins.delete(req.params.ip);
  res.json({ ip: req.params.ip, login: null });
});

function releaseRefusals(ip) {
  const held = refusalHolds.get(ip);
  refusalHolds.delete(ip);
  if (!held) return 0;
  for (const resolve of held) resolve();
  return held.size;
}

// Refusals to one node are held unanswered until released, so the calls a fluxd
// restart refuses can be answered together.
control.post('/fluxd-refusals/hold/:ip', (req, res) => {
  if (!refusalHolds.has(req.params.ip)) refusalHolds.set(req.params.ip, new Set());
  res.json({ ip: req.params.ip, held: true });
});

control.get('/fluxd-refusals/hold/:ip', (req, res) => {
  res.json({ ip: req.params.ip, waiting: refusalHolds.get(req.params.ip)?.size ?? 0 });
});

control.delete('/fluxd-refusals/hold/:ip', (req, res) => {
  res.json({ ip: req.params.ip, released: releaseRefusals(req.params.ip) });
});

// -- Seeded RPC data --

control.post('/seed-address-deltas', (req, res) => {
  const { deltas } = req.body;
  if (!Array.isArray(deltas)) return res.status(400).json({ error: 'deltas must be an array' });
  seededAddressDeltas.push(...deltas);
  return res.json({ count: seededAddressDeltas.length });
});

control.post('/seed-address-txids', (req, res) => {
  const { txids } = req.body;
  if (!Array.isArray(txids)) return res.status(400).json({ error: 'txids must be an array' });
  seededAddressTxids.push(...txids);
  return res.json({ count: seededAddressTxids.length });
});

control.post('/seed-transaction', (req, res) => {
  const { txid, tx } = req.body;
  if (!txid || !tx) return res.status(400).json({ error: 'txid and tx required' });
  seededTransactions.set(txid, tx);
  return res.json({ txid, seeded: true, count: seededTransactions.size });
});

control.delete('/seed-data', (req, res) => {
  seededAddressDeltas.length = 0;
  seededAddressTxids.length = 0;
  seededTransactions.clear();
  res.json({ cleared: true });
});

// -- Reset all overrides --

// A node's own confirmation schedule: every `intervalBlocks` after its last
// confirmation, the next one due at `nextHeight` (default: one interval after
// its last). An empty body returns it to the fleet's interval.
// The block a node last confirmed in, as fluxd reports it (last_confirmed_height),
// until it next confirms. `:ip` is where the node really is.
control.post('/last-confirmed/:ip', (req, res) => {
  const key = String(req.params.ip).split(':')[0];
  const height = Number(req.body?.height);
  if (!deterministicNodeList.some((n) => realIpOf(n) === key)) return res.status(404).json({ error: `no node in the list at ${key}` });
  if (!Number.isInteger(height) || height < 1 || height > currentHeight) {
    return res.status(400).json({ error: `height must be a block at or below ${currentHeight}, got ${req.body?.height}` });
  }
  lastConfirmedHeights.set(key, height);
  return res.json({ node: key, height });
});

control.post('/confirmation-schedule/:ip', (req, res) => {
  const key = String(req.params.ip).split(':')[0];
  const node = deterministicNodeList.find((n) => realIpOf(n) === key);
  if (!node) return res.status(404).json({ error: `no node in the list at ${key}` });
  const { intervalBlocks, nextHeight } = req.body || {};
  if (intervalBlocks === undefined) {
    confirmationIntervals.delete(key);
    confirmationDue.delete(key);
    return res.json({ node: key, intervalBlocks: CONFIRMATION_INTERVAL_BLOCKS });
  }
  if (!Number.isInteger(intervalBlocks) || intervalBlocks < 1) {
    return res.status(400).json({ error: `intervalBlocks must be a positive integer, got ${intervalBlocks}` });
  }
  confirmationIntervals.set(key, intervalBlocks);
  const last = lastConfirmedHeights.get(key) ?? currentHeight;
  confirmationDue.set(key, nextHeight ?? last + intervalBlocks);
  return res.json({ node: key, intervalBlocks, nextHeight: confirmationDue.get(key) });
});

// Have a node's daemon hold `height` as its own, behind the chain's tip, or, with
// no height, follow the tip again. `:ip` is where the node really is.
control.post('/daemon-behind/:ip', (req, res) => {
  const key = String(req.params.ip).split(':')[0];
  const { height } = req.body || {};
  if (height === undefined || height === null) daemonsBehind.delete(key);
  else daemonsBehind.set(key, Number(height));
  res.json({ node: key, height: daemonsBehind.get(key) ?? null, tip: currentHeight });
});

// A node's fluxd certifies its runtime key: {ips: [...]}.
control.post('/certifying', (req, res) => {
  const ips = Array.isArray(req.body?.ips) ? req.body.ips : [];
  ips.forEach((ip) => certifyingNodes.add(ip));
  res.json({ certifying: [...certifyingNodes] });
});

// The identity upgrade activates at {height}.
control.post('/identity-activation', (req, res) => {
  identityActivationHeight = Number(req.body?.height ?? 0);
  res.json({ height: identityActivationHeight });
});

// The certificates the node's fluxd gives last {seconds}; null restores the default.
control.post('/certificate-life/:ip', (req, res) => {
  const { ip } = req.params;
  const seconds = req.body?.seconds;
  if (seconds === null || seconds === undefined) certificateLives.delete(ip);
  else certificateLives.set(ip, Number(seconds));
  res.json({ ip, seconds: certificateLives.get(ip) ?? CERTIFICATE_LIFE_S });
});

// The node's fluxd refuses to certify ({refused: true}) or certifies again ({refused: false}).
// A node's fluxd on another chain, as one on a fork of this chain: {chainId}, 32
// bytes hex. It reports that chain and certifies on it.
control.post('/node-chain/:ip', (req, res) => {
  const { ip } = req.params;
  const chainId = req.body?.chainId;
  if (typeof chainId !== 'string' || !/^[0-9a-f]{64}$/.test(chainId)) return res.status(400).json({ error: 'chainId must be 32 bytes of lowercase hex' });
  nodeChains.set(ip, chainId);
  return res.json({ ip, chainId });
});

control.post('/certify-refused/:ip', (req, res) => {
  const { ip } = req.params;
  if (req.body?.refused) certifyRefused.add(ip);
  else certifyRefused.delete(ip);
  res.json({ ip, refused: certifyRefused.has(ip) });
});

// A node's owner sets new keys: {privkey} becomes the node's pending node key, listed
// from this height, and certifies beside the key in force until it comes into force.
control.post('/node-key/:ip/pending', (req, res) => {
  const { ip } = req.params;
  const node = deterministicNodeList.find((n) => n.ip.split(':')[0] === ip);
  const privkey = typeof req.body?.privkey === 'string' ? Buffer.from(req.body.privkey, 'hex') : null;
  if (!node || !privkey || !secp256k1.privateKeyVerify(privkey)) {
    res.status(400).json({ error: 'a listed node and a private key are needed' });
    return;
  }
  const pubkey = Buffer.from(secp256k1.publicKeyCreate(privkey, true)).toString('hex');
  privateKeyOf.set(pubkey, privkey);
  pendingNodeKeys.set(ip, { pubkey, privkey, since: currentHeight });
  res.json({ ip, pending_node_pubkey: pubkey, since: currentHeight });
});

// The node's pending key comes into force: the list shows it from now on.
control.post('/node-key/:ip/in-force', (req, res) => {
  const { ip } = req.params;
  const pending = pendingNodeKeys.get(ip);
  const node = deterministicNodeList.find((n) => n.ip.split(':')[0] === ip);
  if (!pending || !node) {
    res.status(400).json({ error: 'no pending key for a listed node at this address' });
    return;
  }
  // Replaced, not edited: the entry is shared with the list /reset restores.
  deterministicNodeList = deterministicNodeList.map((n) => (n === node ? { ...n, pubkey: pending.pubkey } : n));
  pendingNodeKeys.delete(ip);
  res.json({ ip, node_pubkey: pending.pubkey, height: currentHeight });
});

// The node's key is replaced with no pending phase, as a fluxd whose key change
// wait is 0 does: {privkey} is the key the list shows from now on.
control.post('/node-key/:ip/replace', (req, res) => {
  const { ip } = req.params;
  const node = deterministicNodeList.find((n) => n.ip.split(':')[0] === ip);
  const privkey = typeof req.body?.privkey === 'string' ? Buffer.from(req.body.privkey, 'hex') : null;
  if (!node || !privkey || !secp256k1.privateKeyVerify(privkey)) {
    res.status(400).json({ error: 'a listed node and a private key are needed' });
    return;
  }
  const pubkey = Buffer.from(secp256k1.publicKeyCreate(privkey, true)).toString('hex');
  privateKeyOf.set(pubkey, privkey);
  pendingNodeKeys.delete(ip);
  // Replaced, not edited: the entry is shared with the list /reset restores.
  deterministicNodeList = deterministicNodeList.map((n) => (n === node ? { ...n, pubkey } : n));
  res.json({ ip, node_pubkey: pubkey, height: currentHeight });
});

control.post('/reset', (req, res) => {
  nodeStatusOverrides.clear();
  certifyingNodes.clear();
  certificateLives.clear();
  certifyRefused.clear();
  pendingNodeKeys.clear();
  daemonsBehind.clear();
  reportedAddresses.clear();
  formerReportedAddresses.clear();
  pendingConfirmations.clear();
  networkConfirmations.clear();
  pooledConfirmationTxids.clear();
  confirmationHolds.clear();
  confirmationsFromAliases.clear();
  confirmationIntervals.clear();
  confirmationDue.clear();
  hiddenFromPeers.clear();
  unresolvedNodes.clear();
  rpcFailures.clear();
  rpcMethodFailures.clear();
  releasedFluxdNodes.clear();
  decryptRefusals.length = 0;
  // Answered, not dropped: a call left waiting on a hold outlives the reset and
  // hangs whatever made it.
  for (const ip of [...rpcHolds.keys()]) releaseHolds(ip);
  for (const ip of [...refusalHolds.keys()]) releaseRefusals(ip);
  decidedAddresses.clear();
  deterministicNodeList = [...originalNodeList];
  pendingBlocks = [];
  forkedHashes.clear();
  staleHeaders.clear();
  pendingAppTxQueue.length = 0;
  requestJournal.length = 0;
  seededAddressDeltas.length = 0;
  seededAddressTxids.length = 0;
  seededTransactions.clear();
  res.json({ reset: true, nodeCount: deterministicNodeList.length });
});

// -- Request journal --

control.get('/journal', (req, res) => {
  const { method, sourceIp, limit = 100 } = req.query;
  let entries = requestJournal;
  if (method) entries = entries.filter((e) => e.method.toLowerCase() === method.toLowerCase());
  if (sourceIp) entries = entries.filter((e) => e.sourceIp === sourceIp);
  res.json({ total: entries.length, entries: entries.slice(-Number(limit)) });
});

control.delete('/journal', (req, res) => {
  requestJournal.length = 0;
  res.json({ cleared: true });
});

// The topics getzmqnotifications tells the node at `ip` this fluxd publishes:
// { topics }, a subset of ZMQ_TOPICS. An empty list is a fluxd that publishes none.
control.post('/zmq-topics/:ip', (req, res) => {
  const topics = req.body?.topics ?? [];
  if (!Array.isArray(topics) || topics.some((topic) => !ZMQ_TOPICS.includes(topic))) {
    return res.status(400).json({ error: `topics must be a list of ${ZMQ_TOPICS.join(', ')}` });
  }
  zmqTopicsByNode.set(req.params.ip, [...topics]);
  return res.json({ ip: req.params.ip, topics });
});

// The next `count` messages of `topic` are counted and not sent, as a publisher
// whose queue overflowed drops them: a subscriber sees the gap in the sequence.
control.post('/zmq/drop', (req, res) => {
  const { topic, count = 1 } = req.body || {};
  if (!ZMQ_TOPICS.includes(topic)) return res.status(400).json({ error: `topic must be one of ${ZMQ_TOPICS.join(', ')}` });
  nextSequence.set(topic, (nextSequence.get(topic) ?? 0) + Number(count));
  return res.json({ topic, nextSequence: nextSequence.get(topic) });
});

// While a topic is muted its messages are counted and not sent: { topic, muted }. A
// fluxd that stops announcing, or never publishes a topic it is set to.
control.post('/zmq/mute', (req, res) => {
  const { topic, muted = true } = req.body || {};
  if (!ZMQ_TOPICS.includes(topic)) return res.status(400).json({ error: `topic must be one of ${ZMQ_TOPICS.join(', ')}` });
  if (muted) mutedTopics.add(topic);
  else mutedTopics.delete(topic);
  return res.json({ muted: [...mutedTopics] });
});

async function closePublisher() {
  const closing = publisher;
  publisher = null;
  await sendChain.catch(() => {});
  closing?.close();
  nextSequence.clear();
  sendChain = Promise.resolve();
}

// Closes the publisher until /zmq/restart binds it: a fluxd that stopped, as a
// subscriber sees one.
control.post('/zmq/stop', async (req, res) => {
  await closePublisher();
  res.json({ stopped: true });
});

// Closes the publisher, where it is open, and binds it again with its sequences from
// zero: a fluxd restart as a subscriber sees one.
control.post('/zmq/restart', async (req, res) => {
  await closePublisher();
  await bindPublisher();
  res.json({ restarted: true });
});

control.listen(CONTROL_PORT, () => console.log(`Control API listening on port ${CONTROL_PORT}`));
