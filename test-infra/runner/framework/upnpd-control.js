// The real flux-upnpd on a node createTestEnv gives `upnpdNodes`, run by the node's systemd from
// its own units, and routersim, the router those nodes map through (subnet.router).
//
// flux-upnpd is driven as the node drives it: systemd starts, stops and restarts it, and UPnP is
// turned on and off as configd turns it, by its config and PUT /upnp. The router's faults are routersim's: another machine's mapping put on a
// port, a mapping taken away, answering stopped.
import { controlJson } from './control-fetch.js';
import { execInContainer } from './container.js';
import { getSubnetConfig } from './subnet-config.js';

const ROUTER_CONTROL_PORT = 5555;
const SOCKET = '/run/flux-upnpd/api.sock';
const CONFIG = '/flux/config/flux-upnpd.toml';

const router = () => `http://${getSubnetConfig().router}:${ROUTER_CONTROL_PORT}`;
const post = (path, query = {}) => controlJson(`${router()}${path}?${new URLSearchParams(query)}`, { method: 'POST' });

/**
 * The router's mapping table.
 * @returns {Promise<Array<{external: number, internal: number, protocol: string, host: string, description: string, lease: number}>>}
 */
export async function routerTable() {
  return (await controlJson(`${router()}/table`)).entries;
}

/**
 * Another machine on the LAN takes the port on the router, over whatever holds it.
 * @param {{port: number, protocol: string, host: string}} mapping protocol 'tcp' or 'udp'
 */
export function holdOnRouter({ port, protocol, host }) {
  return post('/seed', {
    port, protocol, host, description: 'Other',
  });
}

/** The router drops its mapping of the port. */
export function dropOnRouter({ port, protocol }) {
  return post('/drop', { port, protocol: protocol.toUpperCase() });
}

/** The router stops answering, and answers again. */
export const freezeRouter = () => post('/freeze');
export const thawRouter = () => post('/thaw');

async function inNode(container, command, label) {
  const r = await execInContainer(container, command);
  if (r.exitCode !== 0) throw new Error(`${label}: ${r.output}`);
  return r.stdout;
}

/**
 * One request on flux-upnpd's API, from inside the node.
 * @returns {Promise<object>} its JSON answer
 */
async function api(container, method, path, body) {
  const data = body === undefined ? '' : `-H 'content-type: application/json' -d '${JSON.stringify(body)}'`;
  const out = await inNode(container, `curl -sS --max-time 10 --unix-socket ${SOCKET} -X ${method} ${data} http://flux-upnpd${path}`, `flux-upnpd ${method} ${path}`);
  return JSON.parse(out);
}

/**
 * flux-upnpd's GET /status: identity, upnp, protocol, apiPort, mapping, and each wanted mapping's
 * state with forSeconds.
 */
export const upnpdStatus = (container) => api(container, 'GET', '/status');

const harnessEnv = async (container, name) => (await inNode(container, `sed -n 's/^${name}="\\(.*\\)"$/\\1/p' /etc/fluxos-harness.env`, name)).trim();

/**
 * UPnP turned on or off as configd turns it: the config first, so a restart keeps it, then
 * PUT /upnp.
 * @param {object} container
 * @param {boolean} on
 */
export async function setUpnpdUpnp(container, on) {
  const identity = await harnessEnv(container, 'FLUX_UPNPD_IDENTITY');
  const apiPort = Number(await harnessEnv(container, 'FLUX_API_PORT') || 16127);
  const [txId, outputId] = identity.split(':');
  const config = on ? `port = ${apiPort}\\n[identity]\\ntxId = "${txId}"\\noutputId = ${outputId}\\n` : '';
  await inNode(container, `printf '${config}' > ${CONFIG}`, 'flux-upnpd\'s config');
  await api(container, 'PUT', '/upnp', on ? { identity, port: apiPort } : { identity: null });
}

const systemctl = (container, verb, units) => inNode(container, `systemctl ${verb} ${units}`, `systemctl ${verb} ${units}`);

/** flux-upnpd restarts; its socket, systemd's, stays open. */
export const restartUpnpd = (container) => systemctl(container, 'restart', 'flux-upnpd.service');

/**
 * flux-upnpd stops and is not started again: its socket goes too, since a connection to the
 * socket would start the service.
 */
export const stopUpnpd = (container) => systemctl(container, 'stop', 'flux-upnpd.socket flux-upnpd.service');

/** flux-upnpd starts again, its socket first. */
export const startUpnpd = (container) => systemctl(container, 'start', 'flux-upnpd.socket flux-upnpd.service');
