// An app on several holders, and how an update reaches each of them: prepared (images pulled,
// booked into its half's slot), switched, settled, or asked again later. Slots are timed from the
// update block's chain timestamp, so a rollout is waited for in time while the chain moves at
// the ticker's pace.
import { REGISTRY_REPO_HOST } from './subnet-config.js';
import { pushTestApp } from './registry-helper.js';
import { buildSeedableApp } from './seed-helper.js';
import { installOnNodes } from './reconciler-suite.js';
import { isAppContainerRunning } from './container.js';
import { stopTicker } from './daemon-control.js';
import { mineFleetBlock } from './fleet-chain.js';
import { dbClient } from './db-client.js';
import { waitFor } from './wait.js';

// A block every 5 s, the ticker's pace, while a rollout is waited for.
export const ROLLOUT_BLOCK_MS = 5000;
// A slot's length per changed component, as the node books it.
export const SLOT_MS_PER_COMPONENT = 30000;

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
 * Waits until every node named has finished updating the app to `hash`, mining a block every
 * ROLLOUT_BLOCK_MS, and records every moment, sampled every 500 ms, at which no holder ran the app.
 * @param {object} env
 * @param {{appName: string, holders: number[], hash: string, withinMs: number, nodes?: number[], onSample?: function(boolean[]): void}} options
 *   `nodes` are the holders that must install it, every holder by default; `onSample` is
 *   given each sample, whether each holder ran the app.
 * @returns {Promise<number[]>} the times (ms) at which every holder was down
 */
export async function untilUpdated(env, {
  appName, holders, hash, withinMs, nodes = holders, onSample = () => {},
}) {
  const downTogether = [];
  let minedAt = Date.now();
  await waitFor(async () => {
    const running = await Promise.all(holders.map((i) => isAppContainerRunning(env.clients[i].container, appName)));
    onSample(running);
    if (!running.some(Boolean)) downTogether.push(Date.now());
    if (nodes.every((i) => hasUpdated(env, i, appName, hash))) return true;
    if (Date.now() - minedAt >= ROLLOUT_BLOCK_MS) {
      await mineFleetBlock(env, { label: `while ${appName} rolls out` });
      minedAt = Date.now();
    }
    return false;
  }, { timeout: withinMs, interval: 500, label: `nodes ${nodes} update ${appName} to ${hash.slice(0, 8)}` });
  return downTogether;
}
