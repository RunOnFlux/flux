import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { authenticate, signBtcMessage } from '../auth.js';
import { appOwnerKey } from './keys.js';
import { buildEnterpriseBlob } from './enterprise-helper.js';
import { REGISTRY_FAULTS_HOST, REGISTRY_REPO_HOST } from './subnet-config.js';
import { assignPorts } from './port-allocator.js';
import * as daemon from './daemon-control.js';
import { waitFor } from './wait.js';
import { harnessNow } from './harness-clock.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const defaultSpec = {
  version: 8,
  name: 'e2eTestApp',
  description: 'E2E test application for lifecycle testing',
  owner: null,
  compose: [
    {
      name: 'e2eTestApp',
      description: 'default pause test container',
      // the harness registry, NEVER a bare Docker Hub reference: registration
      // verifies the repotag against the registry it names, and a hub repotag
      // makes the suite depend on live internet + hub rate limits (429s broke
      // suites 07/08/09 in the 2026-07-02 gate). The env registry is seeded
      // with this image at bootstrap (test-env.js).
      repotag: `${REGISTRY_REPO_HOST}/e2e-pause:v1`,
      ports: [],
      domains: [''],
      environmentParameters: [],
      commands: [],
      containerPorts: [80],
      containerData: '/tmp',
      cpu: 0.1,
      ram: 100,
      hdd: 1,
      repoauth: '',
    },
  ],
  instances: 3,
  contacts: [],
  geolocation: [],
  expire: 22000,
  nodes: [],
  staticip: false,
  enterprise: '',
};

// Every repotag must name the harness registry, directly or under
// REGISTRY_FAULTS_HOST: anything else is verified or
// pulled over live internet, silently coupling the suite to Docker Hub uptime
// and rate limits (429s failed suites 07/08/09 in the 2026-07-02 gate). A test
// that deliberately needs an external/unreachable repotag opts out explicitly.
export function assertHermeticRepotags(spec, allowExternalRepotag) {
  if (allowExternalRepotag) return;
  for (const comp of spec.compose || []) {
    if (comp.repotag && ![REGISTRY_REPO_HOST, REGISTRY_FAULTS_HOST].some((host) => comp.repotag.startsWith(`${host}/`))) {
      throw new Error(`spec repotag leaves the harness: ${comp.repotag} - push to the env registry (${REGISTRY_REPO_HOST}/...) or pass allowExternalRepotag: true for an external-by-design test`);
    }
  }
}

export function buildAppSpec({
  enterprise = false, allowExternalRepotag = false, allowPortReuse = false, ownerKey = appOwnerKey(), ...overrides
} = {}) {
  const spec = { ...defaultSpec, owner: ownerKey.zelid, ...overrides };
  assertHermeticRepotags(spec, allowExternalRepotag);

  // Copied, never referenced. `{ ...defaultSpec }` is shallow, so spec.compose IS
  // defaultSpec.compose - and assignPorts writes the allocated port into the
  // component it is given. Without this the first build in a process stamps a port
  // into the module-level default, and the second reads it back as a hand-picked
  // port inside the allocator's own range and throws. A caller's array is copied
  // for the same reason: nothing reads a port back out of what it passed in, and a
  // builder that writes into its caller's input is the same defect waiting for the
  // first suite that reuses one.
  spec.compose = (overrides.compose ?? defaultSpec.compose).map((c) => ({ ...c }));

  // Registered rather than seeded, but a port is a port: an app here and a
  // seeded app in the same suite would otherwise be drawing from two spaces
  // that nothing keeps apart. Before the blob, because an enterprise spec's
  // compose is emptied into it - and before registerApp signs, which is the
  // next thing that happens to this object. The allocation is stable per app
  // name, so a suite that builds the same app twice to update it does not
  // hand itself a port change it never asked for.
  if (spec.compose?.length) assignPorts(spec.compose, spec.name, { allowPortReuse });

  if (enterprise) {
    spec.enterprise = buildEnterpriseBlob(spec.compose, spec.contacts);
    spec.compose = [];
    spec.contacts = [];
  }

  // specificationFormatter outputs datacenter before enterprise.
  // Since datacenter isn't in defaultSpec, the spread puts it after
  // enterprise. Reorder to match the formatter's field ordering so
  // JSON.stringify produces the same string for signature verification.
  if (spec.datacenter !== undefined) {
    const { enterprise: ent, datacenter, ...rest } = spec;
    return { ...rest, datacenter, enterprise: ent };
  }

  return spec;
}

// Signed by the owner's key: the app owner unless the spec names another.
export async function signAppSpec(spec, type = 'fluxappregister', ownerKey = appOwnerKey()) {
  const timestamp = harnessNow();
  const version = 1;
  const payload = type + version + JSON.stringify(spec) + timestamp;
  const signature = await signBtcMessage(payload, ownerKey.privkey);
  return { type, version, appSpecification: spec, timestamp, signature };
}

// A temporary app message as a peer relays it: the specification exactly as
// given, signed by the owner's key and hashed over the fields a node hashes.
export async function buildAppMessage(spec, type = 'fluxappregister', ownerKey = appOwnerKey()) {
  const signed = await signAppSpec(spec, type, ownerKey);
  const {
    version, appSpecification, timestamp, signature,
  } = signed;
  const hash = hashOfSigned(signed);
  return {
    type, version, appSpecifications: appSpecification, hash, timestamp, signature,
  };
}

// The hash a node gives a signed app message: over the fields it hashes.
export function hashOfSigned({
  type, version, appSpecification, timestamp, signature,
}) {
  return createHash('sha256')
    .update(type + version + JSON.stringify(appSpecification) + timestamp + signature)
    .digest('hex');
}

// The endpoint follows the message type, because they are two different
// handlers: appregister refuses a name that already exists, appupdate refuses
// one that does not. Sending an update to appregister is answered with "Flux App
// already registered", which reads like a harness fault rather than the wrong
// door.
function endpointForType(type) {
  return type === 'fluxappupdate' || type === 'zelappupdate' ? 'appupdate' : 'appregister';
}

// `headers` are sent with the submission: a suite whose node trusts the runner as
// a balancer names the client it registers for with `x-forwarded-for`.
// `signed` submits a message already signed (signAppSpec), whose hash the suite knows before it
// reaches any node.
export async function registerApp(nodeUrl, adminKeypair, spec, type = 'fluxappregister', { ownerKey, headers = {}, signed: presigned = null } = {}) {
  const auth = await authenticate(nodeUrl, adminKeypair);
  const signed = presigned ?? await signAppSpec(spec, type, ownerKey);

  const res = await fetch(`${nodeUrl}/apps/${endpointForType(type)}`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'text/plain', zelidauth: auth.zelidauth },
    body: JSON.stringify(signed),
  });
  const data = await res.json();
  return { ...data, auth };
}

export async function registerAndConfirm(nodeUrl, adminKeypair, spec, nodes, {
  type = 'fluxappregister',
  propagationTimeoutMs = 30000,
  explorerTimeoutMs = 120000,
} = {}) {
  const regResult = await registerApp(nodeUrl, adminKeypair, spec, type);
  if (regResult.status !== 'success') return regResult;

  const appHash = regResult.data;

  let tempCount = 0;
  await waitFor(async () => {
    tempCount = 0;
    for (const node of nodes) {
      try {
        const res = await node.getTempMessages(appHash);
        if (res.status === 'success' && res.data?.length > 0) tempCount++;
      } catch { /* */ }
    }
    return tempCount === nodes.length;
  }, { timeout: propagationTimeoutMs, interval: 2000, label: `temp message propagation to ${nodes.length} nodes` });

  const queueResult = await daemon.queueAppTx(appHash);
  const targetHeight = queueResult.nextBlockHeight + 2;

  await waitFor(async () => {
    const state = await daemon.getState();
    return state.currentHeight >= targetHeight;
  }, { timeout: explorerTimeoutMs, interval: 2000, label: `daemon height >= ${targetHeight}` });

  await waitFor(async () => {
    const res = await nodes[0].isExplorerSynced();
    return res.status === 'success' && res.data === true;
  }, { timeout: explorerTimeoutMs, interval: 2000, label: 'explorer synced after block' });

  return {
    status: 'success',
    appHash,
    tempPropagation: { count: tempCount, total: nodes.length },
    targetHeight,
  };
}

// A spec change, confirmed on chain the same way a registration is. The node
// compares the hash it holds against the one the chain now carries, which is
// what the periodic reinstall pass acts on - so this is the only way to reach
// every path that answers an owner changing a running app.
//
// The spec must differ from the installed one somewhere, or the hash matches and
// nothing happens: the update is accepted and the node correctly does nothing
// with it.
export async function updateAndConfirm(nodeUrl, adminKeypair, spec, nodes, options = {}) {
  return registerAndConfirm(nodeUrl, adminKeypair, spec, nodes, { ...options, type: 'fluxappupdate' });
}

export async function checkPermanentSpec(nodes, appName) {
  let count = 0;
  for (const node of nodes) {
    try {
      const res = await node.getAppSpecs(appName);
      if (res.status === 'success' && res.data) count++;
    } catch { /* */ }
  }
  return { count, total: nodes.length };
}
