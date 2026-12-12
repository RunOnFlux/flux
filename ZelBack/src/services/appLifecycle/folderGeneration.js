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
// it; it stops any g: component it runs, drops its g: folders and takes them back
// receiving; the primary admits it once it answers that it reset holding that
// generation, and hands the new list to every member. A reset drops the folder's
// sync records with it: a folder only made receive-only keeps announcing what it
// scanned while sending.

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
 * index, so the copy is emptied rather than reverted. Records the generation it
 * was made in.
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
  await appsRuntimeState.recordFolderReset(appName, generation);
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
 * Once it does, the generation is this node's to start on. A generation once
 * opened is never given up: each election pass goes on with it until it starts,
 * or until a newer one replaces it. A node its own generation leaves out opens one
 * only once it has reset holding it, and while no member of it answers holding it.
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
      if (held && !admits(held, own)) {
        if (compare(await appsRuntimeState.resetGenerationOf(appName), held) !== 0) {
          log.info(`folderGeneration - ${appName}: not taking it over, generation ${held.n} of ${held.by} leaves this node out and it has not reset since`);
          return null;
        }
        // A member holds the generation's data and shares it; this copy holds none.
        const answers = await Promise.all(held.members.filter((member) => !socketAddressesMatch(member, own)).map((member) => heldOn(member)));
        if (answers.some((answer) => compare(answer?.generation?.[appName] ?? null, held) === 0)) {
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
          previous: idOf(held), freed: freed.map(normalizeSocketAddress), sequences: {}, ...(decision ? { decision } : {}),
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
  const { previous, freed: left } = generation.opening;
  const locations = await registryManager.appLocation(appName).catch(() => null);
  if (!locations) return false;
  const holders = locations.map((location) => normalizeSocketAddress(location.ip))
    .filter((ip) => ip && !socketAddressesMatch(ip, own) && !left.some((peer) => socketAddressesMatch(ip, peer)));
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
      sequences: joined ? asked.answer.sequences : null,
      ahead: answered && !joined && compare(asked.answer?.generation ?? null, previous) > 0,
    };
  }));
  if (answers.some(({ ahead }) => ahead)) {
    log.warn(`folderGeneration - ${appName}: a holder holds a newer generation than the one this node opened generation ${generation.n} from; not starting`);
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
 * A node outside its own generation stops the g: components it runs and resets
 * its folders. The generation's writer - the primary, running or stopped by its
 * owner, whose folder sends - hands its generation to each holder it does not
 * admit that holds it or an older one, admits one that reset holding it, and
 * hands the list to every member that does not yet hold it.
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
    if (compare(await appsRuntimeState.resetGenerationOf(appName), generation) === 0) return;
    // The copy is thrown away only for one a member of the generation holds.
    const answers = await Promise.all(generation.members.map((member) => heldOn(member)));
    if (!answers.some((answer) => compare(answer?.generation?.[appName] ?? null, generation) === 0)) {
      log.info(`folderGeneration - ${appName}: no member of generation ${generation.n} answers holding it; this copy is kept for now`);
      return;
    }
    await resetFolders(appName, members);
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
    if (order === 0 && compare(answer.reset?.[appName] ?? null, generation) === 0) {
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
        log.info(`folderGeneration - ${appName}: ${holder} reset its folders holding generation ${generation.n}; admitted`);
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

function readPrevious(body) {
  const { previous } = body;
  if (previous === null || previous === undefined) return null;
  if (!Number.isInteger(previous.n) || typeof previous.by !== 'string') throw new Error('previous must be { n, by } or null');
  return { n: previous.n, by: normalizeSocketAddress(previous.by) ?? previous.by };
}

/**
 * Takes a generation another holder hands this node, when it is newer than the
 * one held or is the held one's list.
 * @param {object} app { appName, members }
 * @param {object} offered The generation.
 * @param {string} own This node's socket address.
 * @returns {Promise<object>} The answer.
 */
async function take(app, offered, own, { previous } = {}) {
  const { appName, members } = app;
  const held = await appsRuntimeState.generationOf(appName);
  const order = compare(offered, held);
  const named = admits(offered, own);
  if (order < 0) return { generation: idOf(held), joined: false, refused: 'older' };
  if (order > 0 && named) {
    // It joins only from the world the opener held: a holder on another generation,
    // or outside its own and not reset since, holds what that world must not take.
    if (compare(held, previous ?? null) !== 0) return { generation: idOf(held), joined: false, refused: 'another generation' };
    if (held && !admits(held, own) && compare(await appsRuntimeState.resetGenerationOf(appName), held) !== 0) {
      return { generation: idOf(held), joined: false, refused: 'not reset' };
    }
    if (await runsAny(members)) return { generation: idOf(held), joined: false, refused: 'running' };
  }
  if (order === 0 && named && !admits(held, own)
    && compare(await appsRuntimeState.resetGenerationOf(appName), offered) !== 0) {
    return { generation: idOf(held), joined: false, refused: 'not reset' };
  }
  if (order === 0 && !named && !admits(held, own)) return { generation: idOf(held), joined: false };

  await setMembers(appName, members, offered);
  await shareOnlyWith(members, offered.members);
  fluxEventBus.publish('generation:joined', { appName, generation: idOf(offered), member: named });
  if (named) {
    log.info(`folderGeneration - ${appName}: in generation ${offered.n} of ${offered.by}`);
    return { generation: idOf(offered), joined: true, sequences: await sequencesOf(members) };
  }
  log.warn(`folderGeneration - ${appName}: generation ${offered.n} of ${offered.by} does not admit this node; it shares with no holder until admitted`);
  return { generation: idOf(offered), joined: false };
}

/**
 * POST /apps/foldergeneration: another holder of the app hands this node a
 * generation of the app's folders - to join a take-over, to admit it, to give
 * it the list, or to tell it that it is outside. The answer is signed for the
 * asker's challenge.
 * @param {object} req
 * @param {object} res
 * @returns {Promise<object>}
 */
async function folderGeneration(req, res) {
  try {
    const body = serviceHelper.ensureObject(req?.body) || {};
    if (typeof body.folder !== 'string') throw new Error('folder is required');
    const offered = readGeneration(body);
    const app = appOfFolder(body.folder);
    if (!app) throw new Error(`no g: app here holds ${body.folder}`);
    const seal = peerIdentityService.answerSealer(peerIdentityService.AnswerPurpose.FOLDER_GENERATION, body, nodeCallerOf(req)?.collateral);
    // eslint-disable-next-line global-require
    const { getLocalSocketAddress } = require('../fluxNetworkHelper');
    const own = normalizeSocketAddress(await getLocalSocketAddress());
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.GENERATION_BEFORE_TAKE, app.appName);
    const answer = await locked(app.appName, () => take(app, offered, own, { previous: readPrevious(body) }));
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
