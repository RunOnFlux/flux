const log = require('../../lib/log');
const { APP_INSTRUCTION_LINE, parseLine } = require('@runonflux/flux-spec');
const appController = require('../appManagement/appController');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const appPlacements = require('../appManagement/appPlacements');
const appInstructionStore = require('./appInstructionStore');
const appliedInstructions = require('./appliedInstructions');
const appInstructions = require('./appInstructions');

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
    applied += 1;
  }
  return { applied };
}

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

// How each one-off is carried out. A restart's run state is applyRunState's; what is
// left of it here is the bounce of what still runs.
const ONE_OFFS = Object.freeze({
  restart: bounce,
  bounce,
});

/**
 * Carry out once each one-off instruction this node holds for an app and has not
 * carried out, and record it.
 * @param {string} name - the app, in any case
 * @returns {Promise<{applied: number}>} how many were carried out
 * @throws OperationRefusedError while another operation holds the app
 */
async function applyOneOffs(name) {
  const app = await appInstructions.registeredApp(name);
  if (!app) return { applied: 0 };
  const record = await appInstructionStore.instructionRecord(app.name);
  if (!record || record.registration !== app.registration) return { applied: 0 };
  const placedAt = (await appPlacements.placementsOf([app.name])).get(app.name)?.getTime();
  if (placedAt === undefined) return { applied: 0 };
  const { ids } = await appController.operatorTargetIds(app.name);
  const components = ids.map(componentOf);
  const done = await appliedInstructions.appliedFor(app.name, app.registration);
  const parts = [[null, record.app, done.app], ...Object.entries(record.components ?? {}).map(([component, part]) => [component, part, done.components?.[component]])];
  let applied = 0;
  // eslint-disable-next-line no-restricted-syntax
  for (const [component, part, partDone] of parts) {
    // eslint-disable-next-line no-restricted-syntax
    for (const kind of Object.keys(ONE_OFFS)) {
      const entry = part?.[kind];
      if (!entry || entry.date <= (partDone?.[kind] ?? 0)) continue;
      // A one-off given before this node took the app, or for a component it does not
      // have, is done here by doing nothing.
      if (entry.date > placedAt && (component === null || components.includes(component))) {
        // eslint-disable-next-line no-await-in-loop
        await ONE_OFFS[kind](app, component);
        applied += 1;
      }
      // eslint-disable-next-line no-await-in-loop
      await appliedInstructions.markApplied(app.name, app.registration, component, kind, entry.date);
    }
  }
  return { applied };
}

module.exports = {
  applyOneOffs,
  applyRunState,
  componentOf,
  instructedRunState,
};
