const config = require('config');
const dbHelper = require('../dbHelper');

/**
 * The app instructions this node has carried out (appInstructions): one record per
 * app, keyed by the registry's spelling of its name, in the node's own database.
 *
 *   { name, registration, app: <part>, components: { <component>: <part> } }
 *
 * A part holds, for each kind of instruction (appInstructionStore.KINDS), the date
 * of the newest one this node carried out. Kept apart from each component's runtime
 * state, which a reinstall deletes: a record that went with it would have the node
 * carry the reinstall out again. A record belongs to one registration of the app,
 * and an instruction carried out for another replaces it.
 */

const { database: appsLocalDatabase } = config.database.appslocal;
const { appsInstructionsApplied } = config.database.appslocal.collections;

function collection() {
  return dbHelper.databaseConnection().db(appsLocalDatabase).collection(appsInstructionsApplied);
}

/**
 * One record per app name.
 * @returns {Promise<void>}
 */
async function prepareCollection() {
  await dbHelper.ensureIndexes(collection(), [
    { key: { name: 1 }, unique: true, name: 'name_unique', recover: dbHelper.dedupeByKey },
  ]);
}

/**
 * What this node has carried out for an app's registration.
 * @param {string} name - as the registry spells it
 * @param {string} registration
 * @returns {Promise<object>} the record, or an empty one for this registration
 */
async function appliedFor(name, registration) {
  const record = await collection().findOne({ name, registration }, { projection: { _id: 0 } });
  return record ?? {
    name, registration, app: {}, components: {},
  };
}

/**
 * Record that this node carried out an instruction. A date no later than the one
 * held is left as it is.
 * @param {string} name - as the registry spells it
 * @param {string} registration
 * @param {string|null} component - null for the whole app
 * @param {string} kind - appInstructionStore.KINDS
 * @param {number} date - the instruction's date, ms
 * @returns {Promise<void>}
 */
async function markApplied(name, registration, component, kind, date) {
  const at = `${component === null ? 'app' : `components.${component}`}.${kind}`;
  await collection().deleteOne({ name, registration: { $ne: registration } });
  await collection().updateOne(
    { name },
    [{
      $set: {
        name,
        registration,
        [at]: { $max: [{ $ifNull: [`$${at}`, 0] }, date] },
      },
    }],
    { upsert: true },
  );
}

/**
 * The date of the newest instruction this node carried out for an app's
 * registration, whatever its kind and part.
 * @param {object} record - appliedFor's answer
 * @returns {number|null} ms; null when it carried out none
 */
function newestApplied(record) {
  const parts = [record.app, ...Object.values(record.components ?? {})];
  const dates = parts.flatMap((part) => Object.values(part ?? {}));
  return dates.length ? Math.max(...dates) : null;
}

module.exports = {
  appliedFor,
  markApplied,
  newestApplied,
  prepareCollection,
};
