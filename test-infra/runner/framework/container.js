import { throwIfInfraDead, sleepUnlessInfraDead } from './infra-death.js';
import { getSubnetConfig } from './subnet-config.js';
import { recordNodeMove as recordDaemonNodeMove } from './daemon-control.js';
import { recordNodeMove as recordSyncthingNodeMove } from './syncthing-control.js';

export async function execInContainer(container, command) {
  const args = Array.isArray(command) ? command : ['sh', '-c', command];
  const result = await container.exec(args);
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode, output: result.output };
}

// Move a node to a different address on the fleet network: the new one goes on,
// the old one comes off.
//
// This is what an address change IS, and doing it for real is what makes the rest
// of the fixture honest. Its peers then find it unreachable at the old address
// because it genuinely is not there - no packet filter simulating it, and nothing
// hidden from the node list, so they still recognise it as the sender of the
// fluxipchanged broadcast that follows.
//
// The timing matters and is measured. A probe to an address that is gone fails
// with EHOSTUNREACH at ~3.1s (ARP gives up), NOT a hang - so a peer's own probe
// budget of 5s sees a failure rather than a timeout, and it answers the asking
// node inside that node's 7s budget. Those margins are why this works where
// dropping packets did not: a dropped probe burns the full 5s, and the answer
// then arrives after the asker has already given up, which reads as "I could not
// ask" rather than "you are unreachable" - a different branch entirely, and one
// that never consults benchmark.
//
// On a real node Mongo, fluxd, syncthing and benchmark are on its own machine,
// and an address change never touches its connections to them. The harness
// services are on the fleet network instead, and a connection the node held to
// one from the old address would hang until its client gives up (Mongo's
// driver: 30s, with every database call waiting on it). So every connection the
// node holds to a harness service is closed at the move, and the node reaches
// the service again from the new address at once, and Mongo's driver retries
// the read or write the closed connection carried. The daemon and syncthing
// stubs know a node by the address its requests arrive from, so both are told
// the new address is the same node before any request can arrive from it.
//
// Before it returns, the move checks that: keep-alive connections to the daemon
// and FDM stubs opened before it are closed by it, and both stubs answer again.
//
// @param {object} container The node's container.
// @param {string} to Bare address to move to, inside the run's slot.
// @param {string} from Bare address to give up.
// Both carry the slot's prefix, which is the one the node's address has.
export async function moveNodeAddress(container, to, from, { prefix = Number(getSubnetConfig().subnet.split('/')[1]), iface = 'eth0' } = {}) {
  const {
    mongo, daemon, syncthing, registry, externalStub, fdm,
  } = getSubnetConfig();
  await Promise.all([recordDaemonNodeMove(from, to), recordSyncthingNodeMove(from, to)]);
  const move = [
    'set -e',
    `ip addr add ${to}/${prefix} dev ${iface} 2>/dev/null || ip -br addr show ${iface} | grep -q " ${to}/${prefix}"`,
    `ip addr del ${from}/${prefix} dev ${iface} 2>/dev/null || ! ip -br addr show ${iface} | grep -q " ${from}/${prefix}"`,
    ...[mongo, daemon, syncthing, registry, externalStub, fdm].map((service) => `ss -K dst ${service} >/dev/null 2>&1`),
  ].join('\n');
  const script = `
const http = require('http');
const { execFileSync } = require('child_process');
const ask = (host, port, name) => new Promise((resolve, reject) => {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const req = http.get({ host, port, path: '/', agent, timeout: 5000 }, (res) => {
    res.resume();
    res.on('end', () => resolve({ socket: req.socket, agent }));
  });
  req.on('timeout', () => req.destroy(new Error(name + ' did not answer within 5s')));
  req.on('error', reject);
});
const closedBy = ({ socket }, name) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('the connection to ' + name + ' was not closed by the move')), 5000);
  socket.once('close', () => { clearTimeout(timer); resolve(); });
});
const stubs = [[process.env.DAEMON_HOST, 16124, 'the daemon stub'], [process.env.FDM_HOST, 16130, 'the FDM stub']];
(async () => {
  const held = await Promise.all(stubs.map(([host, port, name]) => ask(host, port, name)));
  const closed = Promise.all(held.map((h, i) => closedBy(h, stubs[i][2])));
  execFileSync('sh', ['-c', process.env.MOVE], { stdio: 'inherit' });
  await closed;
  const again = await Promise.all(stubs.map(([host, port, name]) => ask(host, port, name)));
  [...held, ...again].forEach(({ agent }) => agent.destroy());
  console.log('moved');
})().catch((err) => { console.error(err.message); process.exit(1); });
`;
  const r = await execInContainer(container, ['env', `DAEMON_HOST=${daemon}`, `FDM_HOST=${fdm}`, `MOVE=${move}`, 'node', '-e', script]);
  // An idle keep-alive socket holds no reference on node's event loop, so a
  // check left waiting on one can end the process with exit 0: only the line
  // the script prints once every check has passed counts.
  if (r.exitCode !== 0 || !/^moved$/m.test(r.stdout || '')) {
    throw new Error(`moveNodeAddress: moving ${from} to ${to} on ${iface} failed: ${r.output}`);
  }
  return to;
}

// Make a node unreachable to the named peers, without taking it off the network.
//
// The node keeps its address, its list entry and its outbound connections; what
// stops is inbound traffic to its API port FROM those peers. That is what a node
// whose address has moved looks like from the outside - still listed where it was,
// no longer answering there - and it is the state that makes a peer's availability
// probe fail, which is what a node needs before it will ask benchmark whether its
// address changed.
//
// REJECT rather than DROP, and the difference decides whether this works at all.
// A peer asked whether it can reach this node probes it and answers within the
// asker's own timeout budget. Dropped packets blackhole, so that probe burns its
// full timeout and the peer answers too late - the asker times out on the PEER and
// reads "I could not ask" instead of "I am unreachable", which retries without ever
// consulting benchmark. Refusing fails the probe instantly, so the answer arrives
// in time and says what it is meant to say.
//
// Named peers rather than the subnet: the runner reaches the node from the docker
// gateway on that same /24, so a blanket rule would cut off the very client doing
// the asserting.
//
// @param {object} container The node's container.
// @param {string[]} peerIps Bare addresses whose traffic to drop.
// @param {number} apiPort The node's API port.
export async function blockPeerAccess(container, peerIps, apiPort) {
  for (const peerIp of peerIps) {
    // eslint-disable-next-line no-await-in-loop
    const r = await execInContainer(container, `iptables -I INPUT -p tcp --dport ${apiPort} -s ${peerIp} -j REJECT --reject-with tcp-reset`);
    if (r.exitCode !== 0) {
      throw new Error(`blockPeerAccess: could not drop ${peerIp} -> :${apiPort}: ${r.output}`);
    }
  }
  return peerIps;
}

// Undo blockPeerAccess. Tolerates a rule that is already gone so teardown after a
// failed test cannot fail in its own right.
export async function unblockPeerAccess(container, peerIps, apiPort) {
  for (const peerIp of peerIps) {
    // eslint-disable-next-line no-await-in-loop
    await execInContainer(container, `iptables -D INPUT -p tcp --dport ${apiPort} -s ${peerIp} -j REJECT --reject-with tcp-reset`);
  }
}

// A router that forwards by port alone, as seen from the node behind it: every
// call this node makes to `ports` on one of `toIps` arrives at `landsOn` instead,
// port for port. A DNAT in the node's own nat OUTPUT chain, so it moves only
// connections this node originates - traffic arriving at the node, and every
// other node's traffic, are untouched, which is exactly the half of the fault
// that makes it invisible from outside. TCP and UDP both, because syncthing
// dials QUIC on the same port as TCP.
//
// Moves new connections only. One already open to a target keeps going to it
// until it closes, as it would through a real router whose forwarding changed -
// unless `resetOpen`, which resets every TCP connection still addressed to a
// target, so the node's next call opens one through the redirect. A redirected
// connection is addressed to `landsOn` and is not reset.
//
// Returns the rules it added, for clearOutboundRedirect.
//
// @param {object} container The node's container.
// @param {{toIps: string[], ports: string, landsOn: string, resetOpen?: boolean}} redirect
//   `ports` as iptables takes it, e.g. '16127:16129'.
export async function redirectOutbound(container, {
  toIps, ports, landsOn, resetOpen = false,
}) {
  const rules = [];
  for (const toIp of toIps) {
    for (const proto of ['tcp', 'udp']) {
      const rule = `-t nat OUTPUT -p ${proto} -d ${toIp} --dport ${ports} -j DNAT --to-destination ${landsOn}`;
      // eslint-disable-next-line no-await-in-loop
      const r = await execInContainer(container, `iptables ${rule.replace(' OUTPUT', ' -A OUTPUT')}`);
      if (r.exitCode !== 0) {
        throw new Error(`redirectOutbound: could not send ${toIp}:${ports}/${proto} to ${landsOn}: ${r.output}`);
      }
      rules.push(rule);
    }
    if (resetOpen) {
      const rule = `-t filter OUTPUT -p tcp -d ${toIp} --dport ${ports} -j REJECT --reject-with tcp-reset`;
      // eslint-disable-next-line no-await-in-loop
      const r = await execInContainer(container, `iptables ${rule.replace(' OUTPUT', ' -A OUTPUT')}`);
      if (r.exitCode !== 0) throw new Error(`redirectOutbound: could not reset open connections to ${toIp}:${ports}: ${r.output}`);
      rules.push(rule);
    }
  }
  return rules;
}

// Undo redirectOutbound. Tolerates a rule that is already gone so teardown after
// a failed test cannot fail in its own right.
//
// A connection opened through the redirect goes on reaching `landsOn` after the
// rules are gone, as one open to a target went on reaching it when they went in.
// A redirect made with `resetOpen` is undone the same way: every socket still
// addressed to a target is killed, so the node's next call opens one to it.
export async function clearOutboundRedirect(container, rules) {
  for (const rule of rules) {
    // eslint-disable-next-line no-await-in-loop
    await execInContainer(container, `iptables ${rule.replace(' OUTPUT', ' -D OUTPUT')}`);
  }
  for (const rule of rules) {
    const reset = rule.match(/-d (\S+) --dport (\d+)(?::(\d+))? -j REJECT/);
    if (!reset) continue;
    const [, toIp, low, high = low] = reset;
    // eslint-disable-next-line no-await-in-loop
    const r = await execInContainer(container, `ss -K dst ${toIp} '( dport >= :${low} and dport <= :${high} )'`);
    if (r.exitCode !== 0) throw new Error(`clearOutboundRedirect: could not close the connections redirected from ${toIp}: ${r.output}`);
  }
}

// THE READ CAN FAIL, AND SAYS SO. `2>/dev/null || echo ""` gave a broken docker
// exec the same answer as a node with no containers on it - an empty list - so
// every caller read "the app is not running" and every wait built on one spent
// its whole budget and ended reporting only that the condition never held. A
// failed read is not an observation, and the callers that poll are built to
// retry a throw; the ones that assert have no business ruling on a look they
// never took.
export async function listAppContainers(container, { all = false } = {}) {
  const flag = all ? ' -a' : '';
  const { stdout, stderr, exitCode } = await execInContainer(container,
    `docker ps${flag} --format "{{.Names}}\t{{.Status}}\t{{.Image}}"`,
  );
  if (exitCode !== 0) {
    throw new Error(`docker ps in the node container failed (exit ${exitCode}): ${(stderr || stdout || '').trim()}`);
  }
  return stdout.trim().split('\n')
    .filter((line) => line && !line.includes('NAMES'))
    .map((line) => {
      const [name, status, image] = line.split('\t');
      return { name, status, image };
    })
    .filter((c) => c.name);
}

export async function isAppContainerRunning(container, appName) {
  const containers = await listAppContainers(container);
  return containers.some((c) => c.name.includes(appName) && c.status?.startsWith('Up'));
}

export async function killAppContainer(container, appName, componentName) {
  const name = `flux${componentName ?? appName}_${appName}`;
  return execInContainer(container, `docker rm -f ${name}`);
}

export async function getAppContainerStatus(container, appName, { all = false } = {}) {
  const containers = await listAppContainers(container, { all });
  return containers.find((c) => c.name.includes(appName)) ?? null;
}

// When docker last started a container, whoever started it: a later stop leaves
// it as it was, so a start the product undid at once still shows.
export async function containerStartedAt(container, dockerName) {
  const r = await execInContainer(container, `docker inspect -f '{{.State.StartedAt}}' ${dockerName}`);
  if (r.exitCode !== 0) throw new Error(`containerStartedAt(${dockerName}): ${r.output}`);
  return r.output.trim();
}

function appContainerName(appName, componentName) {
  return `flux${componentName ?? appName}_${appName}`;
}

// Whether one component's container is running, by its own docker name: an app
// name alone also matches every other component of the app.
export async function isComponentRunning(container, appName, componentName) {
  const r = await execInContainer(container, `docker inspect -f '{{.State.Running}}' ${appContainerName(appName, componentName)}`);
  return r.exitCode === 0 && r.stdout.trim() === 'true';
}

// graceful stop -> the container exits 0 and stays present (not removed). Use to
// exercise restart-on-clean-exit, as opposed to killAppContainer (docker rm -f,
// which removes it -> the missing-container/recreate path).
export async function stopAppContainer(container, appName, componentName) {
  return execInContainer(container, `docker stop ${appContainerName(appName, componentName)}`);
}

// SIGKILL -> the container exits non-zero (137) and stays present. Use to
// exercise crash recovery / restart-on-failure.
export async function crashAppContainer(container, appName, componentName) {
  return execInContainer(container, `docker kill ${appContainerName(appName, componentName)}`);
}

// The container's docker id, which is what distinguishes a container that was
// REPLACED from one that was merely restarted: a redeploy removes and recreates,
// so the id changes, while a restart keeps it. Status and image name are equal
// either way, so neither can tell the two apart. null if the container is absent.
export async function getAppContainerId(container, appName, componentName) {
  const { stdout } = await execInContainer(container,
    `docker inspect --format '{{.Id}}' ${appContainerName(appName, componentName)} 2>/dev/null || echo ""`,
  );
  const id = stdout.trim();
  return id === '' ? null : id;
}

// Where an app container's mount at `destination` comes from on the node; '' when
// nothing is mounted there. An entry of an app volume is mounted as a subpath of the
// docker volume that stands for the volume's directory, and is answered as that entry's
// path in the directory.
export async function appMountSource(container, appName, componentName, destination) {
  const asked = await execInContainer(container,
    `docker inspect --format '{{range .HostConfig.Mounts}}{{if eq .Target "${destination}"}}{{.Type}} {{.Source}} {{if .VolumeOptions}}{{.VolumeOptions.Subpath}}{{end}}{{end}}{{end}}' ${appContainerName(appName, componentName)}`,
  );
  const [type, source, subpath] = asked.stdout.trim().split(' ');
  if (!type) return '';
  if (type !== 'volume') return source;
  const stands = await execInContainer(container, `docker volume inspect ${source} --format '{{.Options.device}}'`);
  if (stands.exitCode !== 0) throw new Error(`appMountSource: docker volume ${source} could not be read: ${stands.output}`);
  return `${stands.stdout.trim()}/${subpath}`;
}

// A version 3 app's one container, named for the app alone: its docker id, or null
// when it is absent.
export async function getLegacyAppContainerId(container, appName) {
  const { stdout } = await execInContainer(container, `docker inspect --format '{{.Id}}' flux${appName} 2>/dev/null || echo ""`);
  const id = stdout.trim();
  return id === '' ? null : id;
}

// the actual exit code the reconciler reads from Docker (null if container absent)
export async function getAppContainerExitCode(container, appName, componentName) {
  const { stdout } = await execInContainer(container,
    `docker inspect --format '{{.State.ExitCode}}' ${appContainerName(appName, componentName)} 2>/dev/null || echo ""`,
  );
  const v = stdout.trim();
  return v === '' ? null : Number(v);
}

/**
 * Has another process on the node listen on a host port, so nothing else can bind it,
 * and resolves once it does. Rejects when the port is taken already: a running
 * container holds the ports it publishes.
 * @param {object} container The node.
 * @param {number|string} port
 * @returns {Promise<function(): Promise<void>>} Frees the port, and resolves once it is free.
 */
export async function holdHostPort(container, port) {
  const listening = async () => {
    const r = await execInContainer(container, `ss -Hltn 'sport = :${port}'`);
    if (r.exitCode !== 0) throw new Error(`holdHostPort: cannot read what listens on ${port}: ${r.output}`);
    return r.stdout.trim() !== '';
  };
  const until = async (wanted, what) => {
    const start = Date.now();
    while (Date.now() - start < 15000) {
      // eslint-disable-next-line no-await-in-loop
      if (await listening() === wanted) return;
      // eslint-disable-next-line no-await-in-loop
      await sleepUnlessInfraDead(250);
    }
    throw new Error(`holdHostPort: port ${port} is not ${what} after 15s`);
  };
  if (await listening()) throw new Error(`holdHostPort: port ${port} is taken already`);
  const { stdout } = await execInContainer(container,
    `nohup node -e "require('net').createServer().listen(${port}, '0.0.0.0')" >/dev/null 2>&1 & echo $!`);
  await until(true, 'held');
  return async () => {
    await execInContainer(container, `kill ${stdout.trim()}`);
    await until(false, 'free');
  };
}

/**
 * Bounce the inner dockerd under a running FluxOS (the dockerd-restart orphan
 * case). Kills dockerd; systemd restarts it (dockerd.service). Without --live-restore
 * this stops dockerd's containers, leaving them 'exited' for the reconnect sweep
 * to recover. Confirms dockerd actually went DOWN and came back UP, so the caller
 * can't observe a false "already ready".
 */
export async function restartDockerd(container, { readyTimeoutMs = 40000, interval = 500 } = {}) {
  await execInContainer(container, 'kill $(pidof dockerd) 2>/dev/null || true');
  const start = Date.now();
  let sawDown = false;
  while (Date.now() - start < readyTimeoutMs) {
    // an infra death voids the run - don't spend the budget proving it
    throwIfInfraDead();
    // eslint-disable-next-line no-await-in-loop
    const r = await execInContainer(container, 'docker info > /dev/null 2>&1');
    const up = r.exitCode === 0;
    if (!up) sawDown = true;
    if (sawDown && up) return;
    // eslint-disable-next-line no-await-in-loop
    await sleepUnlessInfraDead(interval);
  }
  throw new Error(`restartDockerd: dockerd did not cycle down and back up within ${readyTimeoutMs}ms`);
}

/**
 * Turn the node's dockerd user namespace remapping (userns-remap "default") on or
 * off, keeping the rest of its daemon.json, and restart dockerd, which reads the
 * setting only when it starts. Returns once dockerd is back and reports the
 * setting asked for.
 */
export async function setDockerUsernsRemap(container, remap, restartOptions) {
  const script = `const fs = require('fs');
const file = '/etc/docker/daemon.json';
const config = JSON.parse(fs.readFileSync(file, 'utf8'));
if (${remap ? 'true' : 'false'}) config['userns-remap'] = 'default'; else delete config['userns-remap'];
fs.writeFileSync(file, JSON.stringify(config, null, 2));`;
  const wrote = await execInContainer(container, `echo ${Buffer.from(script).toString('base64')} | base64 -d | node`);
  if (wrote.exitCode !== 0) throw new Error(`setDockerUsernsRemap: daemon.json not written: ${wrote.output}`);
  await restartDockerd(container, restartOptions);
  const info = await execInContainer(container, "docker info --format '{{json .SecurityOptions}}'");
  const remapped = (info.stdout || '').includes('name=userns');
  if (remapped !== remap) {
    throw new Error(`setDockerUsernsRemap: dockerd reports userns remapping ${remapped ? 'on' : 'off'} after asking for it ${remap ? 'on' : 'off'}: ${info.output}`);
  }
}

// The node's FluxOS runs as the fluxos unit (test-infra/systemd/fluxos.service), which
// systemd restarts whenever its process exits. A held node is one whose unit carries a
// runtime drop-in turning the restart off: its FluxOS stays down after it exits, as a
// machine does between a shutdown and its next boot, until releaseFluxos.
const FLUXOS_HOLD = '/run/systemd/system/fluxos.service.d/hold.conf';
// Written by the entrypoint on a node created held (createTestEnv fluxosHeldNodes):
// its FluxOS does not start at boot until FLUXOS_RELEASED exists.
const FLUXOS_BOOT_HOLD = '/etc/systemd/system/fluxos.service.d/held.conf';
const FLUXOS_RELEASED = '/var/lib/flux-harness/fluxos-released';

/**
 * The pid of the node's FluxOS process, or null while it is not running.
 * @returns {Promise<number|null>}
 */
export async function fluxosPid(container) {
  const pid = Number((await execInContainer(container, 'systemctl show -p MainPID --value fluxos')).stdout.trim());
  return pid > 0 ? pid : null;
}

async function holdFluxos(container) {
  const r = await execInContainer(container,
    `mkdir -p "$(dirname ${FLUXOS_HOLD})" && printf '[Service]\nRestart=no\n' > ${FLUXOS_HOLD} && systemctl daemon-reload`);
  if (r.exitCode !== 0) throw new Error(`holdFluxos: ${r.output}`);
}

/**
 * Restart the FluxOS process only - the `systemctl restart fluxos` case. Kills just
 * FluxOS; systemd starts it again. The inner dockerd and the running app containers
 * are NOT affected - they keep running while FluxOS's in-memory state (e.g.
 * controllerDesired) is wiped. This is distinct from restartNode (whole container ->
 * dockerd + containers restart) and restartDockerd (dockerd only). Confirms FluxOS
 * went DOWN and came back UP so the caller can't observe a false "already ready".
 */
export async function restartFluxos(container, { apiPort = 16127, readyTimeoutMs = 120000, interval = 500 } = {}) {
  // hard-kill only FluxOS (state wiped instantly)
  await execInContainer(container, 'systemctl kill --kill-whom=main -s KILL fluxos');
  const probe = `curl -sf -o /dev/null http://127.0.0.1:${apiPort}/flux/version`;
  const start = Date.now();
  let sawDown = false;
  while (Date.now() - start < readyTimeoutMs) {
    // an infra death voids the run - don't spend the budget proving it
    throwIfInfraDead();
    // eslint-disable-next-line no-await-in-loop
    const r = await execInContainer(container, probe);
    const up = r.exitCode === 0;
    if (!up) sawDown = true;
    if (sawDown && up) return;
    // eslint-disable-next-line no-await-in-loop
    await sleepUnlessInfraDead(interval);
  }
  throw new Error(`restartFluxos: FluxOS did not cycle down and back up within ${readyTimeoutMs}ms`);
}

// The node's api port in its userconfig.js, and whether it maps its ports through UPnP
// (`upnp`, which FluxOS reads as declared): a suite that gives a node an api port puts it
// behind a router, so a UPnP node unless it says otherwise. FluxOS takes them at its next
// start: restartFluxos with the same apiPort brings it up there. The forward that stands in
// for the node's syncthing on apiport+2 moves now.
export async function setNodeApiPort(container, apiPort, { upnp = true } = {}) {
  const file = '/flux/config/userconfig.js';
  const env = '/etc/fluxos-harness.env';
  const port = Number(apiPort);
  const r = await execInContainer(container, `sed -i -E 's/^( *apiport:).*,$/\\1 ${port},/' ${file} && grep -q 'apiport: ${port},' ${file}`
    + ` && sed -i -E '/^ *upnp:/d' ${file} && sed -i -E 's/^( *)(apiport:.*,)$/\\1\\2\\n\\1upnp: ${upnp},/' ${file} && grep -q 'upnp: ${upnp},' ${file}`
    + ` && sed -i -E 's/^FLUX_API_PORT=.*$/FLUX_API_PORT="${port}"/' ${env} && grep -q '^FLUX_API_PORT="${port}"$' ${env}`
    + ' && { ! systemctl is-active -q syncthing-forward || systemctl restart syncthing-forward; }');
  if (r.exitCode !== 0) throw new Error(`setNodeApiPort: could not set apiport ${apiPort} and upnp ${upnp}: ${r.output}`);
}

// Whether an app container runs the image a reference names, as the node's docker
// sees it: the classic image store gives the container the image's config digest,
// the containerd store the platform manifest it was created from, and an image
// pulled by that manifest's digest has the manifest as its id.
export async function containerRunsImage(container, appName, componentName, reference) {
  const containerName = appContainerName(appName, componentName);
  const ran = await execInContainer(container,
    `docker inspect --format '{{.Image}} {{if .ImageManifestDescriptor}}{{.ImageManifestDescriptor.Digest}}{{end}}' ${containerName}`,
  );
  if (ran.exitCode !== 0) throw new Error(`containerRunsImage: ${containerName}: ${ran.output}`);
  const [imageId, platformManifest] = ran.stdout.trim().split(/\s+/);
  const named = await execInContainer(container, `docker image inspect --format '{{.Id}}' ${reference}`);
  if (named.exitCode !== 0) return false;
  const referenceId = named.stdout.trim();
  return referenceId === imageId || (platformManifest !== undefined && referenceId === platformManifest);
}

// A graceful system shutdown of one node's FluxOS, as systemd performs it: the
// shutdown marker FluxOS checks for is put in place, the process is sent
// SIGTERM, and this returns once it has exited. The marker is removed again
// after the exit, so the next FluxOS on this node boots as usual.
//
// `hold` keeps the node down after the exit, as a machine stays down between a
// shutdown and its next boot; releaseFluxos brings it back. `stopSyncthingAfter`
// stops the node's own syncthing the moment FluxOS exits, which is what the OS
// does next on an Arcane node - for a node booted with syncthing: 'binary'.
//
// @returns {Promise<{pid: number, exitedAt: number}>} the process that shut down,
//   and when this saw it gone (ms)
export async function shutdownFluxosGracefully(container, {
  hold = false, stopSyncthingAfter = false, exitTimeoutMs = 120000, interval = 250,
} = {}) {
  const pid = await fluxosPid(container);
  if (!pid) throw new Error('shutdownFluxosGracefully: FluxOS is not running');
  if (hold) await holdFluxos(container);
  await execInContainer(container, 'touch /run/nologin');
  if (stopSyncthingAfter) {
    // Inside the node, so the daemon stops within a poll of the exit rather than
    // a docker exec round trip later.
    const watcher = await execInContainer(container,
      `setsid sh -c 'while kill -0 ${pid} 2>/dev/null; do sleep 0.05; done; pkill -x syncthing' >/dev/null 2>&1 </dev/null &`);
    if (watcher.exitCode !== 0) throw new Error(`shutdownFluxosGracefully: could not arm the syncthing stop: ${watcher.output}`);
  }
  const signalled = await execInContainer(container, `kill -TERM ${pid}`);
  if (signalled.exitCode !== 0) throw new Error(`shutdownFluxosGracefully: could not signal ${pid}: ${signalled.output}`);
  const start = Date.now();
  let exitedAt = null;
  try {
    while (Date.now() - start < exitTimeoutMs) {
      throwIfInfraDead();
      // eslint-disable-next-line no-await-in-loop
      const alive = await execInContainer(container, `kill -0 ${pid} 2>/dev/null`);
      if (alive.exitCode !== 0) {
        exitedAt = Date.now();
        break;
      }
      // eslint-disable-next-line no-await-in-loop
      await sleepUnlessInfraDead(interval);
    }
    if (exitedAt === null) throw new Error(`shutdownFluxosGracefully: FluxOS ${pid} still running ${exitTimeoutMs}ms after SIGTERM`);
    // The daemon is down too before this returns: a syncthing still exiting holds
    // its lock, and one started now cannot take it.
    while (stopSyncthingAfter && Date.now() - start < exitTimeoutMs) {
      throwIfInfraDead();
      // eslint-disable-next-line no-await-in-loop
      const running = await execInContainer(container, 'pgrep -x syncthing >/dev/null');
      if (running.exitCode !== 0) return { pid, exitedAt };
      // eslint-disable-next-line no-await-in-loop
      await sleepUnlessInfraDead(interval);
    }
    if (stopSyncthingAfter) throw new Error(`shutdownFluxosGracefully: syncthing still running ${exitTimeoutMs}ms after SIGTERM to FluxOS`);
    return { pid, exitedAt };
  } finally {
    await execInContainer(container, 'rm -f /run/nologin');
  }
}

// Start the FluxOS of a held node - one held down by a hold option, or created
// held - and wait for its API to answer.
export async function releaseFluxos(container, { apiPort = 16127, readyTimeoutMs = 120000, interval = 500 } = {}) {
  const released = await execInContainer(container,
    `mkdir -p "$(dirname ${FLUXOS_RELEASED})" && touch ${FLUXOS_RELEASED} && rm -f ${FLUXOS_HOLD} ${FLUXOS_BOOT_HOLD} && systemctl daemon-reload && systemctl reset-failed fluxos; systemctl start fluxos`);
  if (released.exitCode !== 0) throw new Error(`releaseFluxos: ${released.output}`);
  const probe = `curl -sf -o /dev/null http://127.0.0.1:${apiPort}/flux/version`;
  const start = Date.now();
  while (Date.now() - start < readyTimeoutMs) {
    throwIfInfraDead();
    // eslint-disable-next-line no-await-in-loop
    if ((await execInContainer(container, probe)).exitCode === 0) return;
    // eslint-disable-next-line no-await-in-loop
    await sleepUnlessInfraDead(interval);
  }
  throw new Error(`releaseFluxos: FluxOS did not answer within ${readyTimeoutMs}ms`);
}

// Drop every packet between this node and each peer on one port, TCP and UDP,
// in both directions and whichever side dialled - a link that is up but carries
// nothing for that service. The syncthing port is apiport+2, and syncthing
// listens on it for both TCP and QUIC.
function trafficRules(peerIp, port) {
  return ['tcp', 'udp'].flatMap((proto) => [
    `INPUT -p ${proto} -s ${peerIp} --dport ${port} -j DROP`,
    `INPUT -p ${proto} -s ${peerIp} --sport ${port} -j DROP`,
    `OUTPUT -p ${proto} -d ${peerIp} --dport ${port} -j DROP`,
    `OUTPUT -p ${proto} -d ${peerIp} --sport ${port} -j DROP`,
  ]);
}

// Slows the traffic a node receives from an address to `rateKbit`: packets
// over the rate are dropped on arrival, and TCP backs off to it. For a transfer
// that must still be running when a suite acts on it. One shaping per node;
// clearTrafficShaping undoes it.
export async function shapeTraffic(container, { from, rateKbit, iface = 'eth0' }) {
  const r = await execInContainer(container, `tc qdisc add dev ${iface} handle ffff: ingress && `
    + `tc filter add dev ${iface} parent ffff: protocol ip prio 1 u32 match ip src ${from}/32 `
    + `police rate ${rateKbit}kbit burst 32k drop flowid :1`);
  if (r.exitCode !== 0) throw new Error(`shapeTraffic: could not shape ${from} on ${iface}: ${r.output}`);
}

// Undo shapeTraffic. Tolerates a node with nothing shaped.
export async function clearTrafficShaping(container, { iface = 'eth0' } = {}) {
  await execInContainer(container, `tc qdisc del dev ${iface} ingress 2>/dev/null; true`);
}

export async function blockTraffic(container, peerIps, port) {
  for (const peerIp of peerIps) {
    for (const rule of trafficRules(peerIp, port)) {
      // eslint-disable-next-line no-await-in-loop
      const r = await execInContainer(container, `iptables -I ${rule}`);
      if (r.exitCode !== 0) throw new Error(`blockTraffic: could not add '${rule}': ${r.output}`);
    }
  }
  return peerIps;
}

// Undo blockTraffic. Tolerates a rule that is already gone.
export async function unblockTraffic(container, peerIps, port) {
  for (const peerIp of peerIps) {
    for (const rule of trafficRules(peerIp, port)) {
      // eslint-disable-next-line no-await-in-loop
      await execInContainer(container, `iptables -D ${rule}`);
    }
  }
}

// The IP the node's userconfig.js names as its own.
export async function configuredIpOf(container) {
  const r = await execInContainer(container, `node -p "require('/flux/config/userconfig.js').initial.ipaddress"`);
  if (r.exitCode !== 0) throw new Error(`configuredIpOf: could not read userconfig.js: ${r.output}`);
  return r.stdout.trim();
}

// Signals one node's FluxOS and returns once the process has exited. `hold`
// keeps the node down afterwards, as a machine stays down until its next boot;
// releaseFluxos brings it back.
export async function signalFluxos(container, signal, { hold = false, exitTimeoutMs = 30000, interval = 250 } = {}) {
  const pid = await fluxosPid(container);
  if (!pid) throw new Error(`signalFluxos: FluxOS is not running to receive SIG${signal}`);
  if (hold) await holdFluxos(container);
  const signalled = await execInContainer(container, `kill -${signal} ${pid}`);
  if (signalled.exitCode !== 0) throw new Error(`signalFluxos: could not send SIG${signal} to ${pid}: ${signalled.output}`);
  const start = Date.now();
  while (Date.now() - start < exitTimeoutMs) {
    throwIfInfraDead();
    // eslint-disable-next-line no-await-in-loop
    if ((await execInContainer(container, `kill -0 ${pid} 2>/dev/null`)).exitCode !== 0) return { pid };
    // eslint-disable-next-line no-await-in-loop
    await sleepUnlessInfraDead(interval);
  }
  throw new Error(`signalFluxos: FluxOS ${pid} still running ${exitTimeoutMs}ms after SIG${signal}`);
}

// A crash of one node's FluxOS: the process is killed outright, with no
// shutdown handling at all. `hold` keeps the node down afterwards, as a machine
// that lost power stays down; releaseFluxos brings it back.
const NODE_CONFIG = '/flux/ZelBack/config/local.js';
const NODE_CONFIG_BEFORE_PATCH = `${NODE_CONFIG}.before-start-patch`;

/**
 * Merges `patch` into the node's config for FluxOS's next start: written while FluxOS is
 * held stopped (crashFluxos with hold), read at its start. Plain objects merge, anything
 * else replaces. restoreStartConfig puts the config back.
 * @param {object} container
 * @param {object} patch e.g. { testCheckpointsHeldAtStart: [...], system: { bootDeadlineMs } }
 */
export async function patchConfigAtNextStart(container, patch) {
  const r = await execInContainer(container, `cp -p ${NODE_CONFIG} ${NODE_CONFIG_BEFORE_PATCH} && node -e '
    const fs = require("fs");
    const isPlain = (v) => v && typeof v === "object" && !Array.isArray(v);
    const merge = (a, b) => {
      const out = { ...a };
      for (const [k, v] of Object.entries(b)) out[k] = isPlain(v) && isPlain(a[k]) ? merge(a[k], v) : v;
      return out;
    };
    const config = merge(require("${NODE_CONFIG}"), ${JSON.stringify(patch)});
    fs.writeFileSync("${NODE_CONFIG}", \`module.exports = \${JSON.stringify(config, null, 2)};\n\`);
  '`);
  if (r.exitCode !== 0) throw new Error(`patchConfigAtNextStart: ${r.output}`);
}

/**
 * Puts back the config patchConfigAtNextStart changed; it takes effect at FluxOS's next
 * start. Nothing to do when it changed nothing.
 * @param {object} container
 */
export async function restoreStartConfig(container) {
  await execInContainer(container, `test -f ${NODE_CONFIG_BEFORE_PATCH} && mv ${NODE_CONFIG_BEFORE_PATCH} ${NODE_CONFIG}; true`);
}

export async function crashFluxos(container, options = {}) {
  return signalFluxos(container, 'KILL', options);
}

// A command as a legacy node's operator runs pm2: as their account, against their pm2
// home (test-infra/systemd/pm2-fluxuser.service).
export const AS_PM2_OPERATOR = 'runuser -u fluxuser -- env PM2_HOME=/home/fluxuser/.pm2';
const PM2 = `${AS_PM2_OPERATOR} pm2`;

// The kill timeout of FluxOS's pm2 registration on a legacy node whose FluxOS
// pm2 runs (createTestEnv pm2Nodes), as the daemon holds it and as `pm2 save`
// stored it for the next boot. null where pm2 has none, which is its default.
//
// @returns {Promise<{live: number|null, saved: number|null, restarts: number}>}
export async function pm2Registration(container) {
  const jlist = await execInContainer(container, `${PM2} jlist`);
  if (jlist.exitCode !== 0) throw new Error(`pm2Registration: pm2 jlist failed: ${jlist.output}`);
  const live = JSON.parse(jlist.stdout.trim()).find((p) => p.name === 'flux');
  if (!live) throw new Error('pm2Registration: pm2 lists no process named flux');
  const dump = await execInContainer(container, 'cat /home/fluxuser/.pm2/dump.pm2 2>/dev/null || echo "[]"');
  const saved = JSON.parse(dump.stdout.trim()).find((p) => p.name === 'flux');
  return {
    live: live.pm2_env.kill_timeout ?? null,
    saved: saved?.kill_timeout ?? null,
    restarts: live.pm2_env.restart_time,
  };
}

// A system shutdown of a legacy node whose FluxOS pm2 runs (createTestEnv
// pm2Nodes): the shutdown marker FluxOS checks for is put in place and pm2
// stops FluxOS, as the OS stops pm2 on its way down. pm2 returns once FluxOS
// has exited or its kill timeout has run out, whichever is first.
// `stopSyncthingAfter` then stops the node's syncthing, as the rest of the
// shutdown does: FluxOS started it outside pm2's process tree, so pm2 leaves it.
//
// @returns {Promise<{stopMs: number}>} how long pm2 took to report FluxOS stopped
export async function shutdownFluxosUnderPm2(container, { stopSyncthingAfter = false } = {}) {
  await execInContainer(container, 'touch /run/nologin');
  try {
    const started = Date.now();
    const stopped = await execInContainer(container, `${PM2} stop flux`);
    const stopMs = Date.now() - started;
    if (stopped.exitCode !== 0) throw new Error(`shutdownFluxosUnderPm2: pm2 stop failed: ${stopped.output}`);
    if (stopSyncthingAfter) await execInContainer(container, 'pkill -KILL -x syncthing; true');
    return { stopMs };
  } finally {
    await execInContainer(container, 'rm -f /run/nologin');
  }
}

// Start FluxOS again through pm2 on a node shut down by shutdownFluxosUnderPm2,
// and wait for its API to answer.
export async function startFluxosUnderPm2(container, { apiPort = 16127, readyTimeoutMs = 180000, interval = 1000 } = {}) {
  const started = await execInContainer(container, `${PM2} start flux`);
  if (started.exitCode !== 0) throw new Error(`startFluxosUnderPm2: pm2 start failed: ${started.output}`);
  const probe = `curl -sf -o /dev/null http://127.0.0.1:${apiPort}/flux/version`;
  const start = Date.now();
  while (Date.now() - start < readyTimeoutMs) {
    throwIfInfraDead();
    // eslint-disable-next-line no-await-in-loop
    if ((await execInContainer(container, probe)).exitCode === 0) return;
    // eslint-disable-next-line no-await-in-loop
    await sleepUnlessInfraDead(interval);
  }
  throw new Error(`startFluxosUnderPm2: FluxOS did not answer within ${readyTimeoutMs}ms`);
}
