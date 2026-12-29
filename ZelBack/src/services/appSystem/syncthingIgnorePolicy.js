const log = require('../../lib/log');
const syncthingService = require('../syncthingService');
const { syncthingIgnoreLines, isSyncedRootName } = require('./volumeReservedNames');
const volumeTopLevel = require('./volumeTopLevel');
const { appsFolder } = require('../utils/appConstants');

// The ignore lines syncthing is known to hold, by folder id. The files held back are not among
// them: they are the app's, and are counted on disk as any other.
const held = new Map();

// The files of a folder a revert is to leave alone, by folder id, as ignore lines. In memory: a
// FluxOS start forgets them, and the next converge takes their lines off.
const heldBack = new Map();

// Told a folder's id each time what it replicates has changed: its lines are others,
// or syncthing no longer has it. serviceManager wires it to the reconciler, which
// this module cannot require.
let onReplicationChanged = null;
function setOnReplicationChanged(callback) {
  onReplicationChanged = callback;
}

const linesOf = (read) => (Array.isArray(read.data?.ignore) ? read.data.ignore : []);

/** The lines read of a folder, without those that hold files back. */
const policyLinesOf = (folderId, read) => linesOf(read).filter((line) => !heldBack.get(folderId)?.includes(line));

/** Whether two ignore sets are the same policy. Order is part of it: syncthing takes the
 * FIRST pattern that matches, so the same lines in another order are not the same rule. */
const sameLines = (left, right) => left.length === right.length
  && left.every((line, index) => line === right[index]);


/**
 * One file of a folder as an ignore line that covers it. Syncthing reads a line as a pattern and
 * trims it, so what a pattern gives a meaning is escaped, and what a line cannot carry stands as
 * `?`, any one character.
 * @param {string} name The file's path in the folder, as syncthing names it.
 * @returns {string}
 */
function lineFor(name) {
  return `/${name}`
    .replace(/[\\*?[\]{}]/g, '\\$&')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F]|\s$/g, '?');
}

/**
 * Ensure a folder's syncthing ignores carry every FluxOS policy line.
 *
 * .stignore is syncthing's own control file - it writes it atomically, runs as
 * root so it lands on any legacy root-owned file, and never replicates it or
 * its temp. So FluxOS sets the patterns through syncthing's API rather than
 * writing the file: there is no temp, no ownership dance, and nothing on the
 * volume to orphan on a powercut. Volume creation still seeds the file directly
 * for a brand-new folder syncthing does not yet know; this converges every
 * EXISTING folder whose ignores predate a policy line.
 *
 * THE SPEC IS THE WHOLE FILE. What may leave this node is decided by the
 * specification and by nothing found on the volume, so the ignores are set to the
 * derived lines exactly rather than merged into whatever is already there.
 *
 * Every node must compute the same set from the same spec, and a file on one
 * node's disk is not an input the others have - merged in, the answer depends on
 * which node is asked. syncthing also takes the FIRST pattern that matches, so a
 * line ahead of a derived one answers in its place; the derived set leads because
 * it is the whole list, not because it was sorted there.
 *
 * It also makes the set exact in the other direction. A spec that drops an ml:
 * mount has its exclusion removed with it, because the desired set is derived
 * afresh every pass and never accumulates - where a merge could not tell a line
 * it wrote last week from anything else in the file, and had to leave a directory
 * unreplicated that the spec now asks to replicate.
 *
 * The current set is read only to decide whether a write is needed: nothing is
 * posted when the folder already reads that way, so a converged folder is neither
 * rewritten nor rescanned, which is what makes this safe on every monitor pass.
 *
 * That rests on a line coming back as it was sent. Syncthing trims each line as it
 * reads the file and reports it, and does nothing else to it - the dedup, the
 * comment skipping, the escape handling and the unicode normalisation all build
 * the PATTERNS and never touch what is reported. Every line derived here is
 * therefore returned verbatim: the policy lines carry no whitespace, and a name
 * that would is refused where the specification is read (isLiteralIgnoreName). A
 * line that stopped round-tripping would show as this folder being set on every
 * pass, in the log below.
 *
 * Every syncthing call returns its outcome in-band and never throws, so status is
 * checked rather than caught.
 *
 * Call only for a folder syncthing already knows (the caller checks); on an
 * unknown folder the API would answer with an error and nothing would converge.
 *
 * WHAT AN UPGRADED VOLUME IS EXPOSED TO BEFORE THE FIRST PASS, AND WHY IT IS ONE PASS
 * RATHER THAN ONE INTERVAL. A volume built by an earlier release carries that release's
 * lines, so a name this one adds is unignored until the converge below runs - and the
 * file API, which is what can put something under such a name, opens on
 * bootContainerStateSettled. So does the monitor that calls this: serviceManager starts
 * them from the same gate. The exposure is therefore however long the first pass takes
 * to reach this folder, not the interval between passes, and it does not recur.
 *
 * @param {string} folderId - the syncthing folder id (the app identifier)
 * @param {string[]} unsyncedSubdirs - volume-root names the component declared with ml:
 * @param {string[]|null} [replicated] - the volume-root names that replicate (fileMounts.replicatedTopNames)
 * @returns {Promise<string[]|null>} the lines syncthing holds for the folder, or null
 *   when it could not be asked or did not take them
 */
async function ensureStignoreCovers(folderId, unsyncedSubdirs = [], replicated = null) {
  const read = await syncthingService.getFolderIgnores(folderId);
  if (read.status === 'success') held.set(folderId, policyLinesOf(folderId, read));
  if (read.status !== 'success') {
    log.error(`ensureStignoreCovers - could not read ignores for ${folderId}: ${read.data?.message ?? 'unknown error'}`);
    return null;
  }
  const desired = syncthingIgnoreLines(unsyncedSubdirs, replicated);
  const back = heldBack.get(folderId) ?? [];
  const current = linesOf(read);
  if (sameLines([...back, ...desired], current)) {
    held.set(folderId, desired);
    return desired;
  }

  // syncthing replaces the file, an entry of the volume's top folder
  const written = await volumeTopLevel.withTopLevelOpen(`${appsFolder}${folderId}`, () => syncthingService.setFolderIgnores(folderId, [...back, ...desired]));
  if (written.status !== 'success') {
    log.error(`ensureStignoreCovers - could not set ignores for ${folderId}: ${written.data?.message ?? 'unknown error'}`);
    return null;
  }
  held.set(folderId, desired);
  log.info(`ensureStignoreCovers - ${folderId} ignores set to ${desired.join(', ')}`);
  onReplicationChanged?.(folderId);
  return desired;
}

/**
 * Sets the files held back in a folder, ahead of every line of the policy.
 * @param {string} folderId
 * @param {string[]} back Their ignore lines.
 * @returns {Promise<boolean>} Whether syncthing holds the lines.
 */
async function setHeldBack(folderId, back) {
  const read = await syncthingService.getFolderIgnores(folderId);
  if (read.status !== 'success') return false;
  const policy = policyLinesOf(folderId, read);
  if (back.length) heldBack.set(folderId, back);
  else heldBack.delete(folderId);
  const written = await volumeTopLevel.withTopLevelOpen(`${appsFolder}${folderId}`, () => syncthingService.setFolderIgnores(folderId, [...back, ...policy]));
  if (written.status === 'success') return true;
  log.error(`setHeldBack - could not set ignores for ${folderId}: ${written.data?.message ?? 'unknown error'}`);
  return false;
}

/**
 * Has syncthing ignore files of a folder, beside those it already holds back, so that a revert
 * leaves them as they are. Each later converge keeps them so. A revert is safe only once a scan has
 * finished since: until then syncthing may still count them.
 * @param {string} folderId
 * @param {string[]} names The files' paths in the folder, as syncthing names them.
 * @returns {Promise<boolean>} Whether syncthing holds the lines.
 */
function holdBack(folderId, names) {
  return setHeldBack(folderId, [...new Set([...(heldBack.get(folderId) ?? []), ...names.map(lineFor)])]);
}

/**
 * Has syncthing count every file held back in a folder again, once it has scanned it.
 * @param {string} folderId
 * @returns {Promise<boolean>} Whether syncthing holds the policy's lines alone.
 */
function letBack(folderId) {
  return setHeldBack(folderId, []);
}

/**
 * @param {string} folderId
 * @returns {boolean} Whether files of the folder are held back.
 */
function holdsBack(folderId) {
  return heldBack.has(folderId);
}

/**
 * The ignore lines syncthing holds for a folder: the lines its index of the folder
 * is built under, so what is counted on disk against that index is counted under
 * the same lines. Answered from what syncthing last said or took, and asked of
 * syncthing the first time.
 * @param {string} folderId
 * @returns {Promise<string[]|null>} Null while syncthing has not answered for the folder.
 */
async function heldLines(folderId) {
  if (held.has(folderId)) return held.get(folderId);
  const read = await syncthingService.getFolderIgnores(folderId);
  if (read.status !== 'success') return null;
  held.set(folderId, policyLinesOf(folderId, read));
  return held.get(folderId);
}

/**
 * Which names at the top of a volume syncthing replicates now, by what it has
 * configured and not by what a specification asks for: an update changes the
 * specification at once, and syncthing's folder after it. A name that replicates is
 * deleted on every other holder when it leaves the top of the volume here.
 * @param {string} folderId The volume's folder, had it one.
 * @returns {Promise<(function(string): boolean)|null>} Tells of one name. Null while
 *   syncthing does not say: one that is down can come back and send what it finds gone.
 */
async function replicatedNames(folderId) {
  const folders = await syncthingService.getConfigFolders().catch(() => null);
  if (!Array.isArray(folders)) return null;
  if (!folders.some((folder) => folder.id === folderId)) return () => false;
  const lines = await heldLines(folderId);
  return lines && ((name) => isSyncedRootName(name, lines));
}

/**
 * Drops what is known of a folder's lines: the folder is no longer syncthing's.
 * @param {string} folderId
 */
function forgetLines(folderId) {
  held.delete(folderId);
  heldBack.delete(folderId);
  onReplicationChanged?.(folderId);
}

module.exports = {
  ensureStignoreCovers,
  holdBack,
  letBack,
  holdsBack,
  heldLines,
  replicatedNames,
  forgetLines,
  setOnReplicationChanged,
};
