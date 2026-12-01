const appsRuntimeState = require('../appManagement/appsRuntimeState');
const appInstructions = require('./appInstructions');
const appliedInstructions = require('./appliedInstructions');

/**
 * What this node reports, on each app it announces (fluxapprunning), of the app
 * instructions it follows - sent once the network accepts instructions:
 *
 * - `instructionsApplied`: the date of the newest instruction it carried out;
 * - `instructionsOverridden`: the date of a change made on this node to a
 *   component's stop lock after the newest run state it took from the instructions
 *   for that component, which it follows instead;
 * - `ownerStopped`: the components its owner stopped here, by instruction or on this
 *   node; for an app of one component, the app's name.
 *
 * Each is left out when it says nothing. None of it is the container's liveness.
 */

const RUN_STATE_KINDS = ['runState', 'restart'];

/**
 * The newest run state a component took from the instructions, whole app or its own.
 * @param {object} done - appliedInstructions.appliedFor's answer
 * @param {string} component
 * @returns {number} ms; 0 when none
 */
function runStateTaken(done, component) {
  const parts = [done.app, done.components?.[component]];
  const dates = parts.flatMap((part) => RUN_STATE_KINDS.map((kind) => part?.[kind] ?? 0));
  return Math.max(0, ...dates);
}

/**
 * This node's report of an app's instructions.
 * @param {string} appName - as the app is installed here
 * @returns {Promise<object>} the fields to add to the app's entry; none while the
 *   network does not accept instructions
 */
async function instructionReport(appName) {
  if (await appInstructions.instructionsFrom() === null) return {};
  const report = {};
  const locks = await appsRuntimeState.operatorLocksOf(appName);
  const stopped = locks.filter((lock) => lock.stopped).map((lock) => lock.component).sort();
  if (stopped.length) report.ownerStopped = stopped;
  const app = await appInstructions.registeredApp(appName);
  if (!app) return report;
  const done = await appliedInstructions.appliedFor(app.name, app.registration);
  const applied = appliedInstructions.newestApplied(done);
  if (applied === null) return report;
  report.instructionsApplied = applied;
  const overriding = locks
    .filter((lock) => lock.changedAt !== null && lock.changedAt > runStateTaken(done, lock.component))
    .map((lock) => lock.changedAt);
  if (overriding.length) report.instructionsOverridden = Math.max(...overriding);
  return report;
}

module.exports = {
  instructionReport,
};
