// An app on several holders, and how an update reaches each of them: prepared (images pulled,
// booked into its half's slot), switched, settled, or asked again later. Slots are timed from the
// update block's chain timestamp, so a rollout is waited for in time while the chain moves at
// the ticker's pace.
import { createRequire } from 'node:module';
import { REGISTRY_REPO_HOST } from './subnet-config.js';
import { pushTestApp } from './registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from './seed-helper.js';
import { installOnNodes } from './reconciler-suite.js';
import { isAppContainerRunning } from './container.js';
import { BLOCK_SPACING_MS, stopTicker } from './daemon-control.js';
import { mineFleetBlock } from './fleet-chain.js';
import { dbClient } from './db-client.js';
import { waitFor } from './wait.js';
import { harnessNow } from './harness-clock.js';

const require = createRequire(import.meta.url);
// The product's own timing of an update across its holders.
const {
  SLOT_MS_PER_COMPONENT, HELD_SLOTS, MAX_RETRY_BLOCKS, groupsOf,
} = require('../../../ZelBack/src/services/utils/updateSlots.js');
const { turnOwner } = require('../../../ZelBack/src/services/utils/handbackTurns.js');

export { SLOT_MS_PER_COMPONENT };

// A block every 5 s, the ticker's pace, while a rollout is waited for.
export const ROLLOUT_BLOCK_MS = 5000;

/**
 * The most blocks driveUntil makes before every holder of an app has switched to an update,
 * by the product's rule (updateSlots): the holders' groups switch in turn, a slot each, and a
 * switch is held for at most HELD_SLOTS of its slots, so the last group switches within
 * HELD_SLOTS + 1 rounds of slots. A lone holder switches as soon as it is ready, within the
 * same bound. A declined update is asked again within MAX_RETRY_BLOCKS. Slots run on block
 * timestamps, the wall clock's here, and driveUntil's blocks come at least BLOCK_SPACING_MS
 * apart.
 * @param {{holders?: number, components?: number, declined?: boolean}} [rollout]
 *   `components`: how many the update changes.
 * @returns {number} blocks
 */
export function updateBlocks({ holders = 1, components = 1, declined = false } = {}) {
  const roundMs = groupsOf(holders) * SLOT_MS_PER_COMPONENT * components;
  return Math.ceil(((HELD_SLOTS + 1) * roundMs) / BLOCK_SPACING_MS) + (declined ? MAX_RETRY_BLOCKS : 0);
}

/**
 * A one-component app's component at an image tag.
 * @param {string} appName
 * @param {string} tag
 * @param {object} [fields] fields that differ from the defaults
 * @returns {object}
 */
export function rolloutComponent(appName, tag, fields = {}) {
  return {
    name: 'web',
    description: 'rollout component',
    repotag: `${REGISTRY_REPO_HOST}/${appName}:${tag}`,
    ports: [],
    domains: [],
    environmentParameters: [],
    commands: [],
    containerPorts: [],
    containerData: '/data',
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    repoauth: '',
    ...fields,
  };
}

/**
 * Installs an app on the holders, waits until each runs it and every holder lists all of them,
 * and stops the ticker so the suite mines each block.
 * @param {object} env
 * @param {{appName: string, holders: number[], compose: object[], tags?: string[], padBytes?: number, description?: string, healthcheck?: object}} options
 *   `tags` are pushed as test-app images first, `padBytes` added to each, each with `healthcheck`
 *   (registry-helper.pushTestApp) when given.
 * @returns {Promise<object>} the app as seeded
 */
export async function installForRollout(env, {
  appName, holders, compose, tags = ['v1'], padBytes = 0, description = null, healthcheck = null,
}) {
  for (const tag of tags) {
    // eslint-disable-next-line no-await-in-loop
    await pushTestApp(appName, tag, tag, { padBytes, healthcheck });
  }
  const app = await buildSeedableApp({
    env, name: appName, instances: holders.length, compose, description,
  });
  await installOnNodes(env, app, holders);
  await waitFor(async () => (await Promise.all(holders.map((i) => isAppContainerRunning(env.clients[i].container, appName)))).every(Boolean), {
    timeout: 300000, interval: 2000, label: `${appName} runs on every holder`,
  });
  await waitFor(async () => (await Promise.all(holders.map(async (i) => (await dbClient(i + 1).getAppLocations(appName)).length)))
    .every((n) => n === holders.length), { timeout: 120000, interval: 2000, label: `every holder of ${appName} listed on every holder` });
  await stopTicker();
  return app;
}

// The updates buildUpdateForTurns signs before it gives up.
const TURN_DRAWS = 5000;

/**
 * An update whose shrink turns fall to its holders as a suite needs. A turn's owner is drawn from
 * the update's hash, the turn and the holders' addresses, so the same update signed at another
 * millisecond deals the turns again: updates are signed until one's turns suit. Turn 0 starts at
 * the update's block; a holder's first is the first it owns that starts after it is ready.
 * @param {object} env
 * @param {object} app what buildSeedableApp returned, installed on every holder
 * @param {(spec: object) => void} mutate as buildSeedableUpdate's; called once per update signed
 * @param {{holders: number[], turns: number, suits: (owners: number[]) => boolean}} options
 *   `suits` judges the holder owning each of the turns 0 to `turns` - 1
 * @returns {Promise<{updated: object, owners: number[]}>}
 */
export async function buildUpdateForTurns(env, app, mutate, { holders, turns, suits }) {
  const rows = await dbClient(holders[0] + 1).getAppLocations(app.spec.name);
  const holderAt = new Map(rows.map(({ ip }) => [ip, holders.find((i) => env.clients[i].ip === ip.split(':')[0])]));
  if (holderAt.size !== holders.length || [...holderAt.values()].includes(undefined)) {
    throw new Error(`buildUpdateForTurns: ${app.spec.name} is listed at ${[...holderAt.keys()]}, not on holders ${holders}`);
  }
  const addresses = [...holderAt.keys()];
  const signedFrom = harnessNow();
  for (let draw = 0; draw < TURN_DRAWS; draw += 1) {
    // eslint-disable-next-line no-await-in-loop
    const updated = await buildSeedableUpdate(app, mutate, { timestamp: signedFrom - draw });
    const owners = Array.from({ length: turns }, (_, turn) => holderAt.get(turnOwner(addresses, `${updated.hash}:${turn}`)));
    if (suits(owners)) return { updated, owners };
  }
  throw new Error(`buildUpdateForTurns: none of ${TURN_DRAWS} updates of ${app.spec.name} deals its turns as asked`);
}

/**
 * The shrink turn a holder that shrinks in place is booked into.
 * @param {object} ready the holder's `update:ready`
 * @returns {number}
 */
export function shrinkTurnOf(ready) {
  return (ready.switchAt - ready.startsAt) / (ready.groups * ready.gap);
}

/**
 * Each node's last event id, to read what happens after it.
 * @param {object} env
 * @param {number[]} nodes
 * @returns {Object<number, number>}
 */
export function markEvents(env, nodes) {
  return Object.fromEntries(nodes.map((i) => [i, env.clients[i].getLastEventId()]));
}

/**
 * A node's events of one name about the app since its mark.
 * @returns {object[]} the events' data
 */
export function appEvents(env, i, name, appName, mark) {
  return env.clients[i].getEventBuffer()
    .filter((e) => e.id > mark[i] && e.event === name && e.data?.name === appName)
    .map((e) => e.data);
}

/**
 * The height at which a node last said it would ask for an app's update again, since its mark.
 * @returns {number|undefined}
 */
export function updateWaitsFor(env, i, appName, mark) {
  return appEvents(env, i, 'update:retry', appName, mark).at(-1)?.retryAt;
}

/**
 * The hash of the app a node has installed, or null.
 */
export async function installedHash(i, appName) {
  return (await dbClient(i + 1).localApp(appName))?.hash ?? null;
}

/**
 * When an update's switch fell against its booked slot: the half's slot it was in, by the update
 * block's time, and how far into that slot it began.
 * @param {object} ready the node's `update:ready`
 * @param {object} switching the node's `update:switching`
 * @returns {{slot: number, intoSlotMs: number}} slot 0 is the update block's, 1 the next, ...
 */
export function slotOf(ready, switching) {
  const slot = Math.floor((switching.at - ready.startsAt) / ready.gap);
  return { slot, intoSlotMs: switching.at - (ready.startsAt + slot * ready.gap) };
}

/**
 * Whether a node has finished updating an app to `hash`: its new row is written before its
 * containers are made again, and `app:updated` comes once they are.
 */
export function hasUpdated(env, i, appName, hash) {
  return env.clients[i].getEventBuffer().some((e) => e.event === 'app:updated' && e.data?.name === appName && e.data?.hash === hash);
}

/**
 * Each holder's windows down for an app between `from` and `until`: from each `update:switching`
 * to the `update:switched` that ends it, by the times the node stamps them (the nodes share the
 * host's clock), cut to the range. A rollout takes an app down only inside a switch, so a window
 * holds the holder's outage and is never shorter; a switch not yet over runs to `until`.
 * @param {object} env
 * @param {number[]} holders
 * @param {string} appName
 * @param {{from?: number, until?: number}} [range] ms
 * @returns {{holder: number, from: number, to: number}[]}
 */
export function downWindows(env, holders, appName, { from = 0, until = Date.now() } = {}) {
  return holders.flatMap((i) => {
    const windows = [];
    let start = null;
    env.clients[i].getEventBuffer()
      .filter((e) => e.data?.name === appName && (e.event === 'update:switching' || e.event === 'update:switched'))
      .forEach((e) => {
        if (e.event === 'update:switching') start = e.data.at;
        else if (start !== null) {
          windows.push({ holder: i, from: start, to: e.data.at });
          start = null;
        }
      });
    if (start !== null) windows.push({ holder: i, from: start, to: until });
    return windows
      .filter((w) => w.to > from && w.from < until)
      .map((w) => ({ ...w, from: Math.max(w.from, from), to: Math.min(w.to, until) }));
  });
}

/**
 * The most windows open at once, and the moments at which `count` were: windows that only
 * touch do not overlap.
 * @param {{from: number, to: number}[]} windows
 * @param {number} [count]
 * @returns {{most: number, reached: number[]}} `reached`: when `count` became open (ms)
 */
export function mostAtOnce(windows, count = Infinity) {
  const edges = windows.flatMap((w) => [[w.from, 1], [w.to, -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let open = 0;
  let most = 0;
  const reached = [];
  edges.forEach(([at, step]) => {
    open += step;
    most = Math.max(most, open);
    if (step > 0 && open === count) reached.push(at);
  });
  return { most, reached };
}

/**
 * Waits until every node named has finished updating the app to `hash`, mining a block every
 * ROLLOUT_BLOCK_MS, and reads from the holders' windows down (downWindows) every moment from
 * `from` at which all of them were down.
 * @param {object} env
 * @param {{appName: string, holders: number[], hash: string, withinMs: number, nodes?: number[], from?: number}} options
 *   `nodes` are the holders that must install it, every holder by default; `from` (ms) when to
 *   read their windows from, the call by default.
 * @returns {Promise<number[]>} the times (ms) at which every holder was down
 */
export async function untilUpdated(env, {
  appName, holders, hash, withinMs, nodes = holders, from = Date.now(),
}) {
  let minedAt = Date.now();
  await waitFor(async () => {
    if (nodes.every((i) => hasUpdated(env, i, appName, hash))) return true;
    if (Date.now() - minedAt >= ROLLOUT_BLOCK_MS) {
      await mineFleetBlock(env, { label: `while ${appName} rolls out` });
      minedAt = Date.now();
    }
    return false;
  }, { timeout: withinMs, interval: 500, label: `nodes ${nodes} update ${appName} to ${hash.slice(0, 8)}` });
  return mostAtOnce(downWindows(env, holders, appName, { from }), holders.length).reached;
}
