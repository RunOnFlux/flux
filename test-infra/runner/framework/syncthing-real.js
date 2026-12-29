// Reads a node's OWN syncthing daemon, for suites booted with
// `createTestEnv({ syncthing: 'binary' })`.
//
// Observers, apart from the actions a machine itself takes on its daemon
// (start, stop, scan, pause a folder). The stub's control surface
// (syncthing-control.js) scripts what a node believes about sync state, because
// with a stub there is no truth to read. With a real daemon there is, and
// scripting it would only hide what the test exists to establish - so these
// wait on what actually happened.
//
// Everything goes through the node's container, because the daemon binds
// 127.0.0.1 inside it and its API key is whatever it generated for itself.
import { execInContainer } from './container.js';
import { waitFor } from './wait.js';

// The daemon's home as FluxOS resolves it: SYNCTHING_PATH where the node sets it
// (Arcane), otherwise ~/.config/syncthing of the account FluxOS runs as (legacy).
export const SYNCTHING_HOME = '${SYNCTHING_PATH:-$(getent passwd "${FLUX_FLUXOS_USER:-root}" | cut -d: -f6)/.config/syncthing}';
const CONFIG_XML = `"${SYNCTHING_HOME}/config.xml"`;

async function apiKey(client) {
  const r = await execInContainer(client.container,
    `sed -n 's|.*<apikey>\\(.*\\)</apikey>.*|\\1|p' ${CONFIG_XML} | head -1`);
  const key = r.stdout.trim();
  if (!key) throw new Error('syncthing-real: no api key in the node\'s config.xml - is this env booted with syncthing: "binary"?');
  return key;
}

async function api(client, path) {
  const key = await apiKey(client);
  const r = await execInContainer(client.container,
    `curl -sS -H "X-API-Key: ${key}" "http://127.0.0.1:8384${path}"`);
  if (r.exitCode !== 0) throw new Error(`syncthing-real: GET ${path} failed: ${r.stderr || r.output}`);
  try {
    return JSON.parse(r.stdout);
  } catch {
    throw new Error(`syncthing-real: GET ${path} returned unparseable body: ${r.stdout.slice(0, 200)}`);
  }
}

export async function isDaemonUp(client) {
  try {
    const pong = await api(client, '/rest/system/ping');
    return pong?.ping === 'pong';
  } catch {
    return false;
  }
}

export async function getVersion(client) {
  return (await api(client, '/rest/system/version')).version;
}

export async function getDeviceId(client) {
  return (await api(client, '/rest/system/status')).myID;
}

export async function getFolders(client) {
  return api(client, '/rest/config/folders');
}

export async function getFolderStatus(client, folderId) {
  return api(client, `/rest/db/status?folder=${encodeURIComponent(folderId)}`);
}

// What this node's syncthing makes of another device's copy of a folder: { completion,
// needItems, needDeletes, needBytes, globalBytes, remoteState, ... }. Completion is of
// bytes, so it reads 100 for any copy of a folder that holds none; before v2.1.2 a
// directory counts as 128.
export async function getPeerCompletion(client, folderId, deviceId) {
  return api(client, `/rest/db/completion?folder=${encodeURIComponent(folderId)}&device=${encodeURIComponent(deviceId)}`);
}

// How this node's syncthing sees another device's side of a folder: 'valid' while
// that device shares it over a live connection, 'paused', 'notSharing' or
// 'unknown' otherwise. What FluxOS reads a peer's connection to the folder from.
export async function getRemoteState(client, folderId, deviceId) {
  return (await getPeerCompletion(client, folderId, deviceId)).remoteState;
}

// A folder is complete when the index describes something and the disk holds all
// of it. globalBytes === 0 means the index is empty, which is not the same as
// synced and must never read as done.
export async function isFolderSynced(client, folderId) {
  try {
    const s = await getFolderStatus(client, folderId);
    return s.globalBytes > 0 && s.inSyncBytes === s.globalBytes && s.needBytes === 0;
  } catch {
    return false;
  }
}

// Whether this node's index lists every file the cluster's does, `atLeast` of them. The
// question for a folder of empty files, which holds no bytes for isFolderSynced to count.
export async function holdsEveryFile(client, folderId, atLeast) {
  const s = await getFolderStatus(client, folderId);
  return s.globalFiles >= atLeast && s.localFiles === s.globalFiles && s.needFiles === 0;
}

// The devices this node's syncthing is configured with, as {deviceID, name}.
export async function getConfiguredDevices(client) {
  const devices = await api(client, '/rest/config/devices');
  return devices.map(({ deviceID, name }) => ({ deviceID, name }));
}

// Configure a device on this node's syncthing directly, as an older FluxOS that
// took any answer at an address for that address's device would have left it.
export async function addDevice(client, { deviceID, name, address }) {
  const key = await apiKey(client);
  const body = Buffer.from(JSON.stringify({ deviceID, name, addresses: [address] })).toString('base64');
  const r = await execInContainer(client.container,
    `echo ${body} | base64 -d | curl -sS -X POST -H "X-API-Key: ${key}" -H "Content-Type: application/json" `
    + '--data-binary @- "http://127.0.0.1:8384/rest/config/devices"');
  if (r.exitCode !== 0) throw new Error(`syncthing-real: adding device ${name} failed: ${r.stderr || r.output}`);
}

// Which peers this node is actually connected to, by device id.
export async function getConnectedDevices(client) {
  const conns = await api(client, '/rest/system/connections');
  return Object.entries(conns.connections || {})
    .filter(([, c]) => c.connected)
    .map(([id]) => id);
}

// Drops this node's live connections to the given peers at once: pausing a device
// closes its connection and resuming it lets syncthing dial again, so a traffic block
// set first keeps it closed. A link cut by a traffic block alone stays up until
// syncthing's receive timeout, five minutes. Returns once none of them is connected.
export async function dropConnections(client, peers) {
  const key = await apiKey(client);
  const ids = await Promise.all(peers.map((peer) => getDeviceId(peer)));
  for (const id of ids) {
    for (const op of ['pause', 'resume']) {
      // eslint-disable-next-line no-await-in-loop
      const r = await execInContainer(client.container,
        `curl -sS -f -X POST -H "X-API-Key: ${key}" "http://127.0.0.1:8384/rest/system/${op}?device=${id}"`);
      if (r.exitCode !== 0) throw new Error(`syncthing-real: ${op} of device ${id} failed: ${r.stderr || r.output}`);
    }
  }
  await waitFor(async () => {
    const connected = await getConnectedDevices(client);
    return ids.every((id) => !connected.includes(id));
  }, { timeout: 60000, interval: 1000, label: `${client.container}'s syncthing has dropped its peers` });
}

// This node's live connections, each with the transport syncthing reports for it
// (tcp-client, tcp-server, quic-client, quic-server, relay-...).
export async function getConnections(client) {
  const conns = await api(client, '/rest/system/connections');
  return Object.entries(conns.connections || {})
    .filter(([, c]) => c.connected)
    .map(([deviceID, c]) => ({ deviceID, type: c.type }));
}

// The release this node's running syncthing reports, without its leading v.
export async function getDaemonVersion(client) {
  return (await api(client, '/rest/system/version')).version.replace(/^v/, '');
}

// Whether a syncthing release hears a device's whole list again once the device has
// left a folder and come back: from v2.1.2.
export function hearsADeviceAgain(version) {
  const [major, minor, patch] = version.split('.').map((part) => parseInt(part, 10));
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 2)));
}

// The marker name FluxOS gives a folder while its own index is read, for the type the
// folder had, on the node's own syncthing: under `anew` where that daemon does not hear
// a device's whole list again.
export async function indexReadMarkerName(client, type) {
  return `.stfolder/own-index-read/${hearsADeviceAgain(await getDaemonVersion(client)) ? '' : 'anew/'}${type}`;
}

// The syncthing release the node's image installed.
export async function installedSyncthingVersion(client) {
  const r = await execInContainer(client.container, "dpkg-query -W -f='${Version}' syncthing");
  if (r.exitCode !== 0) throw new Error(`syncthing-real: no installed syncthing package: ${r.output}`);
  return r.stdout.trim();
}

// The addresses this node's syncthing listens on.
export async function getListenAddresses(client) {
  return (await api(client, '/rest/config/options')).listenAddresses;
}

// Ask the daemon to look at the folder NOW. Without this a test that writes into a
// volume waits on syncthing's own rescan interval, which is an hour by default - so
// "the daemon has not noticed yet" reads identically to "the write never landed".
export async function scanFolder(client, folderId) {
  const key = await apiKey(client);
  const r = await execInContainer(client.container,
    `curl -sS -X POST -H "X-API-Key: ${key}" "http://127.0.0.1:8384/rest/db/scan?folder=${encodeURIComponent(folderId)}"`);
  if (r.exitCode !== 0) throw new Error(`syncthing-real: scan of ${folderId} failed: ${r.stderr || r.output}`);
}

/**
 * Has the daemon scan a folder whose volume is away, and returns once it has the folder in
 * error: without its marker a folder is read no further.
 * @param {object} client
 * @param {string} folderId
 * @returns {Promise<void>}
 */
export async function scanIntoError(client, folderId) {
  await scanFolder(client, folderId);
  await waitFor(async () => (await getFolderStatus(client, folderId)).state === 'error', {
    timeout: 60000, interval: 1000, label: `syncthing has ${folderId} in error`,
  });
}

// What is actually on disk inside the folder, which is the only thing that
// settles whether data moved. The index can describe files a node does not have.
export async function listFolderFiles(client, path) {
  const r = await execInContainer(client.container, `ls -A "${path}" 2>/dev/null | sort | tr '\\n' ' '`);
  return r.stdout.trim();
}

// One folder's config as the daemon holds it: type, syncOwnership,
// maxConflicts, devices and the rest. Null when the folder does not exist.
export async function getFolderConfig(client, folderId) {
  const folders = await getFolders(client);
  return folders.find((f) => f.id === folderId) ?? null;
}

// Owner and mode of a path on the node's disk, as numbers: { uid, gid, mode }
// with mode the octal permission string stat prints (e.g. '755'). Null when
// the path does not exist.
export async function statPath(client, path) {
  const r = await execInContainer(client.container, `stat -c '%u %g %a' "${path}" 2>/dev/null`);
  const [uid, gid, mode] = r.stdout.trim().split(' ');
  if (r.exitCode !== 0 || mode === undefined) return null;
  return { uid: Number(uid), gid: Number(gid), mode };
}

// One file's record in the daemon's index: `global` is the version the cluster
// agrees on, with `global.platform.Unix` the owner it carries ({ UID, GID,
// OwnerName, GroupName }), `local` this node's own. `file` is relative to the
// folder root.
export async function getFileInfo(client, folderId, file) {
  return api(client, `/rest/db/file?folder=${encodeURIComponent(folderId)}&file=${encodeURIComponent(file)}`);
}

// Whether the daemon's index holds a version of a file that the cluster would
// pull: a global record that is neither invalid nor deleted. A receive-only
// folder announces its local changes as invalid, which no peer pulls. `file` is
// relative to the folder root.
export async function holdsValidVersion(client, folderId, file) {
  const key = await apiKey(client);
  const r = await execInContainer(client.container,
    `curl -sS -w '\\n%{http_code}' -H "X-API-Key: ${key}" "http://127.0.0.1:8384/rest/db/file?folder=${encodeURIComponent(folderId)}&file=${encodeURIComponent(file)}"`);
  const lines = r.stdout.trimEnd().split('\n');
  const status = lines.pop();
  if (status === '404') return false;
  if (status !== '200') throw new Error(`syncthing-real: index read for ${file} answered ${status || r.output}`);
  const { global } = JSON.parse(lines.join('\n'));
  return !!global && !global.invalid && !global.deleted;
}

// The node's own syncthing processes, as FluxOS matches them: by name, in the
// node's PID namespace. An app's syncthing runs in its container's.
const NODE_SYNCTHING = 'pgrep -x syncthing --ns 1 --nslist pid';

// What each of the node's own syncthing processes resolves owners against: the
// sha256 of its /etc/passwd followed by its /etc/group, as that process sees
// them - the value numericIdTables.js calls TABLES_SHA256 when they are the
// numeric id tables. Empty when no syncthing runs.
export async function syncthingIdTables(client) {
  const r = await execInContainer(client.container,
    `for p in $(${NODE_SYNCTHING}); do echo "$p $(cat /proc/$p/root/etc/passwd /proc/$p/root/etc/group | sha256sum | cut -c1-64)"; done`);
  return r.stdout.trim().split('\n').filter(Boolean).map((line) => {
    const [pid, tables] = line.split(' ');
    return { pid: Number(pid), tables };
  });
}

// A file's content on the node's disk, or null when it does not exist.
export async function readPath(client, path) {
  const r = await execInContainer(client.container, `cat "${path}" 2>/dev/null`);
  return r.exitCode === 0 ? r.stdout : null;
}

// Start the node's own daemon again after something stopped it, the way the OS
// starts it, and wait until it answers.
// `paused` true or false starts it with or without --paused whatever the node
// was built with; left out, as the node's OS would.
export async function startDaemon(client, { timeout = 60000, interval = 1000, paused } = {}) {
  const pausedEnv = paused === undefined ? '' : `FLUX_SYNCTHING_PAUSED=${paused ? '1' : ''} `;
  const r = await execInContainer(client.container, `${pausedEnv}/flux/test-infra/start-syncthing.sh`);
  if (r.exitCode !== 0) throw new Error(`syncthing-real: could not start the daemon: ${r.output}`);
  const start = Date.now();
  while (Date.now() - start < timeout) {
    // eslint-disable-next-line no-await-in-loop
    if (await isDaemonUp(client)) return;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setTimeout(resolve, interval); });
  }
  throw new Error(`syncthing-real: the daemon did not answer within ${timeout}ms of starting`);
}

// Writes into a STOPPED daemon's folder database the state a lost index update leaves:
// nothing of a device's for the named items, and the sequence reached with that device
// past them, so the device has no reason to send them again. The node's own records stay.
// Answers how many records it dropped.
export async function loseDeviceRecords(client, folderId, { deviceId, names, sequence }) {
  const script = `
import glob, json, sqlite3, sys
home, folder, device, names, sequence = sys.argv[1], sys.argv[2], sys.argv[3], json.loads(sys.argv[4]), int(sys.argv[5])
main = sqlite3.connect(glob.glob(home + '/index-v2/main.db')[0])
database = main.execute('select database_name from folders where folder_id = ?', (folder,)).fetchone()[0]
db = sqlite3.connect(home + '/index-v2/' + database)
peer = db.execute('select idx from devices where device_id = ?', (device,)).fetchone()[0]
slots = ','.join('?' * len(names))
items = [row[0] for row in db.execute('select idx from file_names where name in (' + slots + ')', names)]
slots = ','.join('?' * len(items))
gone = db.execute('delete from files where device_idx = ? and name_idx in (' + slots + ')', [peer] + items).rowcount
local = db.execute("select idx from devices where device_id like '7777777%'").fetchone()[0]
db.execute('update files set local_flags = (local_flags | 16) & ~32 where device_idx = ? and name_idx in (' + slots + ')', [local] + items)
db.execute('update indexids set sequence = ? where device_idx = ?', (sequence, peer))
db.commit()
print(gone)
`;
  const r = await execInContainer(client.container, [
    'python3', '-c', script, await execInContainer(client.container, `echo ${SYNCTHING_HOME}`).then((home) => home.stdout.trim()),
    folderId, deviceId, JSON.stringify(names), String(sequence),
  ]);
  if (r.exitCode !== 0) throw new Error(`syncthing-real: could not lose the records: ${r.output}`);
  return Number(r.stdout.trim());
}

// Stop the node's own daemon outright, as a machine going down stops it.
export async function stopDaemon(client) {
  await execInContainer(client.container, 'pkill -KILL -x syncthing --ns 1 --nslist pid; true');
}

// Pause or resume one folder, as FluxOS's pauseAllFolders does folder by folder -
// so a FluxOS that stops partway leaves some of a node's folders paused and the
// rest shared. Peers then read this node's connection to that folder as closed.
export async function setFolderPaused(client, folderId, paused) {
  const key = await apiKey(client);
  const r = await execInContainer(client.container,
    `curl -sS -f -X PATCH -H "X-API-Key: ${key}" -H "Content-Type: application/json" -d '{"paused":${paused ? 'true' : 'false'}}' "http://127.0.0.1:8384/rest/config/folders/${encodeURIComponent(folderId)}"`);
  if (r.exitCode !== 0) throw new Error(`syncthing-real: ${paused ? 'pause' : 'resume'} of ${folderId} failed: ${r.stderr || r.output}`);
}

// Changes the given fields of one folder's config on the node's daemon, the
// rest as the daemon holds them.
export async function patchFolderConfig(client, folderId, fields) {
  const key = await apiKey(client);
  const r = await execInContainer(client.container,
    `curl -sS -f -X PATCH -H "X-API-Key: ${key}" -H "Content-Type: application/json" -d '${JSON.stringify(fields)}' "http://127.0.0.1:8384/rest/config/folders/${encodeURIComponent(folderId)}"`);
  if (r.exitCode !== 0) throw new Error(`syncthing-real: patch of ${folderId} with ${JSON.stringify(fields)} failed: ${r.stderr || r.output}`);
}

/**
 * Limits how fast this node's daemon receives, over the fleet's own network too, so a
 * large file is a long time arriving and the folder that takes it is behind meanwhile,
 * its bytes still moving. 0 lifts the limit.
 * @param {object} client
 * @param {number} kibPerSecond
 */
export async function setReceiveLimit(client, kibPerSecond) {
  const key = await apiKey(client);
  const fields = JSON.stringify({ maxRecvKbps: kibPerSecond, limitBandwidthInLan: kibPerSecond > 0 });
  const r = await execInContainer(client.container,
    `curl -sS -f -X PATCH -H "X-API-Key: ${key}" -H "Content-Type: application/json" -d '${fields}' "http://127.0.0.1:8384/rest/config/options"`);
  if (r.exitCode !== 0) throw new Error(`syncthing-real: a receive limit of ${kibPerSecond} KiB/s was not set: ${r.stderr || r.output}`);
  const options = await api(client, '/rest/config/options');
  if (options.maxRecvKbps !== kibPerSecond) throw new Error(`syncthing-real: the receive limit reads ${options.maxRecvKbps}, not ${kibPerSecond}`);
}

/**
 * Turns off the daemon's own watch of a folder's files and returns once the folder has
 * been scanned since: what then changes on disk is found only by a scan something asks
 * for, or by the rescan interval. With the watch on, any earlier write brings a scan
 * within ten seconds, whatever a suite has changed meanwhile.
 */
export async function stopWatching(client, folderId) {
  await patchFolderConfig(client, folderId, { fsWatcherEnabled: false });
  await scanFolder(client, folderId);
  if ((await getFolderConfig(client, folderId)).fsWatcherEnabled !== false) throw new Error(`syncthing-real: the watch of ${folderId} is still on`);
}

// Takes a folder out of the node's daemon's config, its data and its peers left as they are.
export async function removeFolderConfig(client, folderId) {
  const key = await apiKey(client);
  const r = await execInContainer(client.container,
    `curl -sS -f -X DELETE -H "X-API-Key: ${key}" "http://127.0.0.1:8384/rest/config/folders/${encodeURIComponent(folderId)}"`);
  if (r.exitCode !== 0) throw new Error(`syncthing-real: removal of ${folderId} failed: ${r.stderr || r.output}`);
}

// Limits what the node's daemon sends to every peer, the fleet's own network included, so a
// large file stays part-sent for as long as a test needs. 0 lifts the limit.
export async function limitSendRate(client, kibPerSecond) {
  const key = await apiKey(client);
  const r = await execInContainer(client.container,
    `curl -sS -f -X PATCH -H "X-API-Key: ${key}" -H "Content-Type: application/json" -d '{"maxSendKbps":${kibPerSecond},"limitBandwidthInLan":${kibPerSecond > 0}}' "http://127.0.0.1:8384/rest/config/options"`);
  if (r.exitCode !== 0) throw new Error(`syncthing-real: limiting the send rate failed: ${r.stderr || r.output}`);
}

// The daemon's own event log since `since`, optionally of named types - e.g.
// StateChanged (a folder starting a scan) and ConfigSaved (a folder's type
// changed). Event ids are ordered, so two events can be put in order, and
// they restart from 1 when the daemon does.
//
// Filtered here, not with the API's `events=`: syncthing creates the
// subscription for a filter the first time it is asked for, so a filtered read
// holds nothing from before that. The default subscription runs from start-up.
export async function getDaemonEvents(client, { since = 0, events = [] } = {}) {
  const all = await api(client, `/rest/events?since=${since}&timeout=1`);
  return events.length ? all.filter((e) => events.includes(e.type)) : all;
}

// The id of the newest event the daemon holds, to measure later events from.
export async function lastDaemonEventId(client) {
  const all = await getDaemonEvents(client);
  return all.length ? all[all.length - 1].id : 0;
}

// What the daemon records about each device: { <deviceID>: { lastSeen, ... } }.
// lastSeen is 1970-01-01 for a device it has never been connected to.
export async function getDeviceStats(client) {
  return api(client, '/rest/stats/device');
}

// The folders peers have offered this daemon that it holds no folder for:
// { <folderID>: { offeredBy: { <deviceID>: { time, label, ... } } } }.
export async function getPendingFolders(client) {
  return api(client, '/rest/cluster/pending/folders');
}

// The devices the daemon has configured, as syncthing holds them.
export async function getConfigDevices(client) {
  return api(client, '/rest/config/devices');
}

// The command line of every syncthing process on the node, each as one string.
export async function syncthingCommandLines(client) {
  const r = await execInContainer(client.container,
    'for p in $(pgrep -x syncthing); do tr "\\0" " " < /proc/$p/cmdline; echo; done');
  return r.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

// Wait for an event in the daemon's own stream, the one `match` accepts, after
// `since` (an event id of this daemon; ids restart with it). Reads the stream by
// long poll, so it returns once syncthing has recorded the event, not on a
// schedule. Answers the event.
export async function waitForDaemonEvent(client, match, { since = 0, timeout = 120000, label = 'a daemon event' } = {}) {
  const deadline = Date.now() + timeout;
  let after = since;
  while (Date.now() < deadline) {
    const waitS = Math.max(1, Math.min(30, Math.floor((deadline - Date.now()) / 1000)));
    // eslint-disable-next-line no-await-in-loop
    const events = await api(client, `/rest/events?since=${after}&timeout=${waitS}`).catch(() => []);
    const found = events.find(match);
    if (found) return found;
    if (events.length) after = events[events.length - 1].id;
  }
  throw new Error(`syncthing-real: no ${label} within ${timeout}ms`);
}

// The daemon recording a folder config with these fields, e.g.
// { type: 'receiveonly', paused: false }.
export const folderSaved = (folderId, fields) => (event) => event.type === 'ConfigSaved'
  && (event.data?.folders || []).some((f) => f.id === folderId && Object.entries(fields).every(([key, value]) => f[key] === value));

// The daemon finishing one file: pulled onto this node ('update') or removed
// from it ('delete'), without an error.
export const itemFinished = (folderId, item, action) => (event) => event.type === 'ItemFinished'
  && event.data?.folder === folderId && event.data?.item === item && event.data?.action === action && !event.data?.error;
