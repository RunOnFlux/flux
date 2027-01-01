import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSubnetConfig } from './subnet-config.js';
import { nodeKey } from './keys.js';

const deterministicList = JSON.parse(readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'deterministic-list.json'),
  'utf-8',
));

const CONTROL = process.env.DAEMON_CONTROL || `http://${getSubnetConfig().daemon}:18232`;

async function post(path, body) {
  const res = await fetch(`${CONTROL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body != null ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

async function del(path) {
  const res = await fetch(`${CONTROL}${path}`, { method: 'DELETE' });
  return res.json();
}

async function get(path) {
  const res = await fetch(`${CONTROL}${path}`);
  return res.json();
}

export async function getState() {
  return get('/state');
}

// -- Ticker --

export async function startTicker() {
  return post('/ticker/start');
}

export async function stopTicker() {
  return post('/ticker/stop');
}

// -- Block control --

export async function advanceBlock(appHash) {
  return post('/advance-block', appHash ? { appHash } : {});
}

// Mines the next block holding exactly these transactions, in this order.
export async function mineBlock(tx) {
  return post('/advance-block', { block: { tx } });
}

// Replaces the chain from fromHeight to the tip with a branch of the same length:
// new hashes and none of the replaced blocks' transactions. The branch's first block
// carries a payment of each of `appHashes`. The tip's height does not change; the next
// block mined is the first a node can see the fork from.
export async function forkChain(fromHeight, { appHashes = [] } = {}) {
  return post('/fork', { fromHeight, appHashes });
}

// The transactions getrawmempool answers with.
export async function setMempool(txids) {
  return post('/mempool', { txids });
}

export async function advanceBlocks(count) {
  for (let i = 0; i < count; i++) {
    // eslint-disable-next-line no-await-in-loop
    await advanceBlock();
  }
}

// The least time between two blocks driveUntil makes, for a node that is told of
// each block and so is never the one waited for.
export const BLOCK_SPACING_MS = 833;

/**
 * Drive the chain until a condition holds, at a stated RATE, up to a stated
 * deadline.
 *
 * Two reasons to drive rather than let the ticker free-run:
 *
 * The ticker produces blocks on the same period the explorer polls on, so the
 * node learns about them in bursts and processes a burst back to back - and only
 * the last block of a burst is still the chain tip. FluxOS runs its app
 * maintenance, the give-up pass included, only for a block that was the tip and
 * only on every Nth block, so whether the pass runs at all comes down to which
 * parity the race settles on. Suite 96 asserted that nothing had happened after
 * a 24-block burst and was right for the wrong reason: the pass had run once
 * across five nodes, so there was nothing for the assertion to have caught.
 *
 * And these waits are WALL-CLOCK. A node's queue ticket is real time, so a
 * budget counted in blocks means nothing: the deadline is therefore in
 * milliseconds. The chain's actual rate is not this function's to set - a block
 * is not processed until the node next reads fluxd's height, so
 * `daemonInfoIntervalMs` is the floor, and that floor is what fixes how long a
 * give-up pass takes in wall-clock, which is what the queue step has to outlast.
 * Changing one without the other is what quietly deletes the ordering those
 * tests exist to check.
 *
 * THE RATE IS THE NODE'S READ, not something faster. Driving four blocks per
 * read produces four times the work for the same pass cadence: a height only
 * counts when it lands as the tip, tips arrive one per read, and the pass comes
 * every `removeFluxAppsPeriod x N` reads whatever rate this drives at. The extra
 * blocks are pure load. At 200ms one suite drove about a thousand blocks per
 * wait, held a runner slot for the full 1800s wall clock and starved the box:
 * two unrelated suites ran 3-4x slower in the same gate and hit that wall
 * themselves.
 *
 * @param {object|object[]} node The node client to pace against - the one whose
 *   `block:processed` decides when the next block may be sent - or several, when
 *   the condition reads a pass on more than one node: the next block is sent once
 *   every one has processed the last, so each meets every block as its tip. A
 *   CLIENT, not an index: the two suites that grew this independently disagreed
 *   about whether the index was 0- or 1-based, which is not a mistake worth
 *   leaving available.
 * BUDGETED IN THE UNIT THE CONDITION IS COUNTED IN. A pass that fires on
 * `blockHeight % N === 0` is waiting for BLOCKS, and a wall-clock budget buys a
 * number of them that depends on how busy the box is: 420s buys about 504
 * blocks against an idle daemon and about 84 when the node is slow to process
 * them, so the pass gets six times fewer chances with nothing in the suite
 * saying so. `blocks` is the same count on any box - it takes longer to spend,
 * which is the point.
 *
 * `timeoutMs` is for a wait whose cadence is a real interval - a departure
 * cycle, an election cycle - because seconds are the unit it is counted in.
 * Exactly one of the two, because a block budget with a wall clock beside it is
 * bounded by whichever runs out first, and under load that is always the clock.
 *
 * A block budget carries no outer clock. A node that has stopped processing is
 * caught by the per-block wait below, which gives every block 60s of its own.
 *
 * @param {Function} condition Async predicate; driving stops when it holds.
 * @param {object} opts Exactly one of `blocks` or `timeoutMs`.
 * @param {number} [opts.blocks] Blocks to drive before giving up.
 * @param {number} [opts.timeoutMs] How long to keep driving before giving up.
 * @param {number} [opts.blockIntervalMs] Minimum wall-clock between blocks.
 * @param {string} [opts.label] What the caller was waiting for, for the error.
 * @returns {Promise<number>} Blocks driven.
 */
export async function driveUntil(node, condition, {
  blocks: blockBudget, timeoutMs, blockIntervalMs, label,
} = {}) {
  const budgetedInBlocks = Number.isFinite(blockBudget);
  if (budgetedInBlocks === Number.isFinite(timeoutMs)) {
    // No default for either. Every caller's budget is derived from something of
    // its own, so a shared default would be one suite's number silently applied
    // to another's wait - and naming both leaves the wait bounded by whichever
    // expires first rather than by the one the caller reasoned about.
    throw new Error('driveUntil: exactly one of `blocks` or `timeoutMs` is required');
  }
  const nodes = Array.isArray(node) ? node : [node];
  const interval = blockIntervalMs ?? BLOCK_SPACING_MS;
  const deadline = budgetedInBlocks ? Infinity : Date.now() + timeoutMs;
  let blocks = 0;
  while (budgetedInBlocks ? blocks < blockBudget : Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    if (await condition()) return blocks;
    const startedAt = Date.now();
    const afterIds = nodes.map((n) => n.getLastEventId());
    // eslint-disable-next-line no-await-in-loop
    await advanceBlock();
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(nodes.map((n, i) => n.waitForEvent('block:processed', () => true, 60000, { afterId: afterIds[i] })));
    blocks += 1;
    const spent = Date.now() - startedAt;
    // eslint-disable-next-line no-await-in-loop
    if (spent < interval) await new Promise((resolve) => { setTimeout(resolve, interval - spent); });
  }
  if (await condition()) return blocks;
  const budgetSpent = budgetedInBlocks
    ? `${blocks} blocks driven of the ${blockBudget} budgeted`
    : `${timeoutMs}ms (${blocks} blocks driven)`;
  throw new Error(`${label ? `${label}: ` : ''}condition not reached in ${budgetSpent}`);
}

export async function setHeight(height) {
  return post('/set-height', { height });
}

export async function queueAppTx(appHash, { valueSat } = {}) {
  return post('/queue-app-tx', { appHash, ...(valueSat === undefined ? {} : { valueSat }) });
}

// -- A node's daemon behind the chain's tip --

/**
 * Have a node's daemon be behind the chain's tip, as one catching up or
 * re-syncing is: its block count and its blockchain info's blocks are `height`,
 * while its headers stay at the chain's tip, so FluxOS reads it as not synced.
 * Every other node's daemon follows the tip as before. The chain moves on with
 * the ticker or setHeight; `height` stays where it was put.
 *
 * @param {string} node Where the node really is.
 * @param {number} height The height its daemon holds.
 */
export async function setDaemonBehind(node, height) {
  return post(`/daemon-behind/${String(node).split(':')[0]}`, { height });
}

/**
 * Have the chain's identity upgrade activate at `height`. Each node's daemon reports
 * it active once that daemon has the block, so one held behind (setDaemonBehind)
 * reports it pending while the others report it active.
 * @param {number} height
 */
export async function setIdentityActivation(height) {
  return post('/identity-activation', { height });
}

/** Have a node's daemon follow the chain's tip again. */
export async function clearDaemonBehind(node) {
  return post(`/daemon-behind/${String(node).split(':')[0]}`, {});
}

// -- Where the network believes a node is --

/**
 * Move a node's address as the whole network sees it: what benchmark tells the
 * node about itself (which is where it learns its address changed), what
 * getpublicip answers, its node status, and its entry in the deterministic list.
 *
 * The container is untouched. `node` is where it really is - the address its
 * requests arrive from - and that never moves, so the fleet stays reachable and
 * every other node keeps talking to it exactly as before.
 *
 * A bare address keeps the node's own api port.
 *
 * `scope: 'all'` (default) is an address change the chain makes: benchmark moves at
 * once, and the node's status and list entry move with the next block, which
 * carries the node's confirmation at the new address, as fluxd's does.
 * `scope: 'benchmark'` also moves what benchmark tells the node about itself,
 * leaving its status and list entry: the node has noticed, the chain has not.
 * `scope: 'publicip'` moves only benchmark's public-IP probe, leaving the
 * node listed and reporting itself where it was: the state a node is in the moment
 * its address moves, and the only one in which it can notice.
 * `benchmarkPort`, under `benchmark`: benchmark's report keeps this port while the
 * node's confirmation carries `reported`'s, as FluxBench's report lags the port it
 * countersigns.
 *
 * @param {string} node Where the node really is.
 * @param {string} reported The address the network should now carry for it.
 */
export async function setNodeAddress(node, reported, { scope = 'all', benchmarkPort = null } = {}) {
  return post(`/node-address/${String(node).split(':')[0]}`, { reported, scope, benchmarkPort });
}

/**
 * Tells the stub a node's container now holds `to` instead of `from`, so its
 * requests from `to` are that node's. What the stub answers about the node is
 * unchanged: that is setNodeAddress.
 *
 * @param {string} from Bare address the container held.
 * @param {string} to Bare address it holds now.
 */
export async function recordNodeMove(from, to) {
  const r = await post('/node-moved', { from, to });
  if (r.error) throw new Error(`the daemon stub refused the move ${from} -> ${to}: ${r.error}`);
  return r;
}

/**
 * The address fluxd decides `node` is at, as fluxd 9.2.0 reports it in
 * getnetworkinfo's decided_address: FluxOS takes it as the node's own address in
 * place of FluxBench's. `address` null makes the node's fluxd one that decides none.
 * @param {string} node The node's listed address.
 * @param {string|null} address
 */
export async function setDecidedAddress(node, address) {
  return assertControlled(await post(`/decided-address/${String(node).split(':')[0]}`, { address }), 'setDecidedAddress');
}

/**
 * Hide a node from its peers' view of the network, so they answer "not available"
 * for it without probing anything.
 *
 * A peer asked whether it can reach a node consults its node list first and answers
 * outright when the address is not in it. That is an answer, not a timeout, so it
 * arrives inside the asker's budget every time - which is what makes an unreachable
 * node a deterministic fixture rather than a race.
 *
 * The node keeps seeing itself: it has its own confirmed-list gate to pass before it
 * will run the availability check at all.
 */
export async function hideNodeFromPeers(node) {
  return post(`/node-visibility/${String(node).split(':')[0]}`, { hidden: true });
}

/** Put a node back into its peers' view. */
export async function revealNodeToPeers(node) {
  return post(`/node-visibility/${String(node).split(':')[0]}`, { hidden: false });
}

/**
 * Have benchmark know no address for a node, or know it again: getbenchmarks
 * reports none and getpublicip fails, as fluxbench does when no public-IP service
 * answers it.
 */
export async function setBenchmarkUnresolved(node, unresolved = true) {
  return post(`/benchmark-unresolved/${String(node).split(':')[0]}`, { unresolved });
}

/**
 * Give one node its own confirmation schedule: it confirms every
 * `intervalBlocks` after its last confirmation, the next one due at
 * `nextHeight` (default: one interval after its last). A confirmation it sends
 * - an address change - is still mined in the next block.
 * @param {string} node Where the node really is.
 * @param {{intervalBlocks: number, nextHeight?: number}} schedule
 */
export async function setConfirmationSchedule(node, schedule) {
  return post(`/confirmation-schedule/${String(node).split(':')[0]}`, schedule);
}

/**
 * Have fluxd report that `node` last confirmed in block `height`, until it next
 * confirms.
 * @param {string} node Where the node really is.
 * @param {number} height
 */
export async function setLastConfirmed(node, height) {
  return assertControlled(await post(`/last-confirmed/${String(node).split(':')[0]}`, { height }), 'setLastConfirmed');
}

/** Return a node to the fleet's confirmation interval. */
export async function clearConfirmationSchedule(node) {
  return post(`/confirmation-schedule/${String(node).split(':')[0]}`, {});
}

/**
 * Put a node's address back to where it really is. A list entry the chain moved
 * moves back with the next block.
 */
export async function clearNodeAddress(node) {
  return post(`/node-address/${String(node).split(':')[0]}`, {});
}

// -- Per-node status --

export async function setNodeStatus(ip, status) {
  return post(`/node-status/${ip}`, { status });
}

export async function clearNodeStatus(ip) {
  return del(`/node-status/${ip}`);
}

// THE FOUR '/all' CONTROLS CHECK THEIR OWN ANSWER.
//
// Each of them was shadowed by the '/:ip' route registered above it in the stub
// and reached that handler with ip='all', which set or deleted the literal key
// 'all' and replied in the SUCCESS shape. A clear that cleared nothing looked
// exactly like a clear that worked, and the suite using it failed a minute later
// waiting for a node to come back. The stub now registers the literal routes
// first and refuses ip='all'; these read the answer so that refusal cannot be
// absorbed the way the silence was.
function assertControlled(result, what) {
  if (result && result.error) throw new Error(`${what} refused by the daemon stub: ${result.error}`);
  return result;
}

export async function setAllNodeStatus(status) {
  return assertControlled(await post('/node-status/all', { status }), 'setAllNodeStatus');
}

export async function clearAllNodeStatus() {
  return assertControlled(await del('/node-status/all'), 'clearAllNodeStatus');
}

export async function getNodeStatusOverrides() {
  return get('/node-status');
}

// -- Deterministic list --

// Seed the stub's node list with a known set (each entry needs at least an `ip`),
// updating the restore/reset baseline too — mirrors the harness's setup POST. Use
// in nodes:0 suites that exercise the node-list endpoints, which otherwise start
// from an empty list.
export async function setNodeList(nodes) {
  return post('/set-node-list', { nodes });
}

// List fixture node `num` at its fleet address under its own key and collateral,
// as the chain lists a node the fleet does not run. Not part of the restore/reset
// baseline: removeFromNodeList takes it out again.
export async function addFixtureNodeToList(num) {
  const listed = deterministicList[num - 1];
  return post('/node-list/add', { ...listed, ip: getSubnetConfig().nodeIp(num), pubkey: nodeKey(num).pubkey });
}

/**
 * List another node of the same operator at fleet node `num`'s address, in place
 * of the node listed there: its signing key, a collateral of its own, active
 * since `activeSinceMs`. FluxOS at that address is then that node.
 * @param {number} num 1-based fleet node.
 * @param {{activeSinceMs?: number}} [options]
 * @returns {Promise<string>} The new node's collateral, txhash:outidx.
 */
export async function listAnotherNodeAt(num, { activeSinceMs = Date.now() } = {}) {
  const txhash = randomBytes(32).toString('hex');
  const listed = await post(`/node-list/replace/${getSubnetConfig().nodeIp(num)}`, {
    txhash, activesince: Math.floor(activeSinceMs / 1000),
  });
  if (listed.txhash !== txhash) throw new Error(`listAnotherNodeAt(${num}): ${JSON.stringify(listed)}`);
  return `${txhash}:0`;
}

export async function removeFromNodeList(ip) {
  return post(`/node-list/remove/${ip}`);
}

export async function restoreToNodeList(ip) {
  return post(`/node-list/restore/${ip}`);
}

export async function resetNodeList() {
  return post('/node-list/reset');
}

// -- Node tier --

/**
 * The nodes at `ips` have a fluxd that certifies FluxOS's runtime key
 * (`certifyruntimekey`), as fluxd does from the identity release.
 * @param {string[]} ips
 */
export async function setCertifying(ips) {
  return post('/certifying', { ips });
}

/**
 * The node at `ip`'s owner sets new keys: `privkey` (hex) is listed as the node's
 * pending node key from the current height, and fluxd certifies under it beside
 * the key in force.
 * @param {string} ip
 * @param {string} privkey
 * @returns {Promise<{ip: string, pending_node_pubkey: string, since: number}>}
 */
export async function setPendingNodeKey(ip, privkey) {
  return post(`/node-key/${ip}/pending`, { privkey });
}

/**
 * The node at `ip`'s pending node key comes into force: the list shows it.
 * @param {string} ip
 * @returns {Promise<{ip: string, node_pubkey: string, height: number}>}
 */
export async function bringNodeKeyIntoForce(ip) {
  return post(`/node-key/${ip}/in-force`);
}

/**
 * The certificates the node at `ip`'s fluxd gives last `seconds`; null restores fluxd's seven days.
 * @param {string} ip
 * @param {number|null} seconds
 * @returns {Promise<{ip: string, seconds: number}>}
 */
export async function setCertificateLife(ip, seconds) {
  return post(`/certificate-life/${ip}`, { seconds });
}

/**
 * The node at `ip`'s fluxd refuses to certify, as one whose key store will not sign does, or
 * certifies again.
 * @param {string} ip
 * @param {boolean} refused
 * @returns {Promise<{ip: string, refused: boolean}>}
 */
export async function setCertifyRefused(ip, refused) {
  return post(`/certify-refused/${ip}`, { refused });
}

/**
 * The node at `ip`'s key is replaced with no pending phase, as a fluxd whose key
 * change wait is 0 does: the list shows `privkey`'s public key from now on.
 * @param {string} ip
 * @param {string} privkey
 * @returns {Promise<{ip: string, node_pubkey: string, height: number}>}
 */
export async function replaceNodeKey(ip, privkey) {
  return post(`/node-key/${ip}/replace`, { privkey });
}

export async function setNodeTier(ip, tier) {
  return post(`/node-tier/${ip}`, { tier });
}

// -- ArcaneOS attestation --

/**
 * Set whether a node's benchmark reports it as attested (ArcaneOS). Nodes are
 * attested by default, so only a suite that cares has to say anything.
 */
export async function setSystemSecure(ip, secure) {
  return post(`/system-secure/${ip}`, { secure });
}

export async function clearSystemSecure() {
  return del('/system-secure');
}

/**
 * Whether the benchmark of the node listed at `ip` is still running: while it is,
 * fluxbench reports it running and signs no confirmation for the node.
 * @param {string} ip The node's listed address; a port is ignored.
 * @param {boolean} running
 */
export async function setBenchmarkRunning(ip, running) {
  return post(`/benchmark-running/${String(ip).split(':')[0]}`, { running });
}

export async function clearBenchmarksRunning() {
  return del('/benchmark-running');
}

// -- RPC failure --

/**
 * Make one node's fluxd a release with neither getindexinfo nor
 * getzmqnotifications, until the stub is reset. Its FluxOS reads both from
 * flux.conf from its next start.
 * @param {string} ip Node's fleet IP, without a port.
 */
export async function runReleasedFluxd(ip) {
  return assertControlled(await post(`/released-fluxd/${ip}`), 'runReleasedFluxd');
}

export async function enableRpcFailure(ip) {
  return post(`/rpc-fail/${ip}`);
}

export async function disableRpcFailure(ip) {
  return del(`/rpc-fail/${ip}`);
}

export async function enableAllRpcFailure() {
  return assertControlled(await post('/rpc-fail/all'), 'enableAllRpcFailure');
}

export async function disableAllRpcFailure() {
  return assertControlled(await del('/rpc-fail/all'), 'disableAllRpcFailure');
}

/**
 * Make one RPC fail for one node `times` times, then answer as usual: a call the
 * node makes that the daemon refuses, which nothing else about the node shares.
 * @param {string} ip Node's fleet IP, without a port.
 * @param {string} method RPC method name, e.g. 'createconfirmationtransaction'.
 * @param {object} [options]
 * @param {number} [options.times] How many calls fail.
 */
export async function failRpc(ip, method, { times = 1 } = {}) {
  return assertControlled(await post(`/rpc-fail-method/${ip}`, { method, times }), 'failRpc');
}

/** Answer every method for one node as usual again. */
/**
 * Have fluxbench refuse to unwrap an app's key, as it does a key it cannot
 * unwrap: every spec of the app, or only the spec whose encrypted blob is
 * `blob`, on every node or only on `ip`.
 * @param {object} refusal
 * @param {string} refusal.appName
 * @param {string} [refusal.blob] One spec's enterprise blob (base64).
 * @param {string} [refusal.ip] A node's fleet IP, without a port.
 */
export async function refuseDecryption({ appName, blob = null, ip = null }) {
  const key = blob === null ? null : Buffer.from(blob, 'base64').subarray(0, 256).toString('base64');
  return post('/decrypt-refuse', { appName, key, ip });
}

/** Unwrap every key again. */
export async function clearDecryptionRefusals() {
  const res = await fetch(`${CONTROL}/decrypt-refuse`, { method: 'DELETE' });
  return res.json();
}

export async function clearRpcFailures(ip) {
  return del(`/rpc-fail-method/${ip}`);
}

// -- Request journal --

export async function getJournal({ method, sourceIp } = {}) {
  const params = new URLSearchParams();
  if (method) params.set('method', method);
  if (sourceIp) params.set('sourceIp', sourceIp);
  return get(`/journal?${params}`);
}

export async function clearJournal() {
  return del('/journal');
}

// -- Seeded RPC data --

export async function seedAddressDeltas(deltas) {
  return post('/seed-address-deltas', { deltas });
}

export async function seedAddressTxids(txids) {
  return post('/seed-address-txids', { txids });
}

export async function seedTransaction(txid, tx) {
  return post('/seed-transaction', { txid, tx });
}

export async function clearSeededData() {
  return del('/seed-data');
}

// -- Holding an RPC open --
//
// A held method does not answer until it is released, so an operation that waits
// on that answer stays in flight for exactly as long as the suite wants. Failing
// an RPC ends such an operation; holding it is how a suite tests what must not
// happen WHILE something else is running.

// A hold is a scalpel only on a method with one caller. `getbenchmarks` is
// shared across most of the app lifecycle, so holding it stops far more than
// any one cycle, and what a suite then observes is not the overlap it named.
/**
 * Hold a method for one node: every call of it from that node blocks until released.
 * The daemon handles a held call as it is released, as one that had not got to it yet;
 * with `handled` it has done what the call asks and only the answer is late, so what
 * the call changed is there for every other call meanwhile.
 * @param {string} ip Node's fleet IP, without a port.
 * @param {string} method RPC method name, e.g. 'getbenchmarks'.
 * @param {{handled?: boolean}} [options]
 */
export async function holdRpc(ip, method, { handled = false } = {}) {
  const answer = await post(`/rpc-hold/${ip}`, { method, handled });
  if (answer.handled !== handled) throw new Error(`holdRpc ${ip} ${method}: ${JSON.stringify(answer)}`);
  return answer;
}

/**
 * Release a node's held methods, answering every call waiting on one.
 * @param {string} ip Node's fleet IP, without a port.
 */
export async function releaseRpc(ip) {
  return del(`/rpc-hold/${ip}`);
}

/**
 * Release every held method on every node.
 */
export async function releaseAllRpc() {
  return del('/rpc-hold/all');
}

// -- Reset --

export async function resetAll() {
  return post('/reset');
}

/**
 * A node's pooled confirmation, and the next one it sends, stays in the mempool unmined
 * for `blocks` blocks.
 * @param {string} node Where the node really is.
 * @param {number} blocks
 */
export async function holdConfirmation(node, blocks) {
  return post(`/confirmation-hold/${String(node).split(':')[0]}`, { blocks });
}

/**
 * A confirmation of the node at its listed address, signed now, that the network's
 * mempools hold apart from the node's own fluxd and mine after `blocks`: one relayed
 * before the node's fluxd replaced it. Called again for the node, it sets only the
 * blocks left.
 * @param {string} node Where the node really is.
 * @param {number} blocks
 */
export async function confirmationInNetwork(node, blocks) {
  return post(`/confirmation-in-network/${String(node).split(':')[0]}`, { blocks });
}

/**
 * A node's pooled confirmation leaves the mempool unmined, as a fluxd restart drops it.
 * @param {string} node Where the node really is.
 */
export async function dropConfirmation(node) {
  return post(`/confirmation-drop/${String(node).split(':')[0]}`, {});
}

/**
 * A node's own fluxd no longer holds its pooled confirmation, as after a restart, while
 * its peers' do: it is still mined.
 * @param {string} node Where the node really is.
 */
export async function forgetConfirmation(node) {
  const answer = await post(`/confirmation-forget/${String(node).split(':')[0]}`, {});
  if (!answer.forgotten || !answer.pending) throw new Error(`forgetConfirmation ${node}: ${JSON.stringify(answer)}`);
  return answer;
}
