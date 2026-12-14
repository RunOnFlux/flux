/**
 * Swap for apps, from chunk files under /dat/app-swap holding exactly the swap
 * the installed components paid for: `config.fluxapps.defaultSwap` GB each, the
 * disk admission locks for it. The kernel shares every swap device with every
 * process: the pool adds capacity, it does not set devices aside.
 *
 * Arcane nodes only, with /dat on XFS, and never inside a container: swap
 * belongs to the kernel, and a node in a container shares its host's.
 *
 * Reconciled where the installed components change - an app's row inserted,
 * replaced by a composed update or deleted - when an operation's reservation ends,
 * which the need counts until then, at boot before any app starts, and after a chunk
 * is switched off while the pool is not yet exact.
 *
 * - Grow: one chunk of exactly the shortfall. With no swap area to spare, the
 *   smallest chunk is merged into one new chunk with the shortfall.
 * - Shrink: chunks that fit the surplus are given back, largest first. A
 *   remainder no chunk fits is given back by replacing the smallest chunk larger
 *   than it with one smaller by the remainder.
 * - A merge or replace switches its new chunk on before the chunk it replaces
 *   stops counting, so capacity never drops below what is paid. It holds the
 *   replaced chunk's disk twice until that is switched off, at most
 *   `lockedSystemResources.extrahdd`, and starts only while no chunk is being
 *   switched off and the pass gives nothing else back.
 *
 * A reconcile resolves once the pool covers the need; chunks it gives back are
 * switched off and deleted after that, one at a time. Until then admission
 * counts their disk (heldBeyondPaid).
 *
 * Best effort: a pool that cannot be reconciled is logged, and the apps' swap
 * comes from the host swapfile.
 */

const path = require('path');
const fs = require('fs').promises;
const config = require('config');
const log = require('../../lib/log');
const serviceHelper = require('../serviceHelper');
const resourceQueryService = require('../appQuery/resourceQueryService');
const admissionControl = require('../utils/admissionControl');
const fluxEventBus = require('../utils/fluxEventBus');

const POOL_DIR = '/dat/app-swap';
const GB = 1000 * 1000 * 1000;
const CHUNK_NAME = /^chunk-\d+\.swap$/;
// A chunk being made, renamed to its chunk name once it is a formatted swap file.
const PARTIAL_NAME = /^chunk-\d+\.swap\.part$/;

let supported = null;
let reconcileChain = Promise.resolve();
let shrinking = Promise.resolve();

// The pool as this process knows it, by chunk name: {name, fullPath, bytes, state}
// with state 'on', 'off' (on disk, not switched on) or 'leaving' (given back,
// switched off and deleted in the background). Rebuilt from disk by every reconcile.
const chunks = new Map();
// What the running reconcile is making, and the chunks it replaces.
let plan = null;

async function pathExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * @returns {Promise<boolean>} Whether this node keeps a swap pool. Answered
 *   once per process: none of what it reads changes while FluxOS runs.
 */
async function poolSupported() {
  if (supported !== null) return supported;

  if (!process.env.FLUXOS_PATH) {
    supported = false;
    return supported;
  }

  if (await pathExists('/.dockerenv') || await pathExists('/run/.containerenv')) {
    supported = false;
    return supported;
  }

  const res = await serviceHelper.runCommand('findmnt', {
    params: ['-n', '-o', 'FSTYPE', '--mountpoint', '/dat'],
    logError: false,
  });
  supported = !res.error && res.stdout.trim() === 'xfs';
  if (!supported) log.info('appSwapPool - /dat is not an XFS mount, no swap pool on this node');
  return supported;
}

async function rootCmd(cmd, params) {
  const res = await serviceHelper.runCommand(cmd, { runAsRoot: true, params, logError: false });
  if (res.error) throw new Error(`${cmd} ${params.join(' ')} failed: ${res.error.message || res.error}`);
  return res;
}

async function readPool() {
  try {
    return await fs.readdir(POOL_DIR);
  } catch (error) {
    // Only a missing directory is an empty pool: read as empty, an unreadable one
    // would be grown with names its active chunks already hold.
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

/**
 * Reconciles run one at a time, so a partial chunk found here was left by a
 * FluxOS that stopped while making it.
 */
async function removePartialChunks() {
  const partials = (await readPool()).filter((n) => PARTIAL_NAME.test(n));
  // eslint-disable-next-line no-restricted-syntax
  for (const name of partials) {
    // eslint-disable-next-line no-await-in-loop
    await rootCmd('rm', ['-f', path.join(POOL_DIR, name)]);
    log.info(`appSwapPool - removed ${name}, left part made`);
  }
}

async function listChunks() {
  const entries = await readPool();
  const found = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const name of entries.filter((n) => CHUNK_NAME.test(n))) {
    const fullPath = path.join(POOL_DIR, name);
    // eslint-disable-next-line no-await-in-loop
    const stat = await fs.stat(fullPath);
    found.push({ name, fullPath, bytes: stat.size });
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

async function activeSwapPaths() {
  const res = await serviceHelper.runCommand('swapon', {
    params: ['--show=NAME', '--noheadings'],
    logError: false,
  });
  if (res.error || !res.stdout) return new Set();
  return new Set(res.stdout.split('\n').map((s) => s.trim()).filter(Boolean));
}

function nextChunkName() {
  const indices = [...chunks.keys()].map((n) => Number.parseInt(n.slice('chunk-'.length), 10));
  const next = (indices.length ? Math.max(...indices) : -1) + 1;
  return `chunk-${String(next).padStart(4, '0')}.swap`;
}

/**
 * A chunk is made under a partial name and takes its chunk name only once it is
 * a formatted swap file, so a chunk that is listed is always a swap file.
 */
async function makeChunk(name, bytes) {
  const fullPath = path.join(POOL_DIR, name);
  const partialPath = `${fullPath}.part`;
  try {
    await rootCmd('fallocate', ['-l', String(bytes), partialPath]);
    await rootCmd('chmod', ['600', partialPath]);
    await rootCmd('mkswap', [partialPath]);
    await rootCmd('mv', ['-T', partialPath, fullPath]);
  } catch (error) {
    await serviceHelper.runCommand('rm', { runAsRoot: true, params: ['-f', partialPath], logError: false });
    throw error;
  }
  return { name, fullPath, bytes };
}

async function swapOn(fullPath) {
  const res = await serviceHelper.runCommand('swapon', { runAsRoot: true, params: [fullPath], logError: false });
  if (res.error) log.warn(`appSwapPool - could not swapon ${fullPath}: ${res.error.message || res.error}`);
  return !res.error;
}

/**
 * swapoff moves the chunk's pages into memory or other swap, and the kernel
 * refuses when there is no room for them. The chunk then stays.
 * @returns {Promise<boolean>} Whether the chunk was removed.
 */
async function removeChunk(chunk, active) {
  if (active.has(chunk.fullPath)) {
    const res = await serviceHelper.runCommand('swapoff', { runAsRoot: true, params: [chunk.fullPath], logError: false });
    if (res.error) {
      log.warn(`appSwapPool - swapoff deferred for ${chunk.fullPath}: ${res.error.message || res.error}`);
      return false;
    }
  }
  await rootCmd('rm', ['-f', chunk.fullPath]);
  return true;
}

/**
 * @returns {Promise<{needBytes: number, complete: boolean}>} The swap the
 *   installed components paid for. `complete` is false when an installed app
 *   could not be read, so the need may be larger than counted.
 */
async function computeNeed() {
  const response = await resourceQueryService.appsResources();
  if (response.status !== 'success') throw new Error('installed apps could not be counted');
  const { componentsLocked, unreadable } = response.data;
  return {
    needBytes: componentsLocked * config.fluxapps.defaultSwap * GB,
    complete: unreadable.length === 0,
  };
}

const sum = (list) => list.reduce((total, c) => total + c.bytes, 0);
const inState = (...states) => [...chunks.values()].filter((c) => states.includes(c.state));

/**
 * Disk the pool holds or is making that does not serve what is paid: chunks
 * given back and not yet deleted, the chunk a merge or replace makes beside the
 * one it replaces, a chunk the kernel would not switch on, and capacity beyond
 * what is paid. Admission locks it beside what is paid.
 * @param {number} paidBytes The swap the counted components paid for.
 * @returns {number} Bytes.
 */
function heldBeyondPaid(paidBytes) {
  const making = plan && !chunks.has(plan.name) ? plan.bytes : 0;
  const committed = sum([...chunks.values()]) + making;
  const replaced = plan ? plan.replaces.filter((c) => c.state === 'on') : [];
  const plannedCapacity = sum(inState('on')) + (plan ? plan.bytes : 0) - sum(replaced)
    - (plan && chunks.get(plan.name)?.state === 'on' ? plan.bytes : 0);
  return committed - plannedCapacity + Math.max(0, plannedCapacity - paidBytes);
}

/**
 * Switches each chunk off and deletes it, one after another. swapoff moves the
 * chunk's pages back, which takes about a minute per GiB in use, so no reconcile
 * waits for this. Each chunk deleted is followed by a reconcile, which makes a
 * merge or replace held back for it. A chunk the kernel will not switch off
 * counts again until the next reconcile: the kernel refuses when memory has no
 * room for its pages, which an immediate retry would not change.
 */
async function switchOff(given) {
  // eslint-disable-next-line no-restricted-syntax
  for (const chunk of given) {
    // eslint-disable-next-line no-await-in-loop
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.SWAP_POOL_BEFORE_SWAPOFF, chunk.name);
    let removed = false;
    try {
      // eslint-disable-next-line no-await-in-loop
      removed = await removeChunk(chunk, await activeSwapPaths());
    } catch (error) {
      log.error(`appSwapPool - ${chunk.name} was not removed: ${error.message}`);
    }
    if (removed) {
      chunks.delete(chunk.name);
      log.info(`appSwapPool - removed ${chunk.name} (${chunk.bytes} bytes)`);
    } else {
      chunks.set(chunk.name, { ...chunk, state: 'on' });
    }
    fluxEventBus.publish(removed ? 'appSwapPool:chunkRemoved' : 'appSwapPool:chunkKept', { name: chunk.name, bytes: chunk.bytes });
    // eslint-disable-next-line no-use-before-define
    if (removed) reconcile();
  }
}

function giveBack(given) {
  if (!given.length) return;
  given.forEach((c) => chunks.set(c.name, { ...c, state: 'leaving' }));
  shrinking = shrinking.then(() => switchOff(given)).catch((error) => {
    log.error(`appSwapPool - switch-off failed: ${error.message}`);
  });
}

/**
 * Makes one chunk of `bytes` and switches it on; only then are the chunks it
 * replaces given back.
 * @returns {Promise<object|null>} The chunk, or null when the kernel would not switch it on.
 */
async function addChunk(bytes, replaces) {
  plan = { name: nextChunkName(), bytes, replaces };
  try {
    const chunk = await makeChunk(plan.name, bytes);
    chunks.set(chunk.name, { ...chunk, state: 'off' });
    if (!(await swapOn(chunk.fullPath))) {
      await rootCmd('rm', ['-f', chunk.fullPath]);
      chunks.delete(chunk.name);
      return null;
    }
    chunks.set(chunk.name, { ...chunk, state: 'on' });
    fluxEventBus.publish('appSwapPool:chunkOn', { name: chunk.name, bytes: chunk.bytes });
    giveBack(replaces);
    return chunk;
  } finally {
    plan = null;
  }
}

/**
 * Largest first, every chunk that still fits the surplus.
 */
function fitting(candidates, surplus) {
  const given = [];
  let left = surplus;
  [...candidates].sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name)).forEach((c) => {
    if (c.bytes <= left) {
      given.push(c);
      left -= c.bytes;
    }
  });
  return { given, left };
}

/**
 * @returns {Promise<object|null>} What the pass did - the need and the capacity
 *   it left, in bytes, the chunks added and given back, and why it fell short of
 *   exact, if it did - or null on a node without a pool.
 */
async function doReconcile() {
  if (!(await poolSupported())) return null;

  await rootCmd('mkdir', ['-p', POOL_DIR]);
  await rootCmd('chmod', ['700', POOL_DIR]);
  await removePartialChunks();

  // Rebuilt from disk: a chunk given back keeps that state, any other chunk is
  // switched on. Kernel swap state does not survive a reboot, and switching the
  // chunks on needs no count of the installed apps.
  const onDisk = await listChunks();
  const active = await activeSwapPaths();
  const known = new Map(chunks);
  chunks.clear();
  // eslint-disable-next-line no-restricted-syntax
  for (const chunk of onDisk) {
    if (known.get(chunk.name)?.state === 'leaving') {
      chunks.set(chunk.name, { ...chunk, state: 'leaving' });
    } else {
      // eslint-disable-next-line no-await-in-loop
      const on = active.has(chunk.fullPath) || await swapOn(chunk.fullPath);
      chunks.set(chunk.name, { ...chunk, state: on ? 'on' : 'off' });
    }
  }

  const { needBytes, complete } = await computeNeed();
  const otherAreas = [...(await activeSwapPaths())].filter((p) => !p.startsWith(`${POOL_DIR}/`)).length;
  // The pool's swap areas; the last is kept for a merge or replace.
  const slots = config.fluxapps.swapPoolMaxAreas - otherAreas;
  const poolAreas = inState('on', 'leaving').length;
  const calm = inState('leaving').length === 0;
  const transientCap = config.lockedSystemResources.extrahdd * GB;
  const on = inState('on');
  const capacity = sum(on);
  const smallestFirst = [...on].sort((a, b) => a.bytes - b.bytes || a.name.localeCompare(b.name));
  const added = [];
  const given = [];
  let short = null;

  if (capacity < needBytes) {
    const shortfall = needBytes - capacity;
    const smallest = smallestFirst[0];
    let chunk = null;
    if (poolAreas + 1 <= slots - 1) {
      chunk = await addChunk(shortfall, []);
    } else if (calm && poolAreas + 1 <= slots && smallest && smallest.bytes <= transientCap) {
      chunk = await addChunk(smallest.bytes + shortfall, [smallest]);
      if (chunk) given.push(smallest.name);
    } else if (!calm) {
      short = 'a chunk is still being switched off';
    } else if (poolAreas + 1 > slots || !smallest) {
      short = 'no swap area to spare';
    } else {
      short = 'merging would hold more than the system reserve';
    }
    if (chunk) added.push(chunk.name);
    else if (!short) short = 'the kernel would not switch the new chunk on';
  } else if (capacity > needBytes && complete) {
    // A need that could not be fully counted may be larger than it looks, so the
    // pool is never shrunk on one.
    const { given: fit, left } = fitting(on, capacity - needBytes);
    giveBack(fit);
    given.push(...fit.map((c) => c.name));
    if (left > 0) {
      const larger = smallestFirst.find((c) => c.bytes > left && !fit.includes(c));
      if (fit.length || !calm) {
        short = 'the remainder is given back after the chunks being switched off';
      } else if (poolAreas + 1 > slots) {
        short = 'no swap area to spare';
      } else if (larger.bytes - left > transientCap) {
        short = 'replacing the chunk would hold more than the system reserve';
      } else {
        const chunk = await addChunk(larger.bytes - left, [larger]);
        if (chunk) {
          added.push(chunk.name);
          given.push(larger.name);
        } else {
          short = 'the kernel would not switch the new chunk on';
        }
      }
    }
  }

  const capacityBytes = sum(inState('on'));
  if (short) log.warn(`appSwapPool - ${capacityBytes} of ${needBytes} bytes of app swap: ${short}`);
  if (added.length || given.length) log.info(`appSwapPool - added [${added}], giving back [${given}]; ${capacityBytes} bytes for ${needBytes}`);
  const outcome = {
    needBytes, capacityBytes, complete, added, given, short,
  };
  fluxEventBus.publish('appSwapPool:covered', outcome);
  return outcome;
}

/**
 * Bring the pool to exactly what the installed components paid for. Calls run
 * one after another. Resolves once the pool covers the need, without waiting for
 * the chunks given back to be switched off. Never rejects.
 * @returns {Promise<void>}
 */
function reconcile() {
  const run = reconcileChain.then(doReconcile).catch((error) => {
    plan = null;
    log.error(`appSwapPool - reconcile failed: ${error.message}`);
  });
  reconcileChain = run;
  return run;
}

/**
 * @returns {Promise<void>} Settles once every chunk given back so far has been
 *   switched off and deleted, or kept.
 */
function whenShrunk() {
  return shrinking;
}

/**
 * Forget the cached answer of poolSupported, and the pool this process knows.
 */
function resetSupportCache() {
  supported = null;
  chunks.clear();
  plan = null;
}

admissionControl.onFreed(() => { reconcile(); });

module.exports = {
  POOL_DIR,
  GB,
  computeNeed,
  doReconcile,
  heldBeyondPaid,
  poolSupported,
  reconcile,
  resetSupportCache,
  whenShrunk,
};
