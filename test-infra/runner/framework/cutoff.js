// Cutting one node off from the rest of the fleet, as a network that drops its
// packets does, and giving it back.
//
// The cut drops every packet between the node and the fleet's other nodes
// (env.partitionGroups), silently: no peer is told, and each side's FluxOS loses
// the other on its ping timeout. The stubs - daemon, FDM, registry - stay
// reachable, and the runner reaches every node over the gateway.
//
// syncthing keeps a silently dropped connection open for minutes. `resetOn`
// closes the named nodes' connections to the cut node at the moment of the cut,
// as a network that resets them does, so those nodes see it gone at once.
//
// `freeze` stops every process in a node's container, as a host paused by its
// hypervisor: FluxOS, syncthing, the node's docker and the app all stand still,
// and its clocks with them, until `wake`.
//
// `cutSyncthing` drops, on the other nodes, every packet from the subject's
// syncthing peer port or to theirs, silently: the subject's FluxOS keeps its peers,
// so it neither loses its peer set nor fences, and the rules sit on nodes that are
// never frozen.
import { getContainerRuntimeClient } from 'testcontainers';
import { execInContainer } from './container.js';
import { waitFor } from './wait.js';

/**
 * Cuts node `subject` off from `others`.
 * @param {object} env
 * @param {number} subject
 * @param {number[]} others
 * @param {object} [opts]
 * @param {number[]} [opts.resetOn] Nodes whose connections to the subject close at once.
 * @returns {Promise<void>}
 */
export async function cutOff(env, subject, others, { resetOn = [] } = {}) {
  await env.partitionGroups([subject], others, { awaitSever: false });
  await resetConnections(env, subject, resetOn);
}

/**
 * Gives the subject back its links to `others`, and waits until it holds a peer again.
 * The nodes dial each other in their own discovery passes: a node that has lost its
 * network refuses a login until then, so nothing here asks it for one.
 * @param {object} env
 * @param {number} subject
 * @param {number[]} others
 * @returns {Promise<void>}
 */
export async function reconnect(env, subject, others) {
  await env.healPartition([subject], others);
  const client = env.clients[subject];
  await waitFor(async () => {
    const [outbound, inbound] = await Promise.all([client.getPeers(), client.getIncomingPeers()]);
    return [...(outbound.data || []), ...(inbound.data || [])].length > 0;
  }, { timeout: 120000, interval: 1000, label: `node ${subject} holds a peer again` });
}

/**
 * Closes the named nodes' connections to the subject, as a network that resets
 * them does.
 * @param {object} env
 * @param {number} subject
 * @param {number[]} nodes
 * @returns {Promise<void>}
 */
export async function resetConnections(env, subject, nodes) {
  const { ip } = env.clients[subject];
  await Promise.all(nodes.map(async (i) => {
    const r = await execInContainer(env.clients[i].container, `ss -K dst ${ip} >/dev/null`);
    if (r.exitCode !== 0) throw new Error(`cutoff: node ${i} could not close its connections to ${ip}: ${r.output}`);
  }));
}

async function dockerOf(env, subject) {
  const client = await getContainerRuntimeClient();
  return client.container.dockerode.getContainer(env.clients[subject].container.getId());
}

/**
 * Freezes every process in the subject's container.
 * @param {object} env
 * @param {number} subject
 * @returns {Promise<void>}
 */
export async function freeze(env, subject) {
  await (await dockerOf(env, subject)).pause();
}

/**
 * Lets a frozen subject run on from where it stood.
 * @param {object} env
 * @param {number} subject
 * @returns {Promise<void>}
 */
export async function wake(env, subject) {
  await (await dockerOf(env, subject)).unpause();
}

// syncthing listens for its peers two above the FluxOS API port.
const SYNCTHING_PEER_PORT = 16129;

function syncthingRules(ip) {
  return ['tcp', 'udp'].flatMap((proto) => [
    `INPUT -s ${ip} -p ${proto} --sport ${SYNCTHING_PEER_PORT} -j DROP`,
    `INPUT -s ${ip} -p ${proto} --dport ${SYNCTHING_PEER_PORT} -j DROP`,
  ]);
}

async function onEach(env, nodes, command, what) {
  await Promise.all(nodes.map(async (i) => {
    const r = await execInContainer(env.clients[i].container, command);
    if (r.exitCode !== 0) throw new Error(`cutoff: ${what} on node ${i} failed: ${r.output}`);
  }));
}

/**
 * Drops every syncthing packet between the subject and `others`, at the others.
 * @param {object} env
 * @param {number} subject
 * @param {number[]} others
 * @returns {Promise<void>}
 */
export async function cutSyncthing(env, subject, others) {
  const rules = syncthingRules(env.clients[subject].ip);
  await onEach(env, others, rules.map((rule) => `iptables -I ${rule}`).join(' && '), 'cutting syncthing');
}

/**
 * Lets syncthing packets between the subject and `others` through again.
 * @param {object} env
 * @param {number} subject
 * @param {number[]} others
 * @returns {Promise<void>}
 */
export async function restoreSyncthing(env, subject, others) {
  const rules = syncthingRules(env.clients[subject].ip);
  await onEach(env, others, rules.map((rule) => `iptables -D ${rule}`).join(' && '), 'restoring syncthing');
}
