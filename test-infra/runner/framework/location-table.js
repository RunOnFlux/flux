// The published IP location table, as a suite changes it: publish a table and wait
// for every node to install it, or put the stub back on its default for whatever
// runs next. A fleet booted with `locationTable` serves it from the control stub.
import { controlFetch } from './control-fetch.js';
import { waitFor } from './wait.js';

/**
 * Publishes a location table and resolves once every given node has installed it.
 * @param {object} env The suite's env.
 * @param {object} body What the stub publishes: `domains`, and `countryByIp` to
 *   place an address in a country other than the fleet's default.
 * @param {object} [opts]
 * @param {object[]} [opts.clients] The nodes that must install it; every node.
 * @param {number} [opts.timeout] Per node.
 * @returns {Promise<void>}
 */
export async function publishLocationTable(env, body, { clients = env.clients, timeout = 240000 } = {}) {
  const marks = clients.map((client) => client.getLastEventId());
  const response = await controlFetch(`${env.stubControl}/iplocation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`the stub refused the location table: ${response.status} ${await response.text()}`);
  await Promise.all(clients.map((client, i) => client.waitForEvent(
    'ipLocation:tableInstalled',
    () => true,
    timeout,
    { afterId: marks[i] },
  )));
}

/**
 * Resolves once every given node serves the location table with every fleet
 * address placed.
 * @param {object} env
 * @param {object} [opts]
 * @param {object[]} [opts.clients]
 * @param {number} [opts.timeout]
 * @returns {Promise<void>}
 */
export async function waitForLocationTableEverywhere(env, { clients = env.clients, timeout = 120000 } = {}) {
  await waitFor(async () => {
    const trees = await Promise.all(clients.map((client) => client.get('/apps/placementlocations').catch(() => null)));
    return trees.every((tree) => tree?.status === 'success' && tree.data.tableAvailable === true && tree.data.unresolved === 0);
  }, { timeout, interval: 3000, label: 'every node holds the location table with every fleet address placed' });
}

/**
 * Puts the stub back on its single-domain default. For a suite's teardown: a
 * failure is not the suite's result.
 * @param {object} env
 * @returns {Promise<void>}
 */
export async function resetLocationTable(env) {
  if (!env?.stubControl) return;
  await controlFetch(`${env.stubControl}/iplocation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ domains: 1 }),
  }).catch(() => {});
}
