// Drives the syncthing stub's per-(node ip, folder) sync state. The stub serves
// every node, keyed by the node's source IP, so `ip` targets one node; omit it
// (or pass '*') to drive every node's view of that folder. `folder` is the
// syncthing folder id FluxOS assigns to the component (== the reconciler
// identifier); read it from getSyncthingState() if unsure.
import { getSubnetConfig } from './subnet-config.js';
import { controlFetch } from './control-fetch.js';

const CONTROL = process.env.SYNCTHING_CONTROL || `http://${getSubnetConfig().syncthing}:8385`;

export const GLOBAL_BYTES = 100000;

async function post(path, body) {
  const res = await controlFetch(`${CONTROL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body != null ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

async function get(path) {
  const res = await controlFetch(`${CONTROL}${path}`);
  return res.json();
}

const declarationListeners = new Set();

/**
 * Calls `listener` around each change to a folder's declared sync state, and the
 * declaring call returns only once it has settled.
 *
 * A declaration that reports bytes in sync on the disk is told twice: with `ahead`,
 * the bytes it will report, before the stub is given it, and again once the stub has
 * it. A syncthing reports bytes in sync only once they are on the disk, so a listener
 * that keeps the disk puts them there on the first call. Every other change is told
 * once the stub has it.
 * @param {(change: {ip: string, folder: string, ahead?: number} | {all: true}) => Promise<void>} listener
 *   ip '*' is every node; {all: true} is a reset of every declaration.
 * @returns {() => void} Removes the listener.
 */
export function onSyncDeclaration(listener) {
  declarationListeners.add(listener);
  return () => declarationListeners.delete(listener);
}

async function declared(change) {
  await Promise.all([...declarationListeners].map((listener) => listener(change)));
}

export async function getSyncthingState() {
  return get('/state');
}

/**
 * The type the stub holds for a node's folder: what FluxOS last configured it as.
 * @param {string} nodeIp The node's bare address.
 * @param {string} folderId
 * @returns {Promise<string|null>} null when the node has no such folder.
 */
export async function folderType(nodeIp, folderId) {
  const state = await getSyncthingState();
  const node = state.nodes.find((n) => n.ip === nodeIp);
  return node?.folders?.find((f) => f.id === folderId)?.type ?? null;
}

/**
 * Tells the stub a node's container now holds `to` instead of `from`, so its
 * requests from `to` reach the same syncthing: a node keeps its device ID and
 * folders when its address changes.
 *
 * @param {string} from Bare address the container held.
 * @param {string} to Bare address it holds now.
 */
export async function recordNodeMove(from, to) {
  const r = await post('/node-moved', { from, to });
  if (r.error) throw new Error(`the syncthing stub refused the move ${from} -> ${to}: ${r.error}`);
  return r;
}

// Folder config is stored as current state, so a change and the change that
// undoes it cancel out: a folder paused for an operation and resumed afterwards
// reads identically to one nothing touched. These expose the ordered write
// history instead, which is what answers "what did this operation do, and to
// WHICH folder" - the question a composed app turns on, since its folders are
// per component and the app name names none of them.
export async function resetFolderWrites(ip = '*') {
  return post('/folder-writes-reset', { ip });
}

export async function getFolderWrites(ip) {
  const state = await getSyncthingState();
  const node = state.nodes.find((n) => n.ip === ip);
  return node ? node.folderWrites : [];
}

// A node's folder writes that have arrived and not yet taken effect.
export async function getPendingFolderWrites(ip) {
  const state = await getSyncthingState();
  return state.nodes.find((n) => n.ip === ip)?.pendingFolderWrites ?? [];
}

// One node's config for one folder, as the stub holds it; undefined if none.
export async function getFolderConfig(ip, folder) {
  const state = await getSyncthingState();
  return state.nodes.find((n) => n.ip === ip)?.folders.find((f) => f.id === folder);
}

// Changes fields of one node's folder config as something other than FluxOS
// would: not recorded as a folder write.
export async function setFolderConfig({ ip, folder, fields }) {
  return post('/folder-config', { ip, id: folder, fields });
}

// How long a scan of a folder takes; omit ip or folder for every one, 0 clears.
export async function setScanDuration({ ip = '*', folder = '*', ms = 0 }) {
  return post('/scan-duration', { ip, folder, ms });
}

// How long a folder takes to restart after its config changes, on every node.
// Omitted, the stub's default.
export async function setFolderRestartMs(ms) {
  return post('/folder-restart-ms', ms === undefined ? {} : { ms });
}

// The scans this node has asked for, in order: { id, seq }. seq is numbered from
// the same sequence as getFolderWrites' entries, so a scan and a write can be
// ordered against each other.
export async function getFolderScans(ip) {
  const state = await getSyncthingState();
  const node = state.nodes.find((n) => n.ip === ip);
  return node ? node.folderScans : [];
}

// The scans this node has asked for that are still running: { id, arrivedSeq, arrivedAt }.
export async function getPendingFolderScans(ip) {
  const state = await getSyncthingState();
  return state.nodes.find((n) => n.ip === ip)?.pendingFolderScans ?? [];
}

// What one node's syncthing reports as a device's lastSeen. `lastSeen` is a Date
// or ISO string, or null for a device the node has never been connected to.
// Omit viewerIp to set it for every node.
export async function setDeviceLastSeen({ viewerIp = '*', deviceIp, lastSeen }) {
  const device = await stubDeviceId(deviceIp);
  const value = lastSeen instanceof Date ? lastSeen.toISOString() : lastSeen;
  return post('/device-last-seen', { ip: viewerIp === '*' ? '*' : viewerIp.split(':')[0], device, lastSeen: value });
}

// Back to "every device was last seen now" for this device.
export async function clearDeviceLastSeen({ viewerIp = '*', deviceIp }) {
  const device = await stubDeviceId(deviceIp);
  return post('/device-last-seen', { ip: viewerIp === '*' ? '*' : viewerIp.split(':')[0], device });
}

// The paused/resumed pairs this operation applied, in order, as folder ids.
export async function getPauseWrites(ip) {
  return (await getFolderWrites(ip))
    .filter((w) => w.method === 'patch' && w.body && typeof w.body.paused === 'boolean')
    .map((w) => ({ id: w.id, paused: w.body.paused }));
}

// Raw setter for /rest/db/status.
//
// receiveOnlyChangedFiles has NO DEFAULT, deliberately. It is the one field here whose
// truth lives on the node's disk rather than in the control plane - the stub runs in its
// own container and the appdata sits in a per-component loop-mounted image it cannot
// reach, so it can only ever report what a test told it. Defaulted to 0 it said "this
// folder holds no local changes" on behalf of every caller that had not thought about
// it, which is a claim, not an absence.
//
// That default is what let a cold-start suite pass against a node whose f: mount leaves
// a zero-length file on the volume: real syncthing counts that file, the stub reported 0
// because nobody had said otherwise, and the deadlock the suite is named for could not
// occur in it. Stating the number is cheap; being handed one is not.
//
// The stub reports no directories, so globalBytes are bytes in files; left out,
// globalFiles is the one file they need. The node's volume holds the bytes it reports
// in sync, as a real sync leaves them - the harness writes them there
// (synced-data-keeper.js), before the stub reports them. A suite describing an index
// the disk contradicts, such as a stale index over a wiped volume, passes onDisk: false.
export async function setSyncState({
  ip = '*', folder, state = 'idle', globalBytes = 0, globalFiles, inSyncBytes = 0,
  receiveOnlyChangedFiles, localChanged = null, onDisk = true,
}) {
  if (receiveOnlyChangedFiles === undefined && !Array.isArray(localChanged)) {
    throw new Error(
      `setSyncState(${folder}): receiveOnlyChangedFiles must be stated. It is what the node's own `
      + 'disk would report, and the stub cannot read a disk. If the folder genuinely holds nothing, '
      + 'pass 0; if the app declares an f:/m:/ml: mount, a real daemon would count that scaffolding '
      + 'and this suite belongs on syncthing: \'binary\' instead.',
    );
  }
  // as the stub's /disk-claims will count them
  const onDiskBytes = onDisk ? Math.max(0, Number(inSyncBytes) || 0) : 0;
  if (onDiskBytes > 0) await declared({ ip, folder, ahead: onDiskBytes });
  const result = await post('/sync-state', {
    ip, folder, state, globalBytes, globalFiles, inSyncBytes, receiveOnlyChangedFiles, localChanged, onDisk,
  });
  await declared({ ip, folder });
  return result;
}

// The bytes each node's volume should hold per folder, as the stub's declared sync
// state puts them: [{ ip, folder, bytes }], ip '*' for every node without its own.
export async function getDiskClaims() {
  return get('/disk-claims');
}

// Fully synced (reads as 100% -> safe to start).
export async function setSynced({ ip = '*', folder }) {
  return setSyncState({
    ip, folder, state: 'idle', globalBytes: GLOBAL_BYTES, inSyncBytes: GLOBAL_BYTES, receiveOnlyChangedFiles: 0,
  });
}

// Actively syncing, not yet complete (reads as <100%, still progressing).
export async function setSyncing({ ip = '*', folder, percent = 50 }) {
  return setSyncState({
    ip, folder, state: 'syncing', globalBytes: GLOBAL_BYTES, inSyncBytes: Math.round((GLOBAL_BYTES * percent) / 100), receiveOnlyChangedFiles: 0,
  });
}

// Stalled: IDLE with frozen inSyncBytes - no blocks arriving and syncthing not
// working. (An ACTIVE state with flat bytes is healthy under the stall ladder -
// e.g. a long sync-preparing phase - so 'syncing' would never stall.) The
// override is sticky, so every poll returns the same bytes; the ladder nudges
// after stallNudgeAfterMs and escalates from there.
export async function setStalled({ ip = '*', folder, percent = 50 }) {
  return setSyncState({
    ip, folder, state: 'idle', globalBytes: GLOBAL_BYTES, inSyncBytes: Math.round((GLOBAL_BYTES * percent) / 100), receiveOnlyChangedFiles: 0,
  });
}

// Active-but-flat: syncthing reports it is WORKING (sync-preparing) while bytes
// stay frozen - the shape that must NEVER count toward the stall verdict.
export async function setActiveFlat({ ip = '*', folder, percent = 50 }) {
  return setSyncState({
    ip, folder, state: 'sync-preparing', globalBytes: GLOBAL_BYTES, inSyncBytes: Math.round((GLOBAL_BYTES * percent) / 100), receiveOnlyChangedFiles: 0,
  });
}

// Local foreign files in a receiveonly folder (invisible to completion metrics;
// the promotion gate must revert them before flipping to sendreceive).
export async function setLocalChanges({ ip = '*', folder, files = 1 }) {
  return setSyncState({
    ip, folder, state: 'idle', globalBytes: GLOBAL_BYTES, inSyncBytes: GLOBAL_BYTES, receiveOnlyChangedFiles: files,
  });
}

// EMPTY global index (globalBytes 0) with local changes present - the data-loss
// trap: completion reads a vacuous 100% (needBytes 0), so the percentage-based
// isSynced is true while receiveOnlyChangedFiles reveals the local-only data. A
// node holding the only copy before peers reconnect (reboot/partition) sits here;
// the gate must NOT revert/promote against it (db/revert here deletes the only copy).
export async function setLocalChangesEmptyGlobal({ ip = '*', folder, files = 1 }) {
  return setSyncState({
    ip, folder, state: 'idle', globalBytes: 0, inSyncBytes: 0, receiveOnlyChangedFiles: files,
  });
}

// Raw setter for /rest/db/completion (a peer's view of the folder).
// remoteState 'valid' (default) = connected peer; 'unknown' = disconnected peer
// whose last-known index still reports the completion (the production trust
// rule must not believe it).
export async function setPeerCompletion({
  ip = '*', folder, device = '*', completion, remoteState,
}) {
  return post('/peer-completion', {
    ip, folder, device, completion, remoteState,
  });
}

// No peer holds the full data (every peer < 100%). Explicitly not connection
// testimony: without the remoteState, the stub's read-back default stamps the
// bare completion 'valid', and "nobody has the data" quietly becomes "every
// device you ask about is a connected peer at 0%" - a phantom witness that
// outranks device-specific evidence from the viewer's own wildcard key.
export async function setNoPeerData({ ip = '*', folder }) {
  return setPeerCompletion({ ip, folder, completion: 0, remoteState: 'unknown' });
}

// A peer holds the full data (100%) and is CONNECTED (trusted source).
export async function setPeerHasData({ ip = '*', folder }) {
  return setPeerCompletion({
    ip, folder, completion: 100, remoteState: 'valid',
  });
}

// A peer reports 100% from its last-known index but is DISCONNECTED - the
// source-offline shape (stale completion must not bless nudges or removal).
export async function setPeerDisconnected({ ip = '*', folder }) {
  return setPeerCompletion({
    ip, folder, completion: 100, remoteState: 'unknown',
  });
}

// A declared source that has been cut off - a partition or a dead machine, as
// the viewer's syncthing sees it within its ReceiveTimeout (which the harness
// compresses to zero, as it does every timing). setSynced writes its testimony
// against the source's own device id, which outranks the wildcard forms above,
// so severing overwrites that same key: resolve the device, mark it
// disconnected. A suite that cuts a declared source off from the fleet
// declares this consequence too, or the fleet keeps trusting a connection
// that no longer exists.
// The device id the stub gives a node, by its address. A write against a device
// the stub does not know would fall back to a wildcard or to nothing - a fixture
// that silently does nothing - so an unknown node fails loudly.
async function stubDeviceId(deviceIp) {
  const bare = deviceIp.split(':')[0];
  const device = ((await getSyncthingState()).nodes || []).find((n) => n.ip.split(':')[0] === bare)?.deviceId;
  if (!device) throw new Error(`syncthing-control: the stub has no device for ${deviceIp}`);
  return device;
}

export async function severPeerSync({ folder, deviceIp, viewerIp = '*' }) {
  const device = await stubDeviceId(deviceIp);
  return setPeerCompletion({
    ip: viewerIp === '*' ? '*' : viewerIp.split(':')[0], folder, device, completion: 0, remoteState: 'unknown',
  });
}

// Device pause/resume calls the node has issued (the stall ladder's nudge).
export async function getNudges(ip) {
  return get(`/nudges${ip ? `?ip=${ip}` : ''}`);
}

// Inject an event into a node's /rest/events buffer (edge accelerator input).
export async function injectSyncthingEvent({ ip = '*', type, data = {} }) {
  return post('/events-inject', { ip, type, data });
}

// Reset a node's event-id counter to 1 (the id half of a syncthing restart).
// Note: a consumer holding a stale high `since` observes NOTHING after a bare
// id reset (the API never returns events below `since`) - the observable shape
// of a restart is the outage window (setEventsOutage).
export async function resetSyncthingEventIds(ip) {
  return post('/events-reset-ids', { ip });
}

// Take a node's /rest/events endpoint down/up - the long-poll dies with
// transport errors for the duration, exactly how a syncthing restart looks
// from the consumer's side.
export async function setEventsOutage({ ip = '*', enabled = true }) {
  return post('/events-outage', { ip, enabled });
}

// Take a node's /rest/config/devices down/up while /rest/config/folders keeps
// answering. Those are two reads on one monitor pass, and which folders a node
// holds writable is answered by the folder half alone - so this is how a suite
// proves a device read it could not complete does not withhold a folder list the
// node already has.
export async function setDeviceConfigOutage({ ip = '*', enabled = true }) {
  return post('/device-config-outage', { ip, enabled });
}

// How many device reads the stub has actually turned away for this node. An
// outage that silently failed to apply reads exactly like the behaviour under
// test working, and this is observable where the node's log is not: a suite that
// restarts a node loses that container's log stream.
export async function getDeviceConfigRefusals(ip) {
  const answer = await get(`/device-config-refusals${ip ? `?ip=${ip}` : ''}`);
  return answer?.refusals ?? 0;
}

// The folder status endpoint errors for this folder - the node can verify
// NOTHING (post-redesign contract: never remove without evidence; wait).
export async function setStatusUnreadable({ ip = '*', folder }) {
  const result = await post('/sync-state', {
    ip, folder, statusUnreadable: true,
  });
  await declared({ ip, folder });
  return result;
}

export async function clearStatusUnreadable({ ip = '*', folder }) {
  const result = await post('/sync-state', { ip, folder }); // plain override, readable again
  await declared({ ip, folder });
  return result;
}

export async function resetSyncState() {
  const result = await post('/sync-reset');
  await declared({ all: true });
  return result;
}

// Make a node's folder PATCHes take `ms` to apply, as a syncthing slow to apply
// a change would; every config change queued behind one waits for it. ms=0
// clears.
export async function setFolderPatchDelay({ ip = '*', ms = 0 }) {
  return post('/folder-patch-delay', { ip, ms });
}

// A folder in a true cold-start shape on every holder: an empty global of its own
// and no connected peer holding the data. Set before install, so the first election
// sees it rather than the stub's default phantom-synced peer. Honest only for a bare
// g:/r: component: an f:/m:/ml: mount leaves FluxOS scaffolding on the volume that a
// real daemon counts and the stub cannot see, so those shapes run on syncthing: 'binary'.
export async function pinColdStart(holders, folder) {
  const subnet = getSubnetConfig();
  await Promise.all(holders.map((i) => Promise.all([
    setSyncState({
      ip: subnet.nodeIp(i + 1), folder, state: 'idle', globalBytes: 0, inSyncBytes: 0, receiveOnlyChangedFiles: 0,
    }),
    setNoPeerData({ ip: subnet.nodeIp(i + 1), folder }),
  ])));
}

// The owner's data on one holder, declared as ENTRIES rather than a count, because
// localHoldings totals the entry list and excludes the scaffolding in it by type and
// by name. Written after pinColdStart, which it overwrites for this one node.
export async function pinHolding(index, folder, bytes) {
  const subnet = getSubnetConfig();
  const modified = new Date().toISOString();
  await setSyncState({
    ip: subnet.nodeIp(index + 1),
    folder,
    state: 'idle',
    globalBytes: 0,
    inSyncBytes: 0,
    localChanged: [
      {
        name: 'appdata', type: 'FILE_INFO_TYPE_DIRECTORY', size: 128, deleted: false, modified,
      },
      {
        name: 'appdata/seed-data', type: 'FILE_INFO_TYPE_FILE', size: bytes, deleted: false, modified,
      },
    ],
  });
  await setNoPeerData({ ip: subnet.nodeIp(index + 1), folder });
}
