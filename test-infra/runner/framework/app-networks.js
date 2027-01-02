// App containers on their docker networks, seen from inside a node: which networks a
// container is on, who answers whom by name, and what its published port says; and
// the ways a container or a network is taken away from under FluxOS.
//
// The listener image answers every connection with `<component>_<app>`, so a reply
// names the container that gave it. A component built with `needsNetwork` exits 1 at
// once when it starts with no network, as an app does that fetches at startup.
import { execInContainer } from './container.js';
import { pushBusybox } from './registry-helper.js';
import { REGISTRY_REPO_HOST } from './subnet-config.js';

const BUSYBOX = '/bin/busybox';
const LISTEN_PORT = 80;
const LISTENER = [
  `[ -z "$NEEDS_NETWORK" ] || ${BUSYBOX} ip route | ${BUSYBOX} grep -q default || exit 1`,
  `exec ${BUSYBOX} nc -lk -p ${LISTEN_PORT} -e ${BUSYBOX} echo "\${COMPONENT:+\${COMPONENT}_}$FLUX_APP_NAME"`,
].join('; ');

export const appNetwork = (appName) => `fluxDockerNetwork_${appName}`;
export const appContainer = (appName, component = null) => (component ? `flux${component}_${appName}` : `flux${appName}`);

async function run(node, command, what) {
  const r = await execInContainer(node, command);
  if (r.exitCode !== 0) throw new Error(`${what} (exit ${r.exitCode}): ${r.output}`);
  return r.stdout.trim();
}

/**
 * Publishes the listener image.
 * @param {string} repo
 * @param {string} [tag]
 * @returns {Promise<string>} Its repotag.
 */
export async function pushListener(repo, tag = 'v1') {
  await pushBusybox(repo, tag, 'listener', { entrypoint: [BUSYBOX, 'sh', '-c', LISTENER] });
  return `${REGISTRY_REPO_HOST}/${repo}:${tag}`;
}

/**
 * A specification component running the listener.
 * @param {string} name
 * @param {string} repotag From pushListener.
 * @param {{needsNetwork?: boolean}} [options]
 * @returns {object}
 */
export function listenerComponent(name, repotag, { needsNetwork = false } = {}) {
  return {
    name,
    description: 'answers with its own name',
    repotag,
    ports: [],
    domains: [''],
    environmentParameters: [`COMPONENT=${name}`, ...(needsNetwork ? ['NEEDS_NETWORK=1'] : [])],
    commands: [],
    containerPorts: [LISTEN_PORT],
    containerData: '/tmp',
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    repoauth: '',
  };
}

/**
 * What docker holds for a container.
 * @param {object} node
 * @param {string} name The container's name.
 * @returns {Promise<{id: string, running: boolean, startedAt: string, networks: Object<string, string>, fixed: Object<string, (string|null)>, networkIds: Object<string, string>}>}
 *   networks: each network it is on, and its address there ('' while it is stopped).
 *   fixed: each network it is on, and the address it is given there at every start, or
 *   null where docker picks one.
 *   networkIds: each network it is on, and the id docker holds for that connection.
 */
export async function containerState(node, name) {
  const [info] = JSON.parse(await run(node, `docker inspect ${name}`, `inspecting ${name}`));
  return {
    id: info.Id,
    running: info.State.Running,
    startedAt: info.State.StartedAt,
    networks: Object.fromEntries(Object.entries(info.NetworkSettings.Networks ?? {})
      .map(([network, endpoint]) => [network, info.State.Running ? endpoint.IPAddress : ''])),
    fixed: Object.fromEntries(Object.entries(info.NetworkSettings.Networks ?? {})
      .map(([network, endpoint]) => [network, endpoint.IPAMConfig?.IPv4Address ?? null])),
    networkIds: Object.fromEntries(Object.entries(info.NetworkSettings.Networks ?? {})
      .map(([network, endpoint]) => [network, endpoint.NetworkID])),
  };
}

/** Takes a container, running or stopped, off a network. */
export async function disconnectFrom(node, network, name) {
  await run(node, `docker network disconnect ${network} ${name}`, `disconnecting ${name} from ${network}`);
}

/**
 * Connects a container to a network at whatever address docker picks, as FluxOS 8.27.0
 * and earlier connect one to a linked app's.
 */
export async function connectAnywhere(node, network, name) {
  await run(node, `docker network connect ${network} ${name}`, `connecting ${name} to ${network}`);
}

/**
 * Removes a network, as `docker network prune` does one no running container is on.
 * @param {object} node
 * @param {string} network
 * @returns {Promise<function(): Promise<void>>} Makes it again, on the same subnet.
 */
export async function removeNetwork(node, network) {
  const [{ IPAM: { Config: [{ Subnet, Gateway }] } }] = JSON.parse(await run(node, `docker network inspect ${network}`, `inspecting ${network}`));
  await run(node, `docker network rm ${network}`, `removing ${network}`);
  return async () => {
    await run(node, `docker network create --subnet ${Subnet} --gateway ${Gateway} ${network}`, `making ${network} again`);
  };
}

/** The id of a node's docker network of this name; null when it has none. */
export async function networkId(node, network) {
  const networks = (await run(node, 'docker network ls --no-trunc --format "{{.Name}} {{.ID}}"', 'listing networks')).split('\n').map((line) => line.split(' '));
  return networks.find(([name]) => name === network)?.[1] ?? null;
}

export async function networkExists(node, network) {
  return (await networkId(node, network)) !== null;
}

// The node's nc and busybox's both exit non-zero on a refused, unresolved or silent
// peer; the reply is then ''.
async function reply(node, command) {
  const r = await execInContainer(node, command);
  return r.exitCode === 0 ? r.stdout.trim() : '';
}

/**
 * Who answers a container that connects to a name.
 * @param {object} node
 * @param {string} from The connecting container's name.
 * @param {string} name As an app writes it: a sibling component, or a container's name.
 * @returns {Promise<string>} '' when nobody does.
 */
export async function answerByName(node, from, name) {
  return reply(node, `docker exec ${from} ${BUSYBOX} timeout 5 ${BUSYBOX} nc -w 3 ${name} ${LISTEN_PORT} </dev/null`);
}

/** Who answers on a port published on the node; '' when nobody does. */
export async function answerOnPort(node, port) {
  return reply(node, `timeout 5 nc -w 3 127.0.0.1 ${port} </dev/null`);
}
