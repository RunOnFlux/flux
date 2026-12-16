const crypto = require('node:crypto');
const config = require('config');
const log = require('../../lib/log');
const { APP_INSTRUCTION_LINE, parseLine } = require('@runonflux/flux-spec');
const appController = require('../appManagement/appController');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const appPlacements = require('../appManagement/appPlacements');
const advancedWorkflows = require('../appLifecycle/advancedWorkflows');
const appUninstaller = require('../appLifecycle/appUninstaller');
const { RemovalOutcome } = require('../utils/removalOutcome');
const { OperationRefusedError } = require('../utils/operationRegistry');
const appQueryService = require('../appQuery/appQueryService');
const registryManager = require('../appDatabase/registryManager');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const { normalizeSocketAddress } = require('../utils/socketAddressUtils');
const globalState = require('../utils/globalState');
const fluxEventBus = require('../utils/fluxEventBus');
const appInstructionStore = require('./appInstructionStore');
const appliedInstructions = require('./appliedInstructions');
const appInstructions = require('./appInstructions');
const appTurns = require('../appNeighbours/appTurns');

/**
 * Carries out on this node the app instructions it holds (appInstructionStore):
 * each component follows the newest of the whole app's and its own run state, a
 * restart counting as running at its date, unless a change made on this node is
 * newer; and each one-off is carried out once. A one-off dated no later than this
 * node took the app (appPlacements) is already done: the copy here did not exist
 * when it was given. What the node carries out it records (appliedInstructions).
 */

/**
 * A held instruction's change and date.
 * @param {{date: number, line: string}} entry
 * @param {string} kind - appInstructionStore.KINDS
 * @param {string|null} component - null for the whole app
 * @returns {{kind: string, component: string|null, change: string, force: boolean, date: number}}
 */
function instructionOf(entry, kind, component) {
  const { fields } = parseLine(entry.line, APP_INSTRUCTION_LINE);
  return {
    kind, component, change: fields.change, force: fields.force === true, date: entry.date,
  };
}

/**
 * The run state a component is instructed to: the newest of the whole app's and
 * its own run state and restart, a restart counting as running.
 * @param {object} record - the app's instruction record
 * @param {string|null} component - the component's name; null for an app of one
 * @returns {object|null} instructionOf's answer; null when nothing sets it
 */
function instructedRunState(record, component) {
  const parts = [[null, record.app], ...(component === null ? [] : [[component, record.components?.[component]]])];
  const candidates = parts.flatMap(([name, part]) => ['runState', 'restart']
    .filter((kind) => part?.[kind])
    .map((kind) => instructionOf(part[kind], kind, name)));
  return candidates.reduce((newest, each) => (!newest || each.date > newest.date ? each : newest), null);
}

/**
 * The component a runtime identifier names: `<component>_<app>`, or null for an
 * app of one component, whose identifier is the app's name.
 * @param {string} id
 * @returns {string|null}
 */
function componentOf(id) {
  return id.includes('_') ? id.slice(0, id.indexOf('_')) : null;
}

/**
 * Bring this node's copy of an app to its run state instructions.
 *
 * A component follows its instructed run state when that is newer than the last
 * change to its stop lock; a change made on this node later, and a legacy lock that
 * records no time, are older than any instruction. The change is made as an owner's
 * is (appController.setAppOperatorStopped), dated with the instruction.
 * @param {string} name - the app, in any case
 * @returns {Promise<{applied: number}>} how many components changed
 * @throws OperationRefusedError while another operation holds the app
 */
async function applyRunState(name) {
  const app = await appInstructions.registeredApp(name);
  if (!app) return { applied: 0 };
  const record = await appInstructionStore.instructionRecord(app.name);
  if (!record || record.registration !== app.registration) return { applied: 0 };
  let ids;
  try {
    ({ ids } = await appController.operatorTargetIds(app.name));
  } catch (error) {
    log.info(`instructionApplier - ${app.name}: ${error.message}`);
    return { applied: 0 };
  }
  let applied = 0;
  // eslint-disable-next-line no-restricted-syntax
  for (const id of ids) {
    const instructed = instructedRunState(record, componentOf(id));
    if (!instructed) continue;
    // eslint-disable-next-line no-await-in-loop
    const changedAt = (await appsRuntimeState.getState(id))?.operatorChangedAt ?? -Infinity;
    if (instructed.date <= changedAt) continue;
    const stopped = instructed.change === 'stopped';
    // eslint-disable-next-line no-await-in-loop
    await appController.setAppOperatorStopped(id, stopped, {
      at: instructed.date, force: instructed.force, alsoRestart: instructed.kind === 'restart',
    });
    // eslint-disable-next-line no-await-in-loop
    await appliedInstructions.markApplied(app.name, app.registration, instructed.component, instructed.kind, instructed.date);
    fluxEventBus.publish('apps:instructionApplied', {
      app: app.name, identifier: id, kind: instructed.kind, change: instructed.change, date: instructed.date, done: 'carried out',
    });
    applied += 1;
  }
  return { applied };
}

// The waits for a turn already published, so each is published once.
const waitingSaid = new Set();

// When to look again at a one-off another operation refused or that failed, and at
// one waiting for its turn, whose turn also comes when the node before reports.
const REFUSED_RETRY_MS = 30 * 1000;
const TURN_RECHECK_MS = 15 * 1000;

/**
 * Restart what runs of the app, or of one of its components, leaving what its
 * owner stopped stopped.
 * @param {{name: string}} app
 * @param {string|null} component
 * @returns {Promise<void>}
 */
async function bounce(app, component) {
  await appController.restartUnlessStopped(component === null ? app.name : `${component}_${app.name}`);
}

/**
 * Redeploy or reinstall the app, or one of its components, on this node.
 * @param {boolean} hard - reinstall: remove with its data and install again
 * @returns {function({name: string}, string|null): Promise<boolean>} false when another
 *   operation refused it
 */
function redeploy(hard) {
  return async (app, component) => {
    if (component !== null) {
      return hard
        ? advancedWorkflows.hardRedeployComponent(app.name, component, null)
        : advancedWorkflows.softRedeployComponent(app.name, component, null);
    }
    return hard ? advancedWorkflows.hardRedeploy(app.name, null) : advancedWorkflows.softRedeploy(app.name, null);
  };
}

/**
 * Remove the app from this node and tell the network, for the network to place it
 * again wherever it places it. A removal another operation holds back runs once the
 * app is free.
 * @param {{name: string}} app
 * @returns {Promise<boolean>} false when the removal failed part way
 */
async function remove(app) {
  return await appUninstaller.removeHere(app.name) !== RemovalOutcome.FAILED;
}

// How each one-off is carried out, and whether the nodes holding the app take turns
// at it. A restart's run state is applyRunState's; what is left of it here is the
// bounce of what still runs.
const ONE_OFFS = Object.freeze({
  restart: { carryOut: bounce, inTurn: false },
  bounce: { carryOut: bounce, inTurn: false },
  redeploy: { carryOut: redeploy(false), inTurn: true },
  reinstall: { carryOut: redeploy(true), inTurn: true },
  remove: { carryOut: remove, inTurn: false },
});

/**
 * Whether this node's turn at an instruction has come.
 *
 * The nodes holding the app take turns in the order of their addresses, this node
 * last when it is not yet among them. This node's turn comes once every node before
 * it reports the instruction done (its location's instructionsApplied at or past the
 * instruction's date), or once `place x instructionTurnDeadlineMs` has passed since
 * the instruction's date, so a node that never reports cannot stall the rest.
 * @param {{name: string}} app
 * @param {number} date - the instruction's date, ms
 * @returns {Promise<{go: true}|{go: false, until: number}>}
 */
async function turnOf(app, date) {
  const own = normalizeSocketAddress(await fluxNetworkHelper.getLocalSocketAddress());
  const reported = new Map();
  (await registryManager.appLocation(app.name)).forEach((row) => {
    reported.set(normalizeSocketAddress(row.ip), row.instructionsApplied ?? 0);
  });
  const others = [...reported.keys()].filter((address) => address !== own).sort();
  const order = reported.has(own) ? [...others, own].sort() : [...others, own];
  const place = order.indexOf(own);
  const until = date + place * config.fluxapps.instructionTurnDeadlineMs;
  const waiting = order.slice(0, place).some((address) => reported.get(address) < date);
  return !waiting || Date.now() >= until ? { go: true } : { go: false, until };
}

/**
 * Whether this node's turn at an instruction has come, once app neighbours are in force: the
 * group schedule every operation that takes an app down shares (appNeighbours/appTurns). It goes
 * once a neighbour has taken its "down", and says it is up once the instruction is carried out
 * (`goes`).
 * @param {{name: string}} app
 * @param {string} kind
 * @param {number} date - the instruction's date, ms
 * @returns {Promise<{go: true, goes: boolean}|{go: false, until: number}>} `goes` whether it told
 *   the app's holders it is down.
 */
async function turnByNeighbours(app, kind, date) {
  if (!await appTurns.takesTurns(app.name)) return { go: true, goes: false };
  const operation = `${kind}:${date}`;
  const decision = await appTurns.decide(app.name, 'short', operation);
  const until = decision.askAt ?? Date.now() + TURN_RECHECK_MS;
  const heard = decision.go && await appTurns.goingDown(app.name, 'short', operation);
  fluxEventBus.publish('apps:instructionTurn', {
    app: app.name, kind, date, go: heard, why: decision.go && !heard ? 'no neighbour took its down entry' : decision.why, at: Date.now(),
  });
  if (!heard) return { go: false, until };
  return { go: true, goes: true };
}

/**
 * Carry out once each one-off instruction this node holds for an app and has not
 * carried out, and record it; a redeploy or reinstall waits for this node's turn
 * (turnByNeighbours once app neighbours are in force, turnOf before).
 * @param {string} name - the app, in any case
 * @returns {Promise<{applied: number, retryAt: number|null}>} how many were carried
 *   out, and when to look again at one that is waiting for its turn or that another
 *   operation refused
 * @throws OperationRefusedError while another operation holds the app
 */
async function applyOneOffs(name) {
  const nothing = { applied: 0, retryAt: null };
  const app = await appInstructions.registeredApp(name);
  if (!app) return nothing;
  const record = await appInstructionStore.instructionRecord(app.name);
  if (!record || record.registration !== app.registration) return nothing;
  const placedAt = (await appPlacements.placementsOf([app.name])).get(app.name)?.getTime();
  if (placedAt === undefined) return nothing;
  const { ids } = await appController.operatorTargetIds(app.name);
  const components = ids.map(componentOf);
  const done = await appliedInstructions.appliedFor(app.name, app.registration);
  const parts = [[null, record.app, done.app], ...Object.entries(record.components ?? {}).map(([component, part]) => [component, part, done.components?.[component]])];
  let applied = 0;
  let retryAt = null;
  const later = (at) => { retryAt = retryAt === null ? at : Math.min(retryAt, at); };
  // eslint-disable-next-line no-restricted-syntax
  for (const [component, part, partDone] of parts) {
    // eslint-disable-next-line no-restricted-syntax
    for (const [kind, { carryOut, inTurn }] of Object.entries(ONE_OFFS)) {
      const entry = part?.[kind];
      if (!entry || entry.date <= (partDone?.[kind] ?? 0)) continue;
      // A one-off given before this node took the app, or for a component it does not
      // have, is done here by doing nothing.
      let done = 'carried out';
      if (entry.date <= placedAt) done = 'given before this node took the app';
      else if (component !== null && !components.includes(component)) done = 'for a component the app does not have';
      if (done === 'carried out') {
        // eslint-disable-next-line no-await-in-loop
        let turn = { go: true };
        if (inTurn) {
          // eslint-disable-next-line no-await-in-loop
          turn = appTurns.inForce() ? await turnByNeighbours(app, kind, entry.date) : await turnOf(app, entry.date);
        }
        if (!turn.go) {
          const waitKey = `${app.name}|${component}|${kind}|${entry.date}`;
          if (!waitingSaid.has(waitKey)) {
            waitingSaid.add(waitKey);
            fluxEventBus.publish('apps:instructionWaiting', {
              app: app.name, component, kind, date: entry.date, until: turn.until,
            });
          }
          later(Math.min(turn.until, Date.now() + TURN_RECHECK_MS));
          continue;
        }
        // eslint-disable-next-line no-await-in-loop
        const carried = await carryOut(app, component);
        if (turn.goes) {
          // eslint-disable-next-line no-await-in-loop
          await appTurns.backUp(app.name).catch((error) => log.error(`instructionApplier - ${app.name}: its holders were not told it is up: ${error.message}`));
        }
        if (carried === false) {
          later(Date.now() + REFUSED_RETRY_MS);
          continue;
        }
        applied += 1;
      }
      // eslint-disable-next-line no-await-in-loop
      await appliedInstructions.markApplied(app.name, app.registration, component, kind, entry.date);
      fluxEventBus.publish('apps:instructionApplied', {
        app: app.name, component, kind, date: entry.date, done,
      });
    }
  }
  return { applied, retryAt };
}

/**
 * Whether a component an install is creating is to stay stopped by the app's
 * instructions. When its instructed run state is newer than the last change to its
 * stop lock, the lock takes it, dated with the instruction, before anything starts the
 * component; the install holds the app, so the lock is written directly.
 * @param {string} appName
 * @param {string} id - the component's runtime identifier
 * @returns {Promise<boolean>} true when the instructions keep it stopped
 */
async function holdIfInstructedStopped(appName, id) {
  const app = await appInstructions.registeredApp(appName);
  if (!app) return false;
  const record = await appInstructionStore.instructionRecord(app.name);
  if (!record || record.registration !== app.registration) return false;
  const instructed = instructedRunState(record, componentOf(id));
  if (!instructed) return false;
  const changedAt = (await appsRuntimeState.getState(id))?.operatorChangedAt ?? -Infinity;
  if (instructed.date < changedAt) return false;
  const stopped = instructed.change === 'stopped';
  if (instructed.date > changedAt) {
    await appsRuntimeState.setOperatorStopped(id, stopped, { at: instructed.date, force: instructed.force });
    await appliedInstructions.markApplied(app.name, app.registration, instructed.component, instructed.kind, instructed.date);
    fluxEventBus.publish('apps:instructionApplied', {
      app: app.name, identifier: id, kind: instructed.kind, change: instructed.change, date: instructed.date, done: 'at install',
    });
  }
  return stopped;
}

// A node that carried an instruction out announces it, so the nodes after it in turn
// and every client see it. A stop applies on every node holding the app at once, so
// each node waits a spread of hash(its address | app name) within ANNOUNCE_SPREAD_MS,
// and changes made while it waits go out in one announcement.
const ANNOUNCE_SPREAD_MS = 30 * 1000;
let onApplied = null;
let announcement = null; // {timer, at}

/**
 * Set what announces this node's apps.
 * @param {function(): *} callback
 * @returns {void}
 */
function setOnApplied(callback) {
  onApplied = callback;
}

/**
 * Announce this node's apps after this node's spread for an app.
 * @param {string} name
 * @returns {Promise<void>}
 */
async function announceSoon(name) {
  if (!onApplied) return;
  const own = await fluxNetworkHelper.getLocalSocketAddress();
  const spread = crypto.createHash('sha256').update(`${own}|${name.toLowerCase()}`).digest().readUInt32BE(0) % ANNOUNCE_SPREAD_MS;
  const at = Date.now() + spread;
  if (announcement && announcement.at <= at) return;
  if (announcement) clearTimeout(announcement.timer);
  const timer = setTimeout(() => {
    announcement = null;
    Promise.resolve(onApplied()).catch((error) => log.error(`instructionApplier - announcement failed: ${error.message}`));
  }, spread);
  if (timer.unref) timer.unref();
  announcement = { timer, at };
}

// One pass at a time for each app, and at most one waiting.
const passes = new Map(); // app name, lower case -> {timer, at}
const running = new Map(); // app name, lower case -> Promise

/**
 * Bring this node's copy of an app to its instructions: its run state, then its
 * one-offs. A pass another operation refused, or with a one-off waiting for its turn,
 * is run again later.
 * @param {string} name
 * @returns {Promise<void>}
 */
async function applyInstructions(name) {
  const key = name.toLowerCase();
  const previous = running.get(key) ?? Promise.resolve();
  const pass = previous.then(async () => {
    try {
      const runState = await applyRunState(name);
      const { applied, retryAt } = await applyOneOffs(name);
      fluxEventBus.count('apps:instructionPass', key);
      if (runState.applied + applied > 0) await announceSoon(name);
      if (retryAt !== null) applyInstructionsSoon(name, retryAt - Date.now());
    } catch (error) {
      if (!(error instanceof OperationRefusedError)) log.error(`instructionApplier - ${name}: ${error.message}`);
      applyInstructionsSoon(name, REFUSED_RETRY_MS);
    }
  });
  running.set(key, pass);
  await pass;
  if (running.get(key) === pass) running.delete(key);
}

/**
 * Run applyInstructions for an app after a delay, or sooner if a pass is already
 * waiting for an earlier time.
 * @param {string} name
 * @param {number} [delayMs]
 * @returns {void}
 */
function applyInstructionsSoon(name, delayMs = 0) {
  const key = name.toLowerCase();
  const at = Date.now() + Math.max(0, delayMs);
  const waiting = passes.get(key);
  if (waiting && waiting.at <= at) return;
  if (waiting) clearTimeout(waiting.timer);
  const timer = setTimeout(() => {
    passes.delete(key);
    applyInstructions(name).catch((error) => log.error(`instructionApplier - ${name}: ${error.message}`));
  }, at - Date.now());
  if (timer.unref) timer.unref();
  passes.set(key, { timer, at });
}

/**
 * Bring every app installed on this node to its instructions, once the containers
 * this node found at boot are settled.
 * @returns {Promise<void>}
 */
async function applyInstalledApps() {
  await globalState.waitForBootContainerStateSettled();
  const installed = await appQueryService.installedAppSpecs();
  installed.forEach(({ name }) => applyInstructionsSoon(name));
}

module.exports = {
  applyInstalledApps,
  applyInstructions,
  applyInstructionsSoon,
  holdIfInstructedStopped,
  setOnApplied,
  applyOneOffs,
  turnOf,
  turnByNeighbours,
  applyRunState,
  componentOf,
  instructedRunState,
};
