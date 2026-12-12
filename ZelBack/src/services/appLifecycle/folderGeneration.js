// Which holders of a g: app share its folders with each other.
//
// A primary that is cut off, or whose host froze, may still be writing when a
// standby takes its place, and every holder passes on what it receives: one holder
// still sharing with the old primary carries its writes to the new one. So the
// holders that may share are named, not the ones that may not: a holder that never
// heard of a take-over is outside it, never inside.
//
// A standby that takes an app over from a holder it counted free by its silence
// opens a generation of the app's folders: a number above the one it holds, its own
// address, and the holders admitted to it, at first itself alone. It asks every
// other holder it did not free to join (POST /apps/foldergeneration). A holder that
// joins shares from then on only within the generation, and answers with its
// folders' sequence; the standby starts once it holds everything each joined holder
// held when it joined.
//
// A holder shares a g: folder only with the holders its own generation admits
// (syncthingMonitor), and syncthing shares a folder only between two devices that
// both list each other, so two holders share only within one generation. A holder
// with no generation shares with every holder.
//
// Every other holder - the replaced primary, one the ask did not reach, one placed
// later - comes in one way: a member hands it the generation, which does not admit
// it; it stops any g: component it runs, keeps its copy and shares it with no
// holder, and answers that it is ready; the primary admits it and hands the new
// list to every member; the holder empties its g: folders as it takes the list that
// names it, and takes them back receiving. Its copy is the app's only one until
// then if the generation's members are lost. Emptying drops the folder's sync
// records with it: a folder only made receive-only keeps announcing what it
// scanned while sending.
//
// A take-over waits for every member of the generation it opened from that answers,
// until it joins; one that does not answer is given up
// once the election counts it free by its silence. It asks every holder again on
// each pass. Two take-overs never wait on each other: one opened from the same
// generation as another, with no holder joined to it, gives way to it when that one
// orders after it, and one this node opened and never started gives way to a
// take-over opened from it; one that meets a member of a newer started generation
// gives its own up and takes that generation, outside it. One that meets a member
// of the generation it opened from running the app gives its own up and goes back
// to that generation, and so does every holder that joined it.
//
// Limits. A node that holds the newest data and is lost before any other copy
// pulled it takes that data with it: the app starts again, after the standby's
// wait, on the copies left. And every decision here is one holder's, from what it
// can see; a second fault around a fence can still empty or stop the better copy
// (cutoffFence). FluxOS v9 replaces these local decisions with a grant from a
// quorum of the app's holders.

const log = require('../../lib/log');
const fluxEventBus = require('../utils/fluxEventBus');
const globalState = require('../utils/globalState');
const messageHelper = require('../messageHelper');
const serviceHelper = require('../serviceHelper');
const peerIdentityService = require('../peerIdentityService');
const syncthingService = require('../syncthingService');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const registryManager = require('../appDatabase/registryManager');
const appReconciler = require('../appMonitoring/appReconciler');
const syncthingFolderWrites = require('../appMonitoring/syncthingFolderWrites');
const { signedPeerRequest } = require('../appMonitoring/peerFolderLiveness');
const { nodeCallerOf } = require('../utils/privileges');
const { normalizeSocketAddress, socketAddressesMatch } = require('../utils/socketAddressUtils');
const { appsFolder } = require('../utils/appConstants');
const { isSyncedRootName } = require('../appSystem/volumeReservedNames');
const primaryRole = require('./primaryRole');

const ASK_TIMEOUT_MS = 10000;
const MAX_MEMBERS = 64;

/**
 * Orders two generations: by number, then by the address that opened it. No
 * generation orders before every one.
 * @param {{n: number, by: string}|null} a
 * @param {{n: number, by: string}|null} b
 * @returns {number} Below 0, 0 or above 0.
 */
function compare(a, b) {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  if (a.n !== b.n) return a.n - b.n;
  if (a.by === b.by) return 0;
  return a.by < b.by ? -1 : 1;
}

function idOf(generation) {
  return generation ? { n: generation.n, by: generation.by } : null;
}

function admits(generation, peer) {
  return generation.members.some((member) => socketAddressesMatch(member, peer));
}

// Writes to one app's generation, from the election and from the route, one at a time.
const locks = new Map();
function locked(appName, work) {
  const before = locks.get(appName) ?? Promise.resolve();
  const run = before.then(work, work);
  const settled = run.catch(() => {});
  locks.set(appName, settled);
  settled.then(() => { if (locks.get(appName) === settled) locks.delete(appName); });
  return run;
}

/**
 * Makes each g: folder of the app shared with the devices of the given holders
 * alone, at once: the folder monitor writes the same on its next pass.
 * @param {Array<{appId: string}>} members
 * @param {string[]} peers Socket addresses.
 * @returns {Promise<void>}
 */
async function shareOnlyWith(members, peers) {
  const [devices, ownId] = await Promise.all([syncthingService.getConfigDevices(), syncthingService.getDeviceId()]);
  const allowed = new Set((Array.isArray(devices) ? devices : [])
    .filter((device) => peers.some((peer) => socketAddressesMatch(peer, device.name)))
    .map((device) => device.deviceID));
  await Promise.all(members.map(async ({ appId }) => {
    const folder = await syncthingFolderWrites.folderConfig(appId);
    if (!folder) return;
    const kept = folder.devices.filter((device) => device.deviceID === ownId || allowed.has(device.deviceID));
    const added = [...allowed].filter((id) => !kept.some((device) => device.deviceID === id)).map((deviceID) => ({ deviceID }));
    if (added.length === 0 && kept.length === folder.devices.length) return;
    const response = await syncthingFolderWrites.patchFolder(appId, { devices: [...kept, ...added] });
    if (response?.status !== 'success') throw new Error(`${appId} could not be limited to its generation`);
  }));
}

// Stores a generation that names other holders. A device list for the app's
// folders read before it is not written (syncthingFolderWrites).
async function setMembers(appName, members, generation) {
  await appsRuntimeState.setGeneration(appName, generation);
  syncthingFolderWrites.generationChanged(members.map(({ appId }) => appId));
}

// Removes every entry at the root of a component's volume that syncthing syncs:
// what the spec keeps off the network, and syncthing's own files, stay.
async function dropSyncedData(appId, unsyncedSubdirs = []) {
  const root = `${appsFolder}${appId}`;
  const listed = await serviceHelper.runCommand('find', {
    runAsRoot: true, params: [root, '-mindepth', '1', '-maxdepth', '1', '-printf', '%f\\n'],
  });
  if (listed.error) throw listed.error;
  const names = String(listed.stdout || '').split('\n').filter((name) => name && isSyncedRootName(name, unsyncedSubdirs));
  // eslint-disable-next-line no-restricted-syntax
  for (const name of names) {
    // eslint-disable-next-line no-await-in-loop
    const removed = await serviceHelper.runCommand('rm', { runAsRoot: true, params: ['-rf', `${root}/${name}`] });
    if (removed.error) throw removed.error;
  }
}

/**
 * Drops this node's g: folders of an app, sync records and synced data both, and
 * has them taken back as receive-only: the folder monitor creates a folder it finds
 * missing as a new receiving copy, which takes the holders' data. A receiving
 * folder's revert keeps a file this node itself wrote once it holds the holders'
 * index, so the copy is emptied rather than reverted.
 * @param {string} appName
 * @param {Array<{identifier: string, appId: string, unsyncedSubdirs?: string[]}>} members
 * @returns {Promise<boolean>} Whether every folder was dropped.
 */
async function resetFolders(appName, members) {
  const dropped = await Promise.all(members.map(async ({ appId, unsyncedSubdirs }) => {
    const response = await syncthingFolderWrites.deleteFolder(appId).catch(() => null);
    if (response?.status !== 'success' && response?.data?.httpStatus !== 404) return false;
    try {
      await dropSyncedData(appId, unsyncedSubdirs);
    } catch (error) {
      log.error(`folderGeneration - ${appName}: ${appId} could not be emptied: ${error.message}`);
      return false;
    }
    globalState.receiveOnlySyncthingAppsCache.set(appId, { restarted: false, numberOfExecutions: 0 });
    return true;
  }));
  if (!dropped.every(Boolean)) return false;
  const generation = idOf(await appsRuntimeState.generationOf(appName));
  log.info(`folderGeneration - ${appName}: dropped its g: folders; they come back receiving the holders' copy`);
  fluxEventBus.publish('copy:reset', { appName, folders: members.map(({ appId }) => appId), generation });
  return true;
}

// Whether each component runs here or is being started; unreadable counts as running.
async function runningOf(members) {
  return Promise.all(members.map(async ({ identifier }) => {
    if (primaryRole.isPrimary(identifier) || primaryRole.inTransition(identifier) === primaryRole.Role.PROMOTING) return true;
    const actual = await appReconciler.dockerActual(identifier).catch(() => null);
    return actual === null || actual.running === true;
  }));
}

async function runsAny(members) {
  return (await runningOf(members)).some(Boolean);
}

async function sequencesOf(members) {
  const entries = await Promise.all(members.map(async ({ appId }) => {
    const status = await syncthingService.getDbStatus(appId).catch(() => null);
    return [appId, Number.isInteger(status?.sequence) ? status.sequence : 0];
  }));
  return Object.fromEntries(entries);
}

// Holds everything announced to it: nothing left to pull.
async function caughtUp(members) {
  const statuses = await Promise.all(members.map(({ appId }) => syncthingService.getDbStatus(appId).catch(() => null)));
  return statuses.every((status) => status && status.needTotalItems === 0);
}

async function holdsWhatTheyHeld(members, joined) {
  if (!(await caughtUp(members))) return false;
  const devices = await syncthingService.getConfigDevices();
  const checks = joined.flatMap(({ peer, sequences }) => {
    const deviceID = devices.find((device) => socketAddressesMatch(peer, device.name))?.deviceID;
    return members.map(async ({ appId }) => {
      const wanted = sequences?.[appId] ?? 0;
      if (!wanted) return true;
      if (!deviceID) return false;
      const completion = await syncthingService.getDbCompletion({ folder: appId, device: deviceID }).catch(() => null);
      return (completion?.sequence ?? -1) >= wanted;
    });
  });
  return (await Promise.all(checks)).every(Boolean);
}

async function askHolder(holder, fields, localSocketAddr) {
  return peerIdentityService.askSigned(
    holder,
    '/apps/foldergeneration',
    peerIdentityService.AnswerPurpose.FOLDER_GENERATION,
    async (challenge) => (await signedPeerRequest(holder, challenge, (version) => ({
      ...fields, [version === 2 ? 'asker' : 'from']: localSocketAddr,
    }))) ?? {},
    { timeout: ASK_TIMEOUT_MS },
  ).catch((error) => ({ verdict: 'error', reason: error.message }));
}

/**
 * Whether this node opened the generation it holds and has not yet started on it.
 * @param {string} appName
 * @param {string} localSocketAddr
 * @returns {Promise<boolean>}
 */
async function openingHere(appName, localSocketAddr) {
  const held = await appsRuntimeState.generationOf(appName);
  return Boolean(held?.opening) && socketAddressesMatch(held.by, localSocketAddr);
}

/**
 * Opens a generation of the app's folders to take the app over, or goes on with
 * the one this node opened and has not started on, and says whether this node
 * now holds everything the holders that joined it held when they last answered.
 * Once it does, the generation is this node's to start on. Each pass asks every
 * other holder in the app's locations to join, and does not start while a member
 * of the generation it was opened from answers without joining. A node its own generation leaves out opens one only once it is
 * ready for it and while no member of it answers holding it; it asks only holders
 * outside it, and starts on the copy it kept.
 * @param {string} appName
 * @param {Array<{identifier: string, appId: string}>} members Every g: component of the app.
 * @param {string[]} freed The holders counted free by their silence.
 * @param {string} localSocketAddr
 * @param {object} [opts]
 * @param {string} [opts.decision] The election's decision the take-over carries out.
 * @returns {Promise<boolean>} Whether this node may start the app.
 */
async function openGeneration(appName, members, freed, localSocketAddr, { decision } = {}) {
  const own = normalizeSocketAddress(localSocketAddr);
  let generation;
  try {
    generation = await locked(appName, async () => {
      const held = await appsRuntimeState.generationOf(appName);
      if (held?.opening && socketAddressesMatch(held.by, own)) return held;
      const outside = Boolean(held) && !admits(held, own);
      if (outside) {
        if (compare(await appsRuntimeState.readyGenerationOf(appName), held) !== 0) {
          log.info(`folderGeneration - ${appName}: not taking it over, generation ${held.n} of ${held.by} leaves this node out and it is not ready for it`);
          return null;
        }
        if (await memberHolds(appName, held, own)) {
          log.info(`folderGeneration - ${appName}: not taking it over, a member of generation ${held.n} answers holding it`);
          return null;
        }
      }
      if (!(await caughtUp(members))) {
        log.info(`folderGeneration - ${appName}: not taking it over yet, this copy has not pulled everything announced to it`);
        return null;
      }
      const opened = {
        n: (held?.n ?? 0) + 1,
        by: own,
        members: [own],
        opening: {
          previous: idOf(held),
          previousMembers: held ? [...held.members] : null,
          ...(outside ? { outside: true } : {}),
          freed: freed.map(normalizeSocketAddress),
          sequences: {},
          ...(decision ? { decision } : {}),
        },
      };
      await setMembers(appName, members, opened);
      await shareOnlyWith(members, []);
      fluxEventBus.publish('generation:opened', { appName, generation: idOf(opened), freed: opened.opening.freed });
      return opened;
    });
  } catch (error) {
    log.error(`folderGeneration - ${appName}: the generation could not be opened, not starting: ${error.message}`);
    return false;
  }
  if (!generation) return false;

  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.GENERATION_BEFORE_ASKS, appName);
  const { previous, previousMembers = null, outside = false } = generation.opening;
  const locations = await registryManager.appLocation(appName).catch(() => null);
  if (!locations) return false;
  // Taken over from outside, on the copy it kept: a member of the generation it was
  // opened from holds that generation's data, and neither joins nor starts beside it.
  const holders = locations.map((location) => normalizeSocketAddress(location.ip))
    .filter((ip) => ip && !socketAddressesMatch(ip, own)
      && !(outside && (previousMembers ?? []).some((member) => socketAddressesMatch(member, ip))));
  const answers = await Promise.all(holders.map(async (holder) => {
    const asked = await askHolder(holder, {
      folder: members[0].appId, generation: { ...idOf(generation), members: [own, holder] }, previous,
    }, own);
    const answered = asked.verdict === peerIdentityService.IdentityVerdict.VERIFIED;
    const joined = answered && asked.answer?.joined === true && compare(asked.answer.generation, generation) === 0;
    if (!joined) log.warn(`folderGeneration - ${appName}: ${holder} is not in generation ${generation.n} (${asked.answer?.refused ?? asked.verdict})`);
    return {
      peer: holder,
      joined,
      answered,
      refused: answered ? asked.answer?.refused : undefined,
      theirs: answered && !joined ? (asked.answer?.generation ?? null) : null,
      sequences: joined ? asked.answer.sequences : null,
    };
  }));

  // A member of the generation it was opened from runs the app: the world it
  // replaces is alive.
  const runner = answers.find(({
    peer, answered, joined, theirs, refused,
  }) => answered && !joined && refused === 'running' && compare(theirs, previous) === 0 && (!theirs || admits(theirs, peer)));
  if (runner) return giveWay(appName, members, generation, runner.peer);

  const newer = answers.find(({ answered, joined, theirs }) => answered && !joined && theirs
    && compare(theirs, previous) > 0 && compare(theirs, generation) !== 0);
  if (newer) {
    const { theirs, peer } = newer;
    if (!theirs.opening && Array.isArray(theirs.members) && admits(theirs, peer) && generation.members.length === 1) {
      return adopt(appName, members, generation, theirs, peer);
    }
    log.warn(`folderGeneration - ${appName}: ${peer} holds a newer generation than the one this node opened generation ${generation.n} from; not starting`);
    return false;
  }
  // A member of the generation it was opened from that answers holds that world's
  // data: the take-over waits until it joins.
  const awaited = answers.filter(({
    peer, answered, joined, theirs,
  }) => answered && !joined && compare(theirs, previous) === 0 && (!theirs || admits(theirs, peer)));
  if (awaited.length) {
    log.info(`folderGeneration - ${appName}: not starting generation ${generation.n} yet, ${awaited.map(({ peer }) => peer).join(', ')} of the generation it was opened from has not joined`);
    fluxEventBus.count('masterSlave:decision', members[0].identifier, 'generationAwaitsMember');
    return false;
  }
  if (outside && await memberHolds(appName, previous && { ...previous, members: previousMembers ?? [] }, own)) {
    log.info(`folderGeneration - ${appName}: not starting generation ${generation.n}, a member of the generation it was opened from answers holding it`);
    return false;
  }

  // A joined holder that no longer answers keeps what it last answered; one gone
  // from the app's locations is left out.
  try {
    generation = await locked(appName, async () => {
      const held = await appsRuntimeState.generationOf(appName);
      if (compare(held, generation) !== 0 || !held.opening) throw new Error('a newer generation replaced it');
      const sequences = { ...held.opening.sequences };
      answers.filter(({ joined }) => joined).forEach(({ peer, sequences: answered }) => { sequences[peer] = answered ?? {}; });
      const kept = Object.keys(sequences).filter((peer) => holders.some((holder) => socketAddressesMatch(holder, peer)));
      const updated = {
        ...held,
        members: [own, ...kept],
        opening: { ...held.opening, sequences: Object.fromEntries(kept.map((peer) => [peer, sequences[peer]])) },
      };
      await setMembers(appName, members, updated);
      await shareOnlyWith(members, updated.members);
      return updated;
    });
  } catch (error) {
    log.error(`folderGeneration - ${appName}: not starting on generation ${generation.n}: ${error.message}`);
    return false;
  }

  const joined = Object.entries(generation.opening.sequences).map(([peer, sequences]) => ({ peer, sequences }));
  if (!(await holdsWhatTheyHeld(members, joined))) {
    log.info(`folderGeneration - ${appName}: not starting yet, this copy does not hold what the holders of generation ${generation.n} held`);
    fluxEventBus.count('masterSlave:decision', members[0].identifier, 'generationUnsynced');
    return false;
  }
  try {
    await locked(appName, async () => {
      const held = await appsRuntimeState.generationOf(appName);
      if (compare(held, generation) !== 0) throw new Error('a newer generation replaced it');
      await appsRuntimeState.setGeneration(appName, { n: held.n, by: held.by, members: held.members });
    });
  } catch (error) {
    log.error(`folderGeneration - ${appName}: not starting on generation ${generation.n}: ${error.message}`);
    return false;
  }
  fluxEventBus.publish('generation:started', { appName, generation: { n: generation.n, by: generation.by, members: generation.members } });
  return true;
}

// Gives up a take-over not started for the generation it was opened from, a member
// of which runs the app, and tells every holder that joined it to go back.
async function giveWay(appName, members, opened, peer) {
  const { previous, previousMembers = null } = opened.opening;
  const back = previous ? { ...previous, members: [...(previousMembers ?? [])] } : null;
  let joined = [];
  try {
    joined = await locked(appName, async () => {
      const held = await appsRuntimeState.generationOf(appName);
      if (compare(held, opened) !== 0 || !held.opening) return null;
      await setMembers(appName, members, back);
      if (back) await shareOnlyWith(members, back.members);
      return held.members.filter((member) => !socketAddressesMatch(member, opened.by));
    });
  } catch (error) {
    log.error(`folderGeneration - ${appName}: generation ${opened.n} could not be given up: ${error.message}`);
    return false;
  }
  if (!joined) return false;
  log.warn(`folderGeneration - ${appName}: gave up generation ${opened.n}, which it never started on, for generation ${previous?.n ?? 0} that ${peer} runs`);
  fluxEventBus.publish('generation:gaveWay', { appName, generation: idOf(opened), to: idOf(back) });
  await Promise.all(joined.map((member) => askHolder(member, {
    folder: members[0].appId, generation: back, givenUp: idOf(opened),
  }, opened.by)));
  return false;
}

// Whether a member of the given generation, other than this node, answers holding it.
async function memberHolds(appName, generation, own) {
  if (!generation) return false;
  const answers = await Promise.all(generation.members.filter((member) => !socketAddressesMatch(member, own)).map((member) => heldOn(member)));
  return answers.some((answer) => compare(answer?.generation?.[appName] ?? null, generation) === 0);
}

// Gives up a take-over no holder joined for a newer started generation a member of
// it answers holding, outside it: the generation's writer admits this node later.
async function adopt(appName, members, opened, theirs, peer) {
  try {
    const taken = await locked(appName, async () => {
      const held = await appsRuntimeState.generationOf(appName);
      if (compare(held, opened) !== 0 || !held.opening || held.members.length !== 1) return false;
      await setMembers(appName, members, { n: theirs.n, by: theirs.by, members: [...theirs.members] });
      await shareOnlyWith(members, []);
      return true;
    });
    if (taken) {
      log.warn(`folderGeneration - ${appName}: gave up generation ${opened.n}, which no holder joined, for generation ${theirs.n} of ${theirs.by} that ${peer} holds; outside it`);
      fluxEventBus.publish('generation:gaveWay', { appName, generation: idOf(opened), to: idOf(theirs) });
    }
  } catch (error) {
    log.error(`folderGeneration - ${appName}: generation ${theirs.n} could not be taken: ${error.message}`);
  }
  return false;
}

/**
 * Whether this node may start the app's g: components within the generation it
 * holds: every other holder answers that it holds that same generation, both
 * admitting each other - or none holds any. Otherwise the start opens a new one, so
 * it holds what every holder that joins holds.
 * @param {string} appName
 * @param {string} localSocketAddr
 * @returns {Promise<boolean>}
 */
async function startsWithin(appName, localSocketAddr) {
  const own = normalizeSocketAddress(localSocketAddr);
  const generation = await appsRuntimeState.generationOf(appName);
  if (generation && !admits(generation, own)) return false;
  const locations = await registryManager.appLocation(appName);
  const others = locations.map((location) => normalizeSocketAddress(location.ip))
    .filter((ip) => ip && !socketAddressesMatch(ip, own));
  const answers = await Promise.all(others.map((holder) => heldOn(holder)));
  return answers.every((answer, i) => answer
    && compare(answer.generation?.[appName] ?? null, generation) === 0
    && (!generation || admits(generation, others[i])));
}

async function heldOn(holder) {
  const asked = await peerIdentityService.askSigned(holder, '/apps/heldcomponents', peerIdentityService.AnswerPurpose.HELD_COMPONENTS, {}, { timeout: ASK_TIMEOUT_MS })
    .catch(() => null);
  return asked?.verdict === peerIdentityService.IdentityVerdict.VERIFIED ? asked.answer : null;
}

/**
 * Whether this node stands down for another node named the app's primary. With
 * no generation it does. Within one it does only for a node the generation
 * admits, or one that answers holding a newer generation: a node outside it is
 * a replaced copy, which its writer tells to stop (generationPass), and standing
 * down for it leaves the app to a copy that does not hold the generation's data.
 * @param {string} appName
 * @param {string} named The named node's socket address.
 * @returns {Promise<boolean>}
 */
async function standsDownFor(appName, named) {
  const held = await appsRuntimeState.generationOf(appName);
  if (!held || admits(held, named)) return true;
  const answer = await heldOn(named);
  return compare(answer?.generation?.[appName] ?? null, held) > 0;
}

// Members that hold the generation's current list, per app.
const told = new Map();

/**
 * One election pass of the app's generation, on a node whose election runs.
 *
 * A node outside its own generation stops the g: components it runs and, running
 * none, is ready to be admitted, keeping its copy. The generation's writer - the
 * primary, running or stopped by its owner, whose folder sends - hands its
 * generation to each holder it does not admit that holds it or an older one,
 * admits one ready for it, and hands the list to every member that does not yet
 * hold it.
 * @param {string} appName
 * @param {Array<{identifier: string, appId: string, free?: boolean}>} members
 * @param {string} localSocketAddr
 * @returns {Promise<void>}
 */
async function generationPass(appName, members, localSocketAddr) {
  const own = normalizeSocketAddress(localSocketAddr);
  let generation = await appsRuntimeState.generationOf(appName);
  if (!generation) return;

  if (!admits(generation, own)) {
    const running = await runningOf(members);
    const stopped = members.filter((member, i) => running[i] && primaryRole.standDown(member.identifier, member.appId, { running: true }))
      .map(({ identifier }) => identifier);
    if (stopped.length) {
      log.warn(`folderGeneration - ${appName}: generation ${generation.n} of ${generation.by} does not admit this node; stopping ${stopped.join(', ')}`);
      fluxEventBus.publish('generation:outside', { appName, generation: idOf(generation), stopped });
      return;
    }
    if (running.some(Boolean)) return;
    if (compare(await appsRuntimeState.readyGenerationOf(appName), generation) === 0) return;
    await appsRuntimeState.recordReady(appName, idOf(generation));
    log.info(`folderGeneration - ${appName}: outside generation ${generation.n} of ${generation.by}; ready to be admitted, its copy kept until then`);
    fluxEventBus.publish('copy:ready', { appName, generation: idOf(generation) });
    return;
  }

  // The generation's writer admits: the primary, running or stopped by its owner,
  // whose folder still sends.
  const writer = members.some(({ identifier }) => primaryRole.isPrimary(identifier))
    || (await Promise.all(members.map(({ appId }) => syncthingFolderWrites.folderConfig(appId).catch(() => null))))
      .some((folder) => folder?.type === 'sendreceive');
  if (!writer) return;
  const locations = await registryManager.appLocation(appName).catch(() => []);
  const outside = locations.map((location) => normalizeSocketAddress(location.ip))
    .filter((ip) => ip && !socketAddressesMatch(ip, own) && !admits(generation, ip));

  // eslint-disable-next-line no-restricted-syntax
  for (const holder of outside) {
    // eslint-disable-next-line no-await-in-loop
    const answer = await heldOn(holder);
    if (!answer) continue;
    const theirs = answer.generation?.[appName] ?? null;
    const order = compare(theirs, generation);
    if (order > 0) continue;
    if (order === 0 && compare(answer.ready?.[appName] ?? null, generation) === 0) {
      // eslint-disable-next-line no-await-in-loop
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.GENERATION_BEFORE_ADMIT, appName);
      // eslint-disable-next-line no-await-in-loop
      generation = await locked(appName, async () => {
        const held = await appsRuntimeState.generationOf(appName);
        if (compare(held, generation) !== 0 || admits(held, holder)) return held;
        const admitted = { ...held, members: [...held.members, holder] };
        await setMembers(appName, members, admitted);
        await shareOnlyWith(members, admitted.members);
        return admitted;
      });
      if (admits(generation, holder)) {
        log.info(`folderGeneration - ${appName}: ${holder} is ready for generation ${generation.n}; admitted`);
        fluxEventBus.publish('generation:admitted', { appName, peer: holder, generation: idOf(generation) });
      }
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    await askHolder(holder, { folder: members[0].appId, generation }, own);
  }

  const version = JSON.stringify(generation);
  const current = told.get(appName);
  const holding = current?.version === version ? current.members : new Set();
  // eslint-disable-next-line no-restricted-syntax
  for (const member of generation.members.filter((peer) => !socketAddressesMatch(peer, own) && !holding.has(peer))) {
    // eslint-disable-next-line no-await-in-loop
    const asked = await askHolder(member, { folder: members[0].appId, generation }, own);
    if (asked.verdict === peerIdentityService.IdentityVerdict.VERIFIED && asked.answer?.joined === true) holding.add(member);
  }
  told.set(appName, { version, members: holding });
}

// appName -> members, as the election last read them: the route answers for an
// app by one of its folders.
const knownMembers = new Map();

/**
 * Records the g: components of an app, as the election reads them each pass.
 * @param {string} appName
 * @param {Array<{identifier: string, appId: string}>} members
 */
function noteMembers(appName, members) {
  knownMembers.set(appName, members.map(({ identifier, appId, unsyncedSubdirs }) => ({ identifier, appId, unsyncedSubdirs })));
}

function appOfFolder(folder) {
  // eslint-disable-next-line no-restricted-syntax
  for (const [appName, members] of knownMembers) {
    if (members.some(({ appId }) => appId === folder)) return { appName, members };
  }
  return null;
}

function readGeneration(body) {
  const generation = body?.generation;
  const valid = generation && Number.isInteger(generation.n) && generation.n > 0 && typeof generation.by === 'string'
    && Array.isArray(generation.members) && generation.members.length > 0 && generation.members.length <= MAX_MEMBERS
    && generation.members.every((member) => typeof member === 'string' && normalizeSocketAddress(member));
  if (!valid) throw new Error('a generation { n, by, members } is required');
  return { n: generation.n, by: normalizeSocketAddress(generation.by) ?? generation.by, members: generation.members.map(normalizeSocketAddress) };
}

function readGivenUp(body) {
  const { givenUp } = body;
  if (givenUp === null || givenUp === undefined) return null;
  if (!Number.isInteger(givenUp.n) || typeof givenUp.by !== 'string') throw new Error('givenUp must be { n, by }');
  return { n: givenUp.n, by: normalizeSocketAddress(givenUp.by) ?? givenUp.by };
}

function readPrevious(body) {
  const { previous } = body;
  if (previous === null || previous === undefined) return null;
  if (!Number.isInteger(previous.n) || typeof previous.by !== 'string') throw new Error('previous must be { n, by } or null');
  return { n: previous.n, by: normalizeSocketAddress(previous.by) ?? previous.by };
}

/**
 * Whether a take-over this node opened and has not started on gives way to the
 * offered one, which names it: one opened from the generation this node's was, with
 * no holder joined to this node's, that orders after it; or one opened from this
 * node's own. A take-over this node opened from outside its generation never does.
 * @param {object} held This node's generation, opening.
 * @param {object} offered
 * @param {{n: number, by: string}|null} previous The generation the offered one was opened from.
 * @returns {boolean}
 */
function givesWayTo(held, offered, previous) {
  if (held.opening.outside) return false;
  if (compare(previous, idOf(held)) === 0) return true;
  return compare(previous, held.opening.previous ?? null) === 0 && held.members.length === 1 && compare(offered, held) > 0;
}

// The answer to an offer this node does not join: the generation it holds, as
// /apps/heldcomponents gives it (appsRuntimeState.generationAnswers).
function refusal(held, refused) {
  return {
    generation: held ? {
      n: held.n, by: held.by, members: [...held.members], ...(held.opening ? { opening: { previous: held.opening.previous ?? null } } : {}),
    } : null,
    joined: false,
    ...(refused ? { refused } : {}),
  };
}

/**
 * Goes back to the generation a take-over this node joined was opened from, once
 * its opener gave it up, while this node holds that take-over's generation and
 * runs nothing.
 * @param {object} app { appName, members }
 * @param {object|null} held
 * @param {object|null} back The generation the take-over was opened from.
 * @param {{n: number, by: string}} givenUp The take-over's generation.
 * @returns {Promise<object>} The answer.
 */
async function goBack(app, held, back, givenUp) {
  const { appName, members } = app;
  if (compare(held, givenUp) !== 0) return refusal(held, 'another generation');
  if (await runsAny(members)) return refusal(held, 'running');
  await setMembers(appName, members, back);
  if (back) await shareOnlyWith(members, back.members);
  log.info(`folderGeneration - ${appName}: generation ${givenUp.n} of ${givenUp.by} was given up; back in generation ${back?.n ?? 0}`);
  fluxEventBus.publish('generation:gaveWay', { appName, generation: idOf(givenUp), to: idOf(back) });
  return { generation: idOf(back), joined: true };
}

/**
 * Takes a generation another holder hands this node, when it is newer than the
 * one held or is the held one's list. A copy outside the generation it held is
 * emptied as it enters the offered one.
 * @param {object} app { appName, members }
 * @param {object} offered The generation.
 * @param {string} own This node's socket address.
 * @returns {Promise<object>} The answer.
 */
async function take(app, offered, own, { previous, givenUp } = {}) {
  const { appName, members } = app;
  const held = await appsRuntimeState.generationOf(appName);
  if (givenUp) return goBack(app, held, offered, givenUp);
  const order = compare(offered, held);
  const named = admits(offered, own);
  if (order < 0) return refusal(held, 'older');
  const outside = Boolean(held) && !admits(held, own);
  const opening = Boolean(held?.opening) && socketAddressesMatch(held.by, own);
  if (order > 0 && named) {
    if (opening) {
      if (!givesWayTo(held, offered, previous ?? null)) return refusal(held, 'opening');
    } else {
      // It joins only from the world the opener held: a holder on another generation,
      // or outside its own and not ready for it, holds what that world must not take.
      if (compare(held, previous ?? null) !== 0) return refusal(held, 'another generation');
      if (outside && compare(await appsRuntimeState.readyGenerationOf(appName), held) !== 0) return refusal(held, 'not ready');
      // A fenced copy holds what its cut-off world wrote: it is released first.
      if (await appsRuntimeState.fencedOf(appName)) return refusal(held, 'fenced');
      if (await runsAny(members)) return refusal(held, 'running');
    }
  }
  if (order === 0 && named && outside
    && compare(await appsRuntimeState.readyGenerationOf(appName), offered) !== 0) {
    return refusal(held, 'not ready');
  }
  if (order === 0 && !named && outside) return refusal(held);

  if (named && outside && !(await resetFolders(appName, members))) return refusal(held, 'not emptied');
  await setMembers(appName, members, offered);
  await shareOnlyWith(members, named ? offered.members : []);
  fluxEventBus.publish('generation:joined', { appName, generation: idOf(offered), member: named });
  if (opening && order > 0) {
    log.info(`folderGeneration - ${appName}: gave up generation ${held.n}, which it opened and never started on, for generation ${offered.n} of ${offered.by}`);
    fluxEventBus.publish('generation:gaveWay', { appName, generation: idOf(held), to: idOf(offered) });
  }
  if (named) {
    log.info(`folderGeneration - ${appName}: in generation ${offered.n} of ${offered.by}`);
    return { generation: idOf(offered), joined: true, sequences: await sequencesOf(members) };
  }
  log.warn(`folderGeneration - ${appName}: generation ${offered.n} of ${offered.by} does not admit this node; it keeps its copy and shares with no holder until admitted`);
  return { generation: idOf(offered), joined: false };
}

/**
 * POST /apps/foldergeneration: another holder of the app hands this node a
 * generation of the app's folders - to join a take-over, to admit it, to give
 * it the list, to tell it that it is outside, or, with `givenUp`, to send it back
 * to the generation a take-over it joined was opened from. The answer is signed
 * for the asker's challenge.
 * @param {object} req
 * @param {object} res
 * @returns {Promise<object>}
 */
async function folderGeneration(req, res) {
  try {
    const body = serviceHelper.ensureObject(req?.body) || {};
    if (typeof body.folder !== 'string') throw new Error('folder is required');
    const givenUp = readGivenUp(body);
    const offered = givenUp && (body.generation === null || body.generation === undefined) ? null : readGeneration(body);
    const app = appOfFolder(body.folder);
    if (!app) throw new Error(`no g: app here holds ${body.folder}`);
    const seal = peerIdentityService.answerSealer(peerIdentityService.AnswerPurpose.FOLDER_GENERATION, body, nodeCallerOf(req)?.collateral);
    // eslint-disable-next-line global-require
    const { getLocalSocketAddress } = require('../fluxNetworkHelper');
    const own = normalizeSocketAddress(await getLocalSocketAddress());
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.GENERATION_BEFORE_TAKE, app.appName);
    const answer = await locked(app.appName, () => take(app, offered, own, { previous: readPrevious(body), givenUp }));
    return res.json(messageHelper.createDataMessage(await seal({ folder: body.folder, ...answer })));
  } catch (error) {
    log.error(error);
    return res.json(messageHelper.createErrorMessage(error.message || error, error.name, error.code));
  }
}

module.exports = {
  compare,
  resetFolders,
  openGeneration,
  openingHere,
  startsWithin,
  generationPass,
  noteMembers,
  folderGeneration,
  standsDownFor,
};
