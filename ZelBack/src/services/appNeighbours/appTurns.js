// When this holder of an app may go down for an operation that takes the app down (an update's
// switch, a redeploy, a reinstall, an in-place shrink), and what it tells the app's other holders
// as it goes and as it comes back.
//
// The app's groups and turns come from its specification in force (groupSchedule), the decision
// from this node's table of the app's holders (downRules, neighbourMesh), the numbers from
// `config.fluxapps.appTurns`. A holder goes down only once a neighbour has taken its "down"
// entry: a holder no neighbour hears goes nowhere.
//
// An app whose description carries `quorum:true` keeps a quorum among its holders: never more
// than a minority of them down at once, counting those stuck down and those gone silent while
// still listed. Any other app's holders are held by the budget alone.
//
// A holder is up again once its operation has ended. An app whose description carries
// `waitHealthy:true` asks for more: up once every component runs and every one whose container declares
// a Docker HEALTHCHECK reports healthy, so "up" means it serves again. Until then its "down"
// stands, however long that is.
//
// In force once the network's minimum FluxOS version is at least `appNeighboursFrom`, the first
// release whose nodes answer as app neighbours.

const config = require('config');
const log = require('../../lib/log');
const dockerService = require('../dockerService');
const dbHelper = require('../dbHelper');
const serviceHelper = require('../serviceHelper');
const appQueryService = require('../appQuery/appQueryService');
const mountParser = require('../utils/mountParser');
const { globalAppsInformation } = require('../utils/appConstants');
const groupSchedule = require('./groupSchedule');
const neighbourRing = require('./neighbourRing');
const downRules = require('./downRules');
const neighbourMesh = require('./neighbourMesh');

// appName -> the pending "up" this holder sends once its components are up (componentChanged).
const pendingUp = new Map();

/**
 * Whether an app's holders take turns by app neighbours.
 * @returns {boolean}
 */
function inForce() {
  return serviceHelper.semverAtLeast(config.minimumFluxOSAllowedVersion, config.appNeighboursFrom);
}

/**
 * An app's specification in force, decrypted.
 * @param {string} appName
 * @returns {Promise<object|null>} Null when there is none this node can read.
 */
async function specInForce(appName) {
  const database = dbHelper.databaseConnection().db(config.database.appsglobal.database);
  const row = await dbHelper.findOneInDatabase(database, globalAppsInformation, { name: appName }, { projection: { _id: 0 } });
  if (!row) return null;
  const { readable: [spec] } = await appQueryService.decryptEnterpriseApps([row], { formatSpecs: false });
  return spec ? { ...spec, hash: row.hash } : null;
}

/**
 * Whether this node's operations on an app take turns: not for an app with a primary/standby
 * component (only its primary serves, and its switch is the outage whatever the order), nor on the
 * app's only holder.
 * @param {string} appName
 * @returns {Promise<boolean>}
 */
async function takesTurns(appName) {
  const [spec, holders, own] = await Promise.all([specInForce(appName), neighbourMesh.holdersOf(appName), neighbourMesh.ownHolder()]);
  if (!spec || mountParser.gComponentIdentifiers(spec).length > 0) return false;
  return holders.some((holder) => holder.collateral !== own?.collateral);
}

/**
 * Whether an app's description carries `<key>:true` (`=` for `:`, spaces around it, and any case
 * of the key read the same).
 * @param {object} spec
 * @param {string} key
 * @returns {boolean}
 */
function asksFor(spec, key) {
  return typeof spec?.description === 'string' && new RegExp(`\\b${key}\\s*[:=]\\s*true\\b`, 'i').test(spec.description);
}

/**
 * Whether an app asks that a holder be up only once its components pass their health checks:
 * `waitHealthy:true` in its description.
 * @param {object} spec
 * @returns {boolean}
 */
function waitsHealthy(spec) {
  return asksFor(spec, 'waitHealthy');
}

/**
 * Whether an app's holders keep a quorum, so never more than a minority of them may be down, the
 * stuck and the dead included (downRules.capOf): `quorum:true` in its description.
 * @param {object} spec
 * @returns {boolean}
 */
function keepsQuorum(spec) {
  return asksFor(spec, 'quorum');
}

/**
 * An app's schedule, from its specification in force.
 * @param {string} appName
 * @returns {Promise<{groups: number, instances: number, quorum: boolean, specHash: (string|null), timing: object}|null>} Null when the app has no
 *   specification in force this node can read.
 */
async function scheduleOf(appName) {
  const spec = await specInForce(appName);
  if (!spec) return null;
  const turns = config.fluxapps.appTurns;
  const components = spec.version <= 3 ? 1 : Math.max(1, (spec.compose ?? []).length);
  const synced = mountParser.syncedComponentIdentifiers(spec).length > 0;
  return {
    groups: groupSchedule.groupCount(spec.instances ?? 1, { sharePercent: turns.sharePercent, synced }),
    instances: spec.instances ?? 1,
    quorum: keepsQuorum(spec),
    specHash: spec.hash ?? null,
    timing: {
      turnMs: groupSchedule.turnMs(components, turns),
      lateMs: components * turns.switchMsPerComponent,
      quietMs: turns.quietMs,
      shrinkWindowMs: turns.inPlaceShrinkMs,
    },
  };
}

/**
 * Whether this holder may go down now for an operation, and if not, when to ask again.
 * @param {string} appName
 * @param {('short'|'shrink')} op
 * @param {string} operation An update's hash or an instruction's key.
 * @param {number} [now]
 * @returns {Promise<{go: boolean, why: string, askAt: (number|null)}>} `askAt` the start of this
 *   holder's group's turn's late-start point when that is still ahead, otherwise its next turn's
 *   (its start for a short operation), null when it cannot be told.
 */
async function decide(appName, op, operation, now = Date.now()) {
  const [own, schedule, holders] = await Promise.all([neighbourMesh.ownHolder(), scheduleOf(appName), neighbourMesh.holdersOf(appName)]);
  if (!own || !schedule) return { go: false, why: 'this node or the app\'s schedule is unknown', askAt: null };
  const { groups, timing } = schedule;
  const listed = new Set(holders.map((holder) => holder.collateral));
  const ring = neighbourRing.ringOf(appName, [...listed, own.collateral]);
  const groupOf = (collateral) => groupSchedule.groupAt(appName, ring, collateral, groups);
  const group = groupOf(own.collateral);
  const decision = downRules.mayGoDown({
    appName,
    own: own.collateral,
    group,
    groupSize: ring.filter((collateral) => groupOf(collateral) === group).length,
    groups,
    op,
    operation,
    entries: neighbourMesh.entriesOf(appName).map((entry) => ({ ...entry, group: groupOf(entry.holder) })),
    listed,
    specHash: schedule.specHash,
    now,
    timing,
    budget: config.fluxapps.appTurns.budget,
    stopAt: config.fluxapps.appTurns.stopAt,
    cap: schedule.quorum ? downRules.capOf(schedule.instances) : Infinity,
  });
  // Refused before its turn's late-start point, a holder asks again at it: by then whatever the
  // turn before took down has had time to come back.
  const latest = groupSchedule.latestTurnOf(now, group, groups, timing.turnMs);
  const next = latest + groups * timing.turnMs;
  if (now < latest + timing.lateMs) return { ...decision, askAt: latest + timing.lateMs };
  return { ...decision, askAt: op === 'shrink' ? next + timing.lateMs : next };
}

/**
 * Tells the app's holders this holder goes down, and whether any neighbour took it. One that no
 * neighbour took is withdrawn: the holder stays up.
 * @param {string} appName
 * @param {('short'|'shrink')} op
 * @param {string} operation
 * @returns {Promise<boolean>} Whether it may go down.
 */
async function goingDown(appName, op, operation) {
  pendingUp.delete(appName);
  if (await neighbourMesh.publish(appName, { state: 'down', op, operation }) > 0) return true;
  await neighbourMesh.publish(appName, { state: 'up', op: null, operation: null });
  return false;
}

/**
 * Tells the app's holders this holder will shrink a volume in place in its group's next turn.
 * @param {string} appName
 * @param {string} operation
 * @returns {Promise<number>} How many neighbours took it.
 */
async function announceShrink(appName, operation) {
  return neighbourMesh.publish(appName, { state: 'announced', op: 'shrink', operation });
}

/**
 * Whether a holder of an app is up again: at once, unless the app waits for health (waitsHealthy),
 * then once every component runs and every one whose container declares a health check reports
 * healthy.
 * @param {string} appName
 * @returns {Promise<boolean>}
 */
async function componentsUp(appName) {
  const spec = await specInForce(appName);
  if (!spec || !waitsHealthy(spec)) return true;
  const names = spec.version <= 3 ? [appName] : (spec.compose ?? []).map((component) => `${component.name}_${appName}`);
  const states = await Promise.all(names.map((name) => dockerService.dockerContainerInspect(name).then((inspected) => inspected?.State ?? null, () => null)));
  return states.every((state) => state?.Running === true && (!state.Health || state.Health.Status === 'healthy'));
}

/**
 * Sends the pending "up" for an app if its components are up. A pending "up" replaced meanwhile
 * (the holder went down again) is not sent.
 * @param {string} appName
 * @returns {Promise<void>}
 */
async function sendUpIfUp(appName) {
  const pending = pendingUp.get(appName);
  if (!pending) return;
  if (!await neighbourMesh.holds(appName)) {
    if (pendingUp.get(appName) === pending) pendingUp.delete(appName);
    return;
  }
  if (!await componentsUp(appName).catch(() => false)) return;
  if (pendingUp.get(appName) !== pending) return;
  pendingUp.delete(appName);
  await neighbourMesh.publish(appName, { state: 'up', op: null, operation: null });
}

/**
 * Tells the app's holders this holder is up, at once if it is (componentsUp), else when Docker
 * reports one of its components started or healthy (componentChanged). Going down again, or no
 * longer holding the app, drops the pending "up".
 * @param {string} appName
 * @returns {Promise<void>}
 */
async function backUp(appName) {
  pendingUp.set(appName, {});
  await sendUpIfUp(appName);
}

/**
 * Docker reports a container started or its health changed (containerEventsConsumer), or null when
 * its event stream reconnected: each pending "up" the container may complete is looked at again.
 * @param {string|null} containerName
 */
function componentChanged(containerName) {
  [...pendingUp.keys()]
    .filter((appName) => containerName === null || containerName.endsWith(`_${appName}`) || containerName === dockerService.getAppIdentifier(appName))
    .forEach((appName) => sendUpIfUp(appName).catch((error) => log.error(`appTurns - ${appName}: ${error.message}`)));
}

module.exports = {
  inForce,
  takesTurns,
  scheduleOf,
  decide,
  goingDown,
  announceShrink,
  waitsHealthy,
  keepsQuorum,
  backUp,
  componentChanged,
};
