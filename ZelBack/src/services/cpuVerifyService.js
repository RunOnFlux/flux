/**
 * Whether this node's CPUs compute correctly, and what the node does when they do not.
 *
 * A CPU can return wrong results and report nothing. Apps on it corrupt their own
 * data or crash on every start, while every measure of the node's speed passes.
 * flux-cpuverifyd has each CPU compute known answers and says which returned a wrong
 * one; the ArcaneOS image carries it. A node without it is not checked, and nothing
 * else here applies to it.
 *
 * WHEN. As FluxOS starts, before boot starts any app, and then on a timer. It uses
 * every CPU while it runs, so never while an app container runs, and a container
 * start asked for meanwhile waits for it (containerStartGate).
 *
 * WHAT COUNTS. A wrong result is asked for again at once; wrong twice, the node's
 * CPU is bad. A check that could not run says nothing either way. passesToReturn
 * passes in a row end it, and a wrong result starts the count again. The verdict and
 * the count are stored: neither a FluxOS restart nor a reboot is evidence that the
 * CPU got better.
 *
 * A NODE WITH A BAD CPU starts no app and takes no new one, and gives up each app it
 * holds once another node has it (advancedWorkflows' give-up pass). Only once it holds
 * none does it go out of service, because a node out of service removes every app it
 * holds at once.
 */

const { execFile } = require('node:child_process');
const config = require('config');
const log = require('../lib/log');
const dbHelper = require('./dbHelper');
const dockerService = require('./dockerService');
const fluxNetworkHelper = require('./fluxNetworkHelper');
const messageHelper = require('./messageHelper');
const nodeDosState = require('./nodeDosState');
const containerStartGate = require('./utils/containerStartGate');
const fluxEventBus = require('./utils/fluxEventBus');
const operationRegistry = require('./utils/operationRegistry');

const {
  program: PROGRAM, seconds: SECONDS, killAfterMs: KILL_AFTER_MS, passesToReturn: PASSES_TO_RETURN,
  goodIntervalMs: GOOD_INTERVAL_MS, badIntervalMs: BAD_INTERVAL_MS, watchMs: WATCH_MS,
} = config.cpuVerify;

const startupCollection = config.database.local.collections.nodeStartupTracker;
const RECORD_KEY = 'cpuVerify';
const DOS_OWNER = nodeDosState.StickyDosOwner.CPU;
const PLACEMENT_OWNER = fluxNetworkHelper.PlacementHoldOwner.CPU;

const CpuState = Object.freeze({
  // No check has ended since FluxOS started.
  UNCHECKED: 'unchecked',
  PASSED: 'passed',
  FAILED: 'failed',
  // The program is there and the last check gave no answer.
  INCONCLUSIVE: 'inconclusive',
  // This node does not have the program.
  UNAVAILABLE: 'unavailable',
});

// { bad, passes, cpus, since, returnedAt }: whether the CPU is bad, the passes in a
// row counted towards its return, the CPUs that were wrong, when it was found bad and
// when it last came back.
const GOOD = Object.freeze({
  bad: false, passes: 0, cpus: [], since: null, returnedAt: null,
});
let record = { ...GOOD };
let recordStored = true;
let last = { state: CpuState.UNCHECKED, checkedAt: null, detail: null };

let deps = null;
let timer = null;
let stopped = true;
let firstCheck = Promise.resolve();

/**
 * @returns {boolean} Whether this node's CPU is bad.
 */
function isBad() {
  return record.bad;
}

function reason() {
  const which = record.cpus.length ? ` (CPU ${record.cpus.join(', ')})` : '';
  return `This machine's CPU returned wrong results when checked${which}; the hardware needs attention`;
}

async function loadRecord() {
  const database = dbHelper.databaseConnection().db(config.database.local.database);
  const stored = await dbHelper.findOneInDatabase(database, startupCollection, { _id: RECORD_KEY }, { projection: { _id: 0 } });
  return { ...GOOD, ...stored };
}

// Best effort, and tried again at the next check: the verdict stands in memory
// whether or not it could be stored.
async function storeRecord() {
  try {
    const database = dbHelper.databaseConnection().db(config.database.local.database);
    await dbHelper.updateOneInDatabase(database, startupCollection, { _id: RECORD_KEY }, { $set: { ...record } }, { upsert: true });
    recordStored = true;
  } catch (error) {
    recordStored = false;
    log.error(`cpuVerify - the verdict could not be stored, and is at the next check: ${error.message}`);
  }
}

async function change(next) {
  record = { ...record, ...next };
  await storeRecord();
}

/**
 * Runs the program once.
 * @returns {Promise<{state: string, cpus: number[], detail: string|null}>}
 */
function runProgram() {
  return new Promise((resolve) => {
    execFile(PROGRAM, ['--seconds', String(SECONDS), '--json'], { timeout: KILL_AFTER_MS, killSignal: 'SIGKILL' }, (error, stdout) => {
      if (error?.code === 'ENOENT') {
        resolve({ state: CpuState.UNAVAILABLE, cpus: [], detail: null });
        return;
      }
      let report = null;
      try {
        report = JSON.parse(stdout);
      } catch {
        // judged by its exit status alone
      }
      const cpus = (report?.cpus ?? []).filter((cpu) => cpu.wrong > 0).map((cpu) => cpu.cpu);
      if (!error) {
        resolve({ state: CpuState.PASSED, cpus: [], detail: null });
      } else if (error.code === 1) {
        resolve({ state: CpuState.FAILED, cpus, detail: `${report?.wrong ?? 'some'} of ${report?.rounds ?? 'its'} results were wrong` });
      } else {
        const ended = error.killed || error.signal ? `was ended by ${error.signal}` : `exited ${error.code}`;
        resolve({ state: CpuState.INCONCLUSIVE, cpus: [], detail: `the check ${ended}` });
      }
    });
  });
}

async function anAppRuns() {
  const containers = await dockerService.dockerListContainers(false);
  return containers.some(({ Names = [] }) => /^\/?(flux|zel)/.test(Names[0] ?? ''));
}

function holdStarts() {
  containerStartGate.refuse(record.bad ? reason() : null);
}

// Holds the node to the verdict.
async function apply() {
  holdStarts();
  if (!record.bad) {
    fluxNetworkHelper.clearPlacementHold(PLACEMENT_OWNER);
    nodeDosState.clearStickyDos(DOS_OWNER);
    return;
  }
  fluxNetworkHelper.setPlacementHold(PLACEMENT_OWNER, reason());
  // Out of service only when it holds no app and none is arriving: out of service
  // removes every app the node holds.
  if (nodeDosState.isStickyDosHeldBy(DOS_OWNER)) return;
  const installed = await deps.installedApps().catch(() => null);
  if (installed?.status === 'success' && !installed.data.length && !operationRegistry.listArriving().length) {
    nodeDosState.setStickyDos(DOS_OWNER, reason());
  }
}

/**
 * Takes one answer into the verdict.
 * @param {{state: string, cpus: number[], detail: string|null}} answer
 * @returns {Promise<boolean>} Whether it ended a bad verdict.
 */
async function judge({ state, cpus, detail }) {
  last = { state, checkedAt: Date.now(), detail };
  const wasBad = record.bad;
  if (state === CpuState.FAILED) {
    log.error(`cpuVerify - ${detail}${cpus.length ? `, on CPU ${cpus.join(', ')}` : ''}`);
    await change({
      bad: true, passes: 0, cpus, since: record.since ?? last.checkedAt, returnedAt: null,
    });
  } else if (state === CpuState.UNAVAILABLE) {
    // Nothing can ever end a verdict on a node that can no longer check.
    if (wasBad) await change({ ...GOOD });
  } else if (state === CpuState.PASSED && wasBad) {
    const passes = record.passes + 1;
    if (passes >= PASSES_TO_RETURN) await change({ ...GOOD, returnedAt: last.checkedAt });
    else await change({ passes });
    log.info(`cpuVerify - pass ${passes} of the ${PASSES_TO_RETURN} in a row that end the verdict`);
  } else if (state === CpuState.INCONCLUSIVE) {
    log.warn(`cpuVerify - ${detail}; it says nothing of the CPU`);
  }
  if (!recordStored) await storeRecord();
  return wasBad && !record.bad;
}

/**
 * Checks the CPUs, unless an app container runs or is being started. The verdict is
 * given inside the check, so a start that waited for it meets the verdict.
 * @returns {Promise<{state: string, returned: boolean}>}
 */
async function check() {
  const skipped = { state: 'skipped', returned: false };
  const checked = await containerStartGate.whileNoneStarts(async () => {
    if (await anAppRuns()) return skipped;
    let answer = await runProgram();
    if (answer.state === CpuState.FAILED) answer = await runProgram();
    const returned = await judge(answer);
    holdStarts();
    return { state: answer.state, returned };
  });
  return checked ?? skipped;
}

/**
 * One check, and what follows from it.
 * @returns {Promise<void>}
 */
async function pass() {
  const { state, returned } = await check().catch((error) => {
    log.error(`cpuVerify - not checked: ${error.message}`);
    return { state: 'skipped', returned: false };
  });
  await apply();
  fluxEventBus.publish('cpuVerify:checked', {
    state, bad: record.bad, passes: record.passes, cpus: record.cpus,
  });
  // The starts refused meanwhile are asked for again.
  if (returned) await deps.startApps();
}

function nextDelayMs() {
  const watched = record.returnedAt !== null && Date.now() - record.returnedAt < WATCH_MS;
  return record.bad || watched ? BAD_INTERVAL_MS : GOOD_INTERVAL_MS;
}

async function tick() {
  try {
    await pass();
  } catch (error) {
    log.error(`cpuVerify - ${error.message}`);
  }
  if (!stopped) timer = setTimeout(tick, nextDelayMs());
}

/**
 * Restores the stored verdict and starts the first check. Once docker and the
 * database answer.
 * @param {object} dependencies
 * @param {function(): Promise<object>} dependencies.installedApps The apps installed here.
 * @param {function(): Promise<void>} dependencies.startApps Has every installed app
 *   started that should run.
 */
function start(dependencies) {
  if (!stopped) return;
  stopped = false;
  deps = dependencies;
  firstCheck = (async () => {
    try {
      record = await loadRecord();
    } catch (error) {
      log.error(`cpuVerify - the stored verdict could not be read: ${error.message}`);
    }
    holdStarts();
    await tick();
  })();
}

/**
 * Boot waits for this before it decides which apps start.
 * @returns {Promise<void>} Resolves once the first check has ended, however it ended.
 */
function whenFirstChecked() {
  return firstCheck;
}

function stop() {
  stopped = true;
  clearTimeout(timer);
  timer = null;
}

/**
 * @returns {{state: string, bad: boolean, cpus: number[]}} What /flux/info carries.
 */
function getSummary() {
  return { state: last.state, bad: record.bad, cpus: record.cpus };
}

/**
 * GET /flux/cpu - the last check of this node's CPUs and the verdict that stands.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object}
 */
function cpuAPI(req, res) {
  const iso = (ms) => (ms === null ? null : new Date(ms).toISOString());
  return res.json(messageHelper.createDataMessage({
    ...getSummary(),
    checkedAt: iso(last.checkedAt),
    detail: last.detail,
    badSince: iso(record.since),
    passes: record.passes,
    passesToReturn: PASSES_TO_RETURN,
  }));
}

fluxEventBus.snapshot('cpuVerify', () => ({ last, record }));

module.exports = {
  CpuState,
  cpuAPI,
  getSummary,
  isBad,
  start,
  stop,
  whenFirstChecked,
};
