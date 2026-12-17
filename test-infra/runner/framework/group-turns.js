// An app's holders in groups that take turns going down, by the product's own rule
// (ZelBack/src/services/appNeighbours/groupSchedule.js), so a suite knows each holder's
// group and turn rather than guessing them.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const groupSchedule = require('../../../ZelBack/src/services/appNeighbours/groupSchedule.js');
const productConfig = require('../../../ZelBack/config/default.js');

export { groupSchedule };

// The network once the release that brings app neighbours is its floor.
export const APP_NEIGHBOURS_RELEASE = Object.freeze({ version: productConfig.appNeighboursFrom, floor: productConfig.appNeighboursFrom });

/**
 * The turn settings a fleet runs with: production's, with the quiet part a suite gives.
 * The quiet part only has to hold an entry's delivery between holders.
 * @param {{quietMs: number}} options
 * @returns {object} config overrides
 */
export function appTurnsConfig({ quietMs }) {
  return { fluxapps: { appTurns: { ...productConfig.fluxapps.appTurns, quietMs } } };
}

/**
 * The turn of an app with `components` components under `appTurns`, as the node times it.
 * @returns {{turnMs: number, lateMs: number, quietMs: number}}
 */
export function turnTimingOf(components, appTurns) {
  return {
    turnMs: groupSchedule.turnMs(components, appTurns),
    lateMs: components * appTurns.switchMsPerComponent,
    quietMs: appTurns.quietMs,
  };
}

/**
 * Each holder's group, by its collateral.
 * @param {object} env
 * @param {string} appName
 * @param {number[]} holders 0-based fleet indices
 * @param {{instances: number, synced?: boolean, sharePercent: number}} spec
 * @returns {{count: number, groupOf: Object<number, number>, largest: number}}
 */
export function groupsOf(env, appName, holders, { instances, synced = false, sharePercent }) {
  const count = groupSchedule.groupCount(instances, { sharePercent, synced });
  const collateralOf = (i) => env.turnHolderOf(i + 1).collateral;
  const byCollateral = groupSchedule.groupsOf(appName, holders.map(collateralOf), count);
  const groupOf = Object.fromEntries(holders.map((i) => [i, byCollateral.get(collateralOf(i))]));
  const sizes = Object.values(groupOf).reduce((acc, g) => ({ ...acc, [g]: (acc[g] ?? 0) + 1 }), {});
  return { count, groupOf, largest: Math.max(...Object.values(sizes)) };
}
