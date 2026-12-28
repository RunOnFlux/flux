// The volumes an update shrinks, copied into smaller ones while the app runs, so the switch only
// has a short last pass and a swap to do.
//
// An update that shrinks a component's volume asks here while it prepares. A volume whose data
// fits the new size, on a disk with room for the data a second time, is copied: one pass after
// another while the app runs, until a pass is short enough to fit the switch's slot. The switch
// then makes a last pass with nothing writing and puts the copy in the volume's place. A volume
// whose copy has no room, or whose passes stop getting shorter while still too long, is shrunk in
// place instead, by a switch that waits for another holder to be on the new version
// (updateRollout). So is one on a node that cannot get the image the copy is made with. One whose
// data does not fit the new size keeps its size, and the size stays owed.
//
// A copy that is ready is passed again at each block, so its last pass stays short however long
// the switch waits. Nothing copies while an operation holds the app: the switch makes its own
// last pass, after any pass already running has ended. What is held here is in memory: after a restart the update prepares again
// and the copy is made anew, its leftovers removed first.
const log = require('../../lib/log');
const fluxEventBus = require('../utils/fluxEventBus');
const globalState = require('../utils/globalState');
const volumeService = require('../utils/volumeService');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const volumeExecutor = require('../appSystem/volumeExecutor');
const { appsFolder } = require('../utils/appConstants');

// rsync: success, and files that vanished from the source while it ran (the app deleted them).
const PASS_OK = new Set([0, 24]);

// appId -> { id, appName, hash, hdd, image, sourceUuid, copy, state, lastMs, lastStart, previousStart,
//   passing }
// state: 'copying' | 'ready' | 'inPlace' | 'cannot'. A job replaced or dropped under its appId is
// over: whatever it still has running sees another id, or none, and stops.
const jobs = new Map();
let nextId = 1;

const isCurrent = (appId, job) => jobs.get(appId)?.id === job.id;

let budgetMs = () => 0;
let onSettled = () => {};

/**
 * How long a last pass may take, and who is told when a copy becomes ready or has to give way to
 * a shrink in place. Set once at start.
 * @param {{lastPassBudgetMs: function(): number, settled: function(string): void}} hooks
 */
function configure({ lastPassBudgetMs, settled }) {
  budgetMs = lastPassBudgetMs;
  onSettled = settled;
}

function publish(appId, job, extra = {}) {
  fluxEventBus.publish('volume:shrinkCopy', {
    appId, name: job.appName, hash: job.hash, hdd: job.hdd, state: job.state, lastMs: job.lastMs, ...extra,
  });
}

/**
 * Whether the volume a job copies from is still the one it started from, on an app still here.
 * @param {string} appId
 * @param {object} job
 * @returns {Promise<boolean>}
 */
async function sourceUnchanged(appId, job) {
  if (!isCurrent(appId, job) || globalState.departingApps.has(job.appName)) return false;
  const recorded = await appsRuntimeState.getVolumeImage(appId).catch(() => null);
  return Boolean(recorded) && recorded.path === job.image && recorded.fsUuid === job.sourceUuid;
}

async function drop(appId, job, state, reason) {
  jobs.set(appId, { ...job, state, copy: null });
  await volumeService.removeShrinkCopy(appId).catch((error) => {
    log.error(`shrinkCopies - what the copy of ${appId} left could not be removed: ${error.message}`);
  });
  log.warn(`shrinkCopies - ${appId} is not shrunk by a copy: ${reason}`);
  publish(appId, jobs.get(appId), { reason });
}

/**
 * One pass from the volume into its copy, while the app runs. Settles the job when the pass is
 * short enough, or when passes stop getting shorter while still too long.
 * @param {string} appId
 * @returns {Promise<void>}
 */
async function pass(appId) {
  const job = jobs.get(appId);
  if (!job || job.passing || !job.copy || (job.state !== 'copying' && job.state !== 'ready')) return;
  // While an operation holds the app (its update's switch among them) nothing copies: the switch
  // makes the last pass itself. Passes go on at the next block once it is released.
  if (globalState.heldApps.includes(job.appName)) return;
  let finished;
  const inFlight = new Promise((resolve) => { finished = resolve; });
  jobs.set(appId, { ...job, passing: true, inFlight });
  try {
    // eslint-disable-next-line no-use-before-define
    await passOnce(appId, job);
  } finally {
    finished();
  }
}

async function passOnce(appId, job) {
  const start = Date.now();
  let result;
  try {
    if (!await sourceUnchanged(appId, job)) {
      if (isCurrent(appId, job)) await cancel(appId); // eslint-disable-line no-use-before-define
      return;
    }
    result = await volumeExecutor.copyVolume(appId, `${appsFolder}${appId}`, job.copy.mountPoint, {
      isCanceled: () => !isCurrent(appId, job) || globalState.departingApps.has(job.appName),
    });
  } catch (error) {
    result = { exitCode: -1, output: error.message };
  }
  if (!isCurrent(appId, job)) return;
  const current = jobs.get(appId);
  const lastMs = Date.now() - start;
  if (!PASS_OK.has(result.exitCode)) {
    await drop(appId, { ...current, passing: false, inFlight: null }, 'inPlace', `a copy pass failed (exit ${result.exitCode}): ${result.output.slice(-300)}`);
    onSettled(job.appName);
    return;
  }
  const next = {
    ...current, passing: false, inFlight: null, lastMs, previousStart: current.lastStart, lastStart: start,
  };
  if (current.state === 'copying') {
    if (lastMs <= budgetMs()) {
      next.state = 'ready';
    } else if (current.lastMs !== null && lastMs >= current.lastMs) {
      jobs.set(appId, next);
      await drop(appId, next, 'inPlace', `a pass took ${lastMs} ms, no shorter than the one before, and the last pass has ${budgetMs()} ms`);
      onSettled(job.appName);
      return;
    }
  }
  jobs.set(appId, next);
  publish(appId, next);
  if (next.state === 'ready' && current.state === 'copying') onSettled(job.appName);
  // Copying runs pass after pass until ready; a ready copy is passed again at each block.
  if (next.state === 'copying') setImmediate(() => pass(appId).catch((error) => log.error(`shrinkCopies - ${appId}: ${error.message}`)));
}

async function start(appId, job) {
  try {
    // The copy is made in a container of the file operation image. The app runs while a node that
    // does not hold it yet fetches it, and is down for all of a shrink in place, so the fetch is
    // waited for however long it takes, and before the copy takes any disk.
    const fetched = await volumeExecutor.fetchImage();
    if (!isCurrent(appId, job)) return;
    if (!fetched) {
      await drop(appId, jobs.get(appId), 'inPlace', 'the file operation image could not be fetched from a peer or the registry');
      onSettled(job.appName);
      return;
    }
    const copy = await volumeService.makeShrinkCopy(appId, job.image, job.hdd);
    if (!isCurrent(appId, job)) {
      await volumeService.removeShrinkCopy(appId).catch(() => {});
      return;
    }
    jobs.set(appId, { ...jobs.get(appId), copy });
    await pass(appId);
  } catch (error) {
    if (isCurrent(appId, job)) {
      await drop(appId, jobs.get(appId), 'inPlace', error.message);
      onSettled(job.appName);
    }
  }
}

/**
 * Stops a job and removes what its copy left.
 * @param {string} appId
 * @returns {Promise<void>}
 */
async function cancel(appId) {
  if (!jobs.has(appId)) return;
  jobs.delete(appId);
  await volumeService.removeShrinkCopy(appId).catch((error) => {
    log.error(`shrinkCopies - what the copy of ${appId} left could not be removed: ${error.message}`);
  });
}

/**
 * What an update preparing a shrink of each of these volumes can do now: starts a copy where one
 * can be made, and drops a job that was for another update or size.
 * @param {string} appName
 * @param {string} hash the update's
 * @param {Array<{appId: string, hdd: number}>} shrinks
 * @returns {Promise<'copying'|'ready'|'inPlace'>} 'copying' while any copy is not yet ready;
 *   'inPlace' when one has to be shrunk in place; 'ready' when every one is ready to swap or
 *   keeps its size.
 */
async function prepare(appName, hash, shrinks) {
  const states = [];
  for (const { appId, hdd } of shrinks) {
    let job = jobs.get(appId);
    if (job && (job.hash !== hash || job.hdd !== hdd)) {
      // eslint-disable-next-line no-await-in-loop
      await cancel(appId);
      job = null;
    }
    if (!job) {
      // eslint-disable-next-line no-await-in-loop
      const plan = await volumeService.shrinkPlan(appId, hdd);
      // eslint-disable-next-line no-await-in-loop
      const recorded = plan.image ? await appsRuntimeState.getVolumeImage(appId).catch(() => null) : null;
      job = {
        id: nextId,
        appName,
        hash,
        hdd,
        image: plan.image,
        sourceUuid: recorded?.fsUuid ?? null,
        copy: null,
        state: 'copying',
        lastMs: null,
        lastStart: null,
        previousStart: null,
        passing: false,
      };
      nextId += 1;
      if (!plan.fits) job.state = 'cannot';
      else if (!plan.room || !job.sourceUuid) job.state = 'inPlace';
      jobs.set(appId, job);
      if (job.state === 'copying') {
        start(appId, job).catch((error) => log.error(`shrinkCopies - ${appId}: ${error.message}`));
      } else {
        log.warn(`shrinkCopies - ${appId} is not shrunk by a copy: ${plan.refusal ?? 'its image has no recorded filesystem UUID'}`);
        publish(appId, job, { reason: plan.refusal });
      }
    }
    states.push(job.state);
  }
  if (states.includes('copying')) return 'copying';
  if (states.includes('inPlace')) return 'inPlace';
  return 'ready';
}

/**
 * How a volume an update shrinks is to be shrunk at its switch.
 * @param {string} appId
 * @returns {'copy'|'inPlace'|'keep'} keep: its size stays owed
 */
function methodFor(appId) {
  const state = jobs.get(appId)?.state;
  if (state === 'ready') return 'copy';
  if (state === 'inPlace') return 'inPlace';
  return 'keep';
}

/**
 * At the switch, with every container that mounts the volume down and its folder paused: a last
 * pass, comparing the contents of everything changed since the pass before last began, and the
 * copy put in the volume's place. Answers whether the volume is now the copy; otherwise it is as
 * it was, mounted, and its size stays owed.
 * @param {string} appId
 * @returns {Promise<boolean>}
 */
async function swap(appId) {
  // A pass already running when the switch took the app ends before the last pass begins.
  await jobs.get(appId)?.inFlight;
  const job = jobs.get(appId);
  if (!job || job.state !== 'ready' || !job.copy) return false;
  jobs.set(appId, { ...job, passing: true });
  try {
    if (!await sourceUnchanged(appId, job)) throw new Error('its volume is no longer the one it was copied from');
    const checkSince = job.previousStart ?? job.lastStart;
    const result = await volumeExecutor.copyVolume(appId, `${appsFolder}${appId}`, job.copy.mountPoint, { checkSince });
    if (result.exitCode !== 0) throw new Error(`the last pass failed (exit ${result.exitCode}): ${result.output.slice(-300)}`);
    await volumeService.swapInShrinkCopy(appId, job.image, job.copy);
    jobs.delete(appId);
    log.info(`shrinkCopies - ${appId} shrunk to ${job.hdd} GB by its copy`);
    fluxEventBus.publish('volume:resized', { identifier: appId, hdd: job.hdd, method: 'copy' });
    return true;
  } catch (error) {
    log.error(`shrinkCopies - ${appId} keeps its size: ${error.message}`);
    jobs.delete(appId);
    await volumeService.removeShrinkCopy(appId).catch(() => {});
    fluxEventBus.publish('volume:resizeFailed', { identifier: appId, hdd: job.hdd, reason: error.message, method: 'copy' });
    return false;
  }
}

/**
 * A block processed at the tip: a ready copy is passed again, so its last pass stays short, and a
 * copy whose passes stopped while its app was held goes on.
 * @returns {void}
 */
function onBlock() {
  for (const [appId, job] of jobs) {
    if ((job.state === 'ready' || job.state === 'copying') && !job.passing) pass(appId).catch((error) => log.error(`shrinkCopies - ${appId}: ${error.message}`));
  }
}

/**
 * Whether a copy job holds the app's volume copy, so recovery leaves it alone.
 * @param {string} appId
 * @returns {boolean}
 */
function isCopying(appId) {
  return Boolean(jobs.get(appId)?.copy);
}

module.exports = {
  configure,
  prepare,
  methodFor,
  swap,
  cancel,
  onBlock,
  isCopying,
  clearForTests: () => jobs.clear(),
  jobOf: (appId) => jobs.get(appId) ?? null,
};
