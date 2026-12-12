// An app on several holders, and how an update reaches each of them: prepared (images pulled,
// booked into its half's slot), switched, settled, or asked again later.
import { REGISTRY_REPO_HOST } from './subnet-config.js';
import { pushTestApp } from './registry-helper.js';
import { buildSeedableApp } from './seed-helper.js';
import { installOnNodes } from './reconciler-suite.js';
import { isAppContainerRunning } from './container.js';
import { stopTicker, getState } from './daemon-control.js';
import { driveFleetUntil } from './fleet-chain.js';
import { dbClient } from './db-client.js';
import { waitFor } from './wait.js';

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
 * @param {{appName: string, holders: number[], compose: object[], tags?: string[], padBytes?: number}} options
 *   `tags` are pushed as test-app images first, `padBytes` added to each.
 * @returns {Promise<object>} the app as seeded
 */
export async function installForRollout(env, {
  appName, holders, compose, tags = ['v1'], padBytes = 0,
}) {
  for (const tag of tags) {
    // eslint-disable-next-line no-await-in-loop
    await pushTestApp(appName, tag, tag, { padBytes });
  }
  const app = await buildSeedableApp({
    env, name: appName, instances: holders.length, compose,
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
 * The hash of the app a node has installed, or null.
 */
export async function installedHash(i, appName) {
  return (await dbClient(i + 1).localApp(appName))?.hash ?? null;
}

/**
 * Mines a block at a time until every node named has installed `hash`, recording every block at
 * which no holder ran the app.
 * @param {object} env
 * @param {{appName: string, holders: number[], hash: string, blocks: number, nodes?: number[]}} options
 *   `nodes` are the holders that must install it, every holder by default.
 * @returns {Promise<number[]>} the heights at which every holder was down
 */
export async function driveUntilInstalled(env, {
  appName, holders, hash, blocks, nodes = holders,
}) {
  const downTogether = [];
  await driveFleetUntil(env, async () => {
    const running = await Promise.all(holders.map((i) => isAppContainerRunning(env.clients[i].container, appName)));
    if (!running.some(Boolean)) downTogether.push((await getState()).currentHeight);
    return (await Promise.all(nodes.map((i) => installedHash(i, appName)))).every((installed) => installed === hash);
  }, { blocks, label: `nodes ${nodes} install ${appName} at ${hash.slice(0, 8)}` });
  return downTogether;
}
