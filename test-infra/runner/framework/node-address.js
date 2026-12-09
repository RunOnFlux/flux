import {
  crashFluxos, execInContainer, moveNodeAddress, releaseFluxos, restartFluxos, setNodeApiPort,
} from './container.js';
import { advanceBlock, setNodeAddress } from './daemon-control.js';
import { dbClient } from './db-client.js';
import { waitFor } from './wait.js';

/**
 * A node whose address changes while it is down, as a machine that loses power
 * and comes back on another IP: FluxOS is stopped and held, the address moves
 * under it, benchmark reports the new one while the chain still lists the old,
 * and FluxOS starts again at the new address. Its configured IP is left as it
 * was. `forgetOwnAddress` also drops the address the node recorded adopting, as
 * a node that never kept one.
 * @param {object} env The test env.
 * @param {number} index The node's index.
 * @param {string} to Bare address to move to, inside the fleet's own /24.
 * @param {object} [options]
 * @param {boolean} [options.forgetOwnAddress]
 * @returns {Promise<{from: string, to: string}>}
 */
export async function moveNodeWhileDown(env, index, to, { forgetOwnAddress = false } = {}) {
  const client = env.clients[index];
  const from = client.ip;
  await crashFluxos(client.container, { hold: true });
  await moveNodeAddress(client.container, to, from);
  await setNodeAddress(from, to, { scope: 'benchmark' });
  if (forgetOwnAddress) await dbClient(index + 1).forgetOwnAddress();
  await releaseFluxos(client.container);
  await client.followTo(to);
  return { from, to };
}

/**
 * A node's own geolocation record once it is for `ip`: the node has looked itself
 * up at that address, and when the address is one it moved to, has recorded
 * watching it change (lastIpChangeDate) and decided its static IP afresh
 * (staticIpState).
 * @param {number} index The node's index.
 * @param {string} ip Bare address.
 * @param {object} [options]
 * @param {number} [options.timeout]
 * @returns {Promise<object>} The record.
 */
export async function waitForOwnGeolocation(index, ip, { timeout = 180000 } = {}) {
  let record = null;
  await waitFor(async () => {
    record = await dbClient(index + 1).nodeGeolocation();
    return record?.geolocation?.ip === ip && Boolean(record.staticIpState);
  }, { timeout, interval: 3000, label: `node ${index} holds its geolocation at ${ip}` });
  return record;
}

/**
 * The chain lists a node at `apiPort` on its own IP from the next block, which this mines.
 * @param {object} client The node's client.
 * @param {number} apiPort
 * @returns {Promise<void>}
 */
export async function listNodeAtApiPort(client, apiPort) {
  await setNodeAddress(client.ip, `${client.ip}:${apiPort}`, { scope: 'all' });
  await advanceBlock();
}

/**
 * A node its operator gives an api port, as a node behind a router has: its userconfig.js
 * names the port and whether it maps through UPnP (setNodeApiPort), the chain lists it there,
 * and FluxOS starts again on it. In a fleet with peers, resolves once the node's own
 * availability check has passed at the port: until a peer reaches it there, the node is out
 * of service.
 * @param {object} env The test env.
 * @param {number} index The node's index.
 * @param {number} apiPort
 * @param {object} [options]
 * @param {boolean} [options.upnp] Whether it maps through UPnP; true unless given.
 * @param {number} [options.availableWithinMs] How long its availability check may take.
 * @returns {Promise<void>}
 */
export async function giveNodeApiPort(env, index, apiPort, { upnp = true, availableWithinMs = 180000 } = {}) {
  const client = env.clients[index];
  await setNodeApiPort(client.container, apiPort, { upnp });
  await listNodeAtApiPort(client, apiPort);
  const mark = client.getLastEventId();
  await restartFluxos(client.container, { apiPort });
  await client.followTo(client.ip, apiPort);
  if (env.clients.length > 1) {
    await client.waitForEvent('availability:checked', (d) => d.available === true, availableWithinMs, { afterId: mark });
  }
}

/**
 * The front proxy of a node run behind it (createTestEnv's proxiedNodes) serves its API
 * at `apiPort` from now on, as configd moves it when UPnP goes off or on: the new ports
 * are published and the proxy reloaded, and once nginx holds the port it writes the ports
 * file FluxOS follows, and syncthing listens two above it, as FluxOS moves it. fluxd's
 * next confirmation for the node carries the port, as fluxd reads it from FluxOS's port
 * file, and the node's client follows it there. FluxBench reports the port too, or
 * `benchmarkPort` while its report lags.
 * @param {object} env The test env.
 * @param {number} index The node's index.
 * @param {number} apiPort
 * @param {{benchmarkPort?: number|null}} [opts]
 * @returns {Promise<void>}
 */
export async function moveProxiedApiPort(env, index, apiPort, { benchmarkPort = null } = {}) {
  const client = env.clients[index];
  const ports = JSON.stringify({ uiPort: apiPort - 1, apiPort, apiPortHttps: apiPort + 1 });
  const published = '/run/flux-config/fluxos-proxy/ports.json';
  const r = await execInContainer(client.container,
    `printf '%s\\n' '${ports}' > ${published}.new && mv ${published}.new ${published} && systemctl reload fluxos-proxy && systemctl restart syncthing-forward`);
  if (r.exitCode !== 0) throw new Error(`moveProxiedApiPort ${client.ip} to ${apiPort}: ${r.output}`);
  await setNodeAddress(client.ip, `${client.ip}:${apiPort}`, { scope: 'benchmark', benchmarkPort });
  await client.followTo(client.ip, apiPort);
}

/**
 * The address the chain lists a node at, as another node's node list holds it, ip:port:
 * a bare IP is at 16127.
 * @param {object} observer The client whose list is read.
 * @param {string} ip The listed node's IP.
 * @returns {Promise<string|null>}
 */
export async function listedAddressOf(observer, ip) {
  const nodes = await observer.getNodeList();
  const entry = nodes.find((n) => n.ip === ip || n.ip?.startsWith(`${ip}:`));
  if (!entry) return null;
  return entry.ip.includes(':') ? entry.ip : `${entry.ip}:16127`;
}

/**
 * The address a node holds as its own, as /flux/info reports it. The route caches for
 * 60 s: a wait on it outlasts that.
 * @param {object} client
 * @returns {Promise<string|null>}
 */
export async function ownAddressOf(client) {
  return (await client.get('/flux/info')).data?.flux?.ip ?? null;
}
