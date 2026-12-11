import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildEnterpriseBlob } from './enterprise-helper.js';
import { signBtcMessage } from '../auth.js';
import { appOwnerKey } from './keys.js';
import { REGISTRY_REPO_HOST } from './subnet-config.js';
import { assertHermeticRepotags } from './app-helper.js';
import { allocatePortFor, assignPorts } from './port-allocator.js';
import { admittingSignature, currentTagHeight, freshClientTag } from './unpaid-messages.js';
import chainStart from './chain-start.cjs';
import { harnessNow } from './harness-clock.js';

const { DEFAULT_INITIAL_HEIGHT } = chainStart;

const HERE = dirname(fileURLToPath(import.meta.url));
const deterministicList = JSON.parse(
  readFileSync(join(HERE, '..', '..', 'fixtures', 'deterministic-list.json'), 'utf-8'),
);

/**
 * A node's collateral outpoint, in the form a spec's `nodes` array uses.
 *
 * The other half of how a pin can name a node. It reads from the same fixture the daemon
 * stub answers getfluxnodestatus from, so the value a suite pins with is the value the node
 * will report for itself - restating it in a suite is how a pin silently matches nobody.
 * @param {number} index Node index, 0-based, as env.clients is indexed.
 * @returns {string} `<txhash>:<outidx>`
 */
export function nodeOutpoint(index) {
  const node = deterministicList[index];
  if (!node) throw new Error(`nodeOutpoint: no node at index ${index}`);
  return `${node.txhash}:${node.outidx}`;
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function fakeTxid() {
  return randomBytes(32).toString('hex');
}

export async function buildSeedableApp({
  name,
  compose = null,
  // Seeded RELATIVE TO THE CHAIN THIS SUITE IS ON, never to a literal. An app is
  // seeded `expire` blocks before it expires, so a height pinned to some older
  // chain start seeds an app that is already long expired at the fleet's first
  // block: the spawner filters it out of every candidate list and
  // expireGlobalApplications deletes it outright.
  //
  // Pass `env` and it follows that suite's chain, including one that opted out
  // via createTestEnv({ initialHeight }) - which is the whole reason that
  // parameter exists, and the reason a bare constant here would go stale again
  // the first time somebody uses it.
  env = null,
  height = (env?.initialHeight ?? DEFAULT_INITIAL_HEIGHT) + 10,
  instances = 3,
  // The key that registers the app: it signs the registration, and its zelid is
  // the owner unless `owner` names another. An app whose owner must sign in -
  // to stop, start or redeploy it - is registered by that owner's key.
  ownerKey = appOwnerKey(),
  owner = null,
  staticip = false,
  enterprise = '',
  expire = 22000,
  allowExternalRepotag = false,
  // Two apps in a suite wanting one port is refused here by default. A suite
  // for which the collision IS the subject - 98 - says so.
  allowPortReuse = false,
  // Pin the app to named nodes. An entry names a node EITHER by socket address
  // ('25.192.0.10:16127') or by collateral outpoint ('<txhash>:<outidx>') - both
  // are live on the network, and nodeOutpoint() below builds the second form.
  //
  // Set HERE and nowhere else: the signature and the hash are taken over
  // JSON.stringify(spec) a few lines down, so a suite that pins an app by
  // writing to the returned spec gets a specification whose hash belongs to a
  // different one. Nothing rejects that - the node simply decides the app is
  // obsolete and reinstalls it forever.
  nodes = [],
  // The owner's geolocation, in the spec's own vocabulary ('acEU_DE',
  // 'a!cEU_FR'). Set here for the same reason as `nodes`: it is signed.
  geolocation = [],
  // The app's description: signed, and where an app asks for some behaviours (`quorum:true`,
  // `geolocationMode:keep`).
  description = null,
}) {
  const appOwner = owner ?? ownerKey.zelid;

  const spec = {
    version: 8,
    name,
    description: description ?? `Seeded test app ${name}`,
    owner: appOwner,
    compose: compose ?? [{
      name,
      description: 'seeded component',
      // harness registry, never bare Docker Hub: hub repotags make installs
      // pull over live internet (rate-limit flakes); the env registry is
      // seeded with this image at bootstrap (test-env.js)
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
    }],
    instances,
    contacts: [],
    geolocation,
    expire,
    nodes,
    staticip,
    enterprise,
  };

  // Components copied before anything is written into them: assignPorts sets the
  // allocated port on the component it is given, and a caller that reuses the array
  // it passed in would get a port stamped into its own object.
  spec.compose = spec.compose.map((component) => ({ ...component }));

  // Before the signature and the hash, never after: both are taken over
  // JSON.stringify(spec), so a port added later leaves the app carrying a hash
  // of a specification that no longer exists. An enterprise app has an empty
  // compose here - its components are already inside the blob, ported by
  // buildSeedableEnterpriseApp before it encrypted them.
  if (spec.compose.length) assignPorts(spec.compose, name, { allowPortReuse });

  const type = 'fluxappregister';
  const version = 1;
  const timestamp = harnessNow();
  const payload = type + version + JSON.stringify(spec) + timestamp;
  const signature = await signBtcMessage(payload, ownerKey.privkey);

  const messageContent = type + version + JSON.stringify(spec) + timestamp + signature;
  const hash = sha256(messageContent);
  const txid = fakeTxid();

  const permanentMessage = {
    type,
    version,
    appSpecifications: spec,
    hash,
    timestamp,
    signature,
    txid,
    height,
    valueSat: 200000000,
  };

  const hashEntry = {
    hash,
    txid,
    height,
    value: 200000000,
    message: true,
    messageNotFound: false,
    createdAt: new Date(),
  };

  assertHermeticRepotags(spec, allowExternalRepotag);
  const specWithMeta = { ...spec, hash, height };

  return { spec: specWithMeta, permanentMessage, hashEntry, hash, txid };
}

/**
 * Temp messages as a peer stores them: unpaid registrations, signed by their owner, which a
 * node checks in full, each admitted by the node whose key is `admittedBy` under a client
 * tag of its own at the current tag height, with that node's signature over the message as
 * it admitted it. Ports are shared, as nothing installs them.
 * @param {number} count
 * @param {number} ttlMs How long they are held.
 * @param {{admittedBy: {pubkey: string, privkey: string}}} options A listed node's key.
 * @returns {Promise<object[]>} Rows for dbClient.seedTempMessages.
 */
export async function buildTempMessages(count, ttlMs, { admittedBy }) {
  const stamp = Date.now();
  const clientTagHeight = await currentTagHeight();
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const { permanentMessage } = await buildSeedableApp({ name: `e2etemp${i}x${stamp}`, allowPortReuse: true });
    const receivedAt = new Date();
    const {
      type, version, appSpecifications, hash, timestamp, signature,
    } = permanentMessage;
    // The fields, in the order, its admitting node signs.
    const admitted = {
      type, version, appSpecifications, hash, timestamp, signature, arcaneSender: true, clientTag: freshClientTag(), clientTagHeight,
    };
    // eslint-disable-next-line no-await-in-loop
    const origin = await admittingSignature(admitted, admittedBy);
    rows.push({
      ...admitted, receivedAt, expireAt: new Date(receivedAt.getTime() + ttlMs), origin, originKey: admittedBy.pubkey,
    });
  }
  return rows;
}

/**
 * The same app, one specification later.
 *
 * An owner changing a running app is most of what owners do, and until this
 * existed the harness could create an app and destroy one but never change one -
 * so every path that answers a spec change (the periodic reinstall pass, the
 * change detector that decides soft against hard, the strip list that decides
 * what counts as a change at all) had no fleet coverage.
 *
 * The node decides an app is obsolete by comparing the hash it installed against
 * the hash the global specification now carries, so `mutate` has to change
 * something: an update that leaves the spec identical is signed over the same
 * bytes, hashes the same, and the node is right to do nothing with it.
 *
 * Ports are NOT reassigned. They were allocated for this app when it was first
 * built and are already stamped into the components being copied; re-running the
 * allocator would either hand out a second port or trip its own reuse guard.
 *
 * @param {object} app - what buildSeedableApp returned
 * @param {(spec: object) => void} mutate - changes the copy in place
 * @param {{height?: number, signer?: object, timestamp?: number}} opts - the block the update lands
 *   on, the key that signs it (the app owner's by default), and when it is signed (ms, now by default)
 * @returns {Promise<object>} the same shape buildSeedableApp returns
 */
export async function buildSeedableUpdate(app, mutate, {
  height = null, signer = appOwnerKey(), timestamp = harnessNow(),
} = {}) {
  const ownerKey = signer;

  // hash and height are what the seeding added; the signature and the hash below
  // are taken over the specification alone, exactly as registration took them.
  const previousHeight = app.spec.height;
  const bare = JSON.parse(JSON.stringify(app.spec));
  delete bare.hash;
  delete bare.height;
  // Present if this fixture has already been seeded into mongo, and it belongs
  // to that row rather than to the specification the owner signed.
  delete bare._id;
  const before = JSON.stringify(bare);

  const spec = JSON.parse(before);
  // a version 3 specification has no compose
  if (spec.compose) spec.compose = spec.compose.map((component) => ({ ...component }));
  mutate(spec);
  // A component the update adds takes its host ports here, as the app's own took
  // theirs when it was built: no node accepts a specification with fewer ports than
  // container ports, and one delivered with them has no container that can be made.
  let added = bare.compose?.length ?? 0;
  (spec.compose ?? []).forEach((component) => {
    if (!component.containerPorts?.length || component.ports?.length) return;
    component.ports = component.containerPorts.map(() => {
      added += 1;
      return allocatePortFor(spec.name, added - 1);
    });
  });

  if (JSON.stringify(spec) === before) {
    throw new Error(`buildSeedableUpdate: mutate left ${spec.name} unchanged, so its hash is unchanged and the node has nothing to notice`);
  }
  // Delivery seeds the message past the node's validation, and a container port with no host
  // port fails the container's creation: a replaced component keeps the ports it was given.
  (spec.compose ?? []).forEach((component) => {
    if ((component.containerPorts ?? []).length > (component.ports ?? []).length) {
      throw new Error(`buildSeedableUpdate: component ${component.name} of ${spec.name} has ${component.containerPorts.length} container ports for ${component.ports?.length ?? 0} ports`);
    }
  });

  const type = 'fluxappupdate';
  const version = 1;
  const payload = type + version + JSON.stringify(spec) + timestamp;
  const signature = await signBtcMessage(payload, ownerKey.privkey);

  const hash = sha256(type + version + JSON.stringify(spec) + timestamp + signature);
  const txid = fakeTxid();
  const at = height ?? previousHeight + 1;

  return {
    spec: { ...spec, hash, height: at },
    permanentMessage: {
      type, version, appSpecifications: spec, hash, timestamp, signature, txid, height: at, valueSat: 200000000,
    },
    hashEntry: {
      hash, txid, height: at, value: 200000000, message: true, messageNotFound: false, createdAt: new Date(),
    },
    hash,
    txid,
  };
}

/**
 * A seedable LEGACY app - version <= 3, which has no compose array at all: the
 * one component's fields sit flat on the specification itself.
 *
 * That shape is why a restore of such an app used to throw before it did
 * anything: the code reached for `.compose` and found nothing. `seed-helper`
 * builds v8 everywhere else, so nothing in the harness could produce an app that
 * takes the legacy branch.
 *
 * The field list is what appValidator demands of version <= 3, including two
 * details that are easy to get wrong: `ports` and `containerPorts` are arrays of
 * STRINGS rather than numbers, and the environment array is spelled
 * `enviromentParameters` - the historical misspelling that dockerService still
 * reads as a fallback.
 *
 * @param {object} opts - name, containerData and the usual overrides
 * @returns {Promise<object>} the same shape buildSeedableApp returns
 */
export async function buildSeedableLegacyApp({
  name,
  version = 3,
  containerData = '/appdata',
  // Chain-relative, same as buildSeedableApp above and for the same reason its
  // comment gives: a literal height seeds an app already expired on any suite
  // whose chain starts later, and assertAliveOnThisChain refuses it.
  env = null,
  height = (env?.initialHeight ?? DEFAULT_INITIAL_HEIGHT) + 10,
  // below version 8 a specification asks for at least 3, as every one on the chain does
  instances = 3,
  owner = null,
  expire = 22000,
  allowExternalRepotag = false,
}) {
  const ownerKey = appOwnerKey();
  const appOwner = owner ?? ownerKey.zelid;

  const spec = {
    version,
    name,
    description: `Seeded legacy test app ${name}`,
    owner: appOwner,
    repotag: `${REGISTRY_REPO_HOST}/${name}:v1`,
    // A v3 spec spells its ports as STRINGS, so this is the one builder that
    // has to ask the allocator for a number rather than leave the field absent
    // for buildSeedableApp to fill in - it builds its own spec.
    ports: [String(allocatePortFor(name))],
    domains: [''],
    enviromentParameters: [],
    commands: [],
    containerPorts: ['80'],
    containerData,
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    // every version 3 specification on the chain carries it, as false
    tiered: false,
    instances,
    expire,
  };

  const type = 'fluxappregister';
  const messageVersion = 1;
  const timestamp = harnessNow();
  const payload = type + messageVersion + JSON.stringify(spec) + timestamp;
  const signature = await signBtcMessage(payload, ownerKey.privkey);

  const messageContent = type + messageVersion + JSON.stringify(spec) + timestamp + signature;
  const hash = sha256(messageContent);
  const txid = fakeTxid();

  const permanentMessage = {
    type,
    version: messageVersion,
    appSpecifications: spec,
    hash,
    timestamp,
    signature,
    txid,
    height,
    valueSat: 200000000,
  };

  const hashEntry = {
    hash,
    txid,
    height,
    value: 200000000,
    message: true,
    messageNotFound: false,
    createdAt: new Date(),
  };

  assertHermeticRepotags(spec, allowExternalRepotag);
  return { spec: { ...spec, hash, height }, permanentMessage, hashEntry, hash, txid };
}

/**
 * A seedable app whose primary component carries a syncthing containerData flag
 * (`g:` masterSlave gateway, `r:` receive-only, `s:` shared). Drive its sync
 * state with framework/syncthing-control and its election with framework/fdm-control.
 * Pass `sibling: true` to add a plain (non-synced) component so a test can prove
 * the decider only acts on the g:/r: component and leaves siblings running.
 *
 * `extraMounts` appends mount segments after the primary, which is the only way to
 * build the forms that put something of FluxOS's OWN on the volume: `f:` is touched
 * as a zero-length file so docker cannot create a directory in its place, `m:` and
 * `ml:` are mkdir'd. Every one of them lands inside the syncthing folder, so a suite
 * that never uses them is testing sync against a volume real apps do not have -
 * which is how a cold start could deadlock on every `g:`+`f:` app on the network
 * while the suite written for exactly that standoff stayed green.
 *
 * `enterprise: true` stores the same components the way every enterprise app is
 * stored - compose empty, the components in the encrypted blob - so a suite can
 * prove a rule that reads the components holds for both storage shapes.
 */
export async function buildSeedableSyncthingApp({
  name,
  mode = 'g',
  repotag = `${REGISTRY_REPO_HOST}/${name}:v1`,
  containerPorts = [80],
  sibling = false,
  extraMounts = [],
  enterprise = false,
  ...rest
}) {
  const compose = [{
    name,
    description: `${mode}: sync component`,
    repotag,
    ports: [],
    domains: [''],
    environmentParameters: [],
    commands: [],
    containerPorts,
    containerData: [`${mode}:/appdata`, ...extraMounts].join('|'),
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    repoauth: '',
  }];

  if (sibling) {
    compose.push({
      name: `${name}sib`,
      description: 'plain sibling component',
      repotag,
      ports: [],
      domains: [''],
      environmentParameters: [],
      commands: [],
      containerPorts,
      containerData: '/sibdata',
      cpu: 0.1,
      ram: 100,
      hdd: 1,
      repoauth: '',
    });
  }

  if (enterprise) return buildSeedableEnterpriseApp({ name, compose, ...rest });
  return buildSeedableApp({ name, compose, ...rest });
}

/**
 * A seedable app backed by the configurable test-app image (see
 * test-infra/test-app). Exit behaviour is driven by env vars passed through the
 * spec's environmentParameters: EXIT_CODE (status on signal/timed exit) and
 * optional EXIT_AFTER_S (self-exit after N seconds). Push the image first with
 * registry-helper.pushTestApp(name).
 */
export async function buildSeedableTestApp({
  name, exitCode = 0, exitAfterS = null, exitAfterMs = null, logEveryMs = null, ports = [], ...rest
}) {
  const environmentParameters = [`EXIT_CODE=${exitCode}`];
  if (exitAfterS != null) environmentParameters.push(`EXIT_AFTER_S=${exitAfterS}`);
  // Sub-second, for an app that must never be observed running: the install's
  // own start still succeeds, so the node holds the app, but nothing that polls
  // docker afterwards can catch the process alive.
  if (exitAfterMs != null) environmentParameters.push(`EXIT_AFTER_MS=${exitAfterMs}`);
  // a line on this interval, which docker writes to its data root as it comes
  if (logEveryMs != null) environmentParameters.push(`LOG_EVERY_MS=${logEveryMs}`);

  const compose = [{
    name,
    description: 'configurable exit test container',
    repotag: `${REGISTRY_REPO_HOST}/${name}:v1`,
    // a host port the suite names, below the allocator's range; none, and one is allocated
    ports,
    domains: [''],
    environmentParameters,
    commands: [],
    containerPorts: [80],
    containerData: '/tmp',
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    repoauth: '',
  }];

  return buildSeedableApp({ name, compose, ...rest });
}

/**
 * A seedable app with a MIXED-mount component: a plain primary mount plus a synced
 * (g:/r:/s:) mount in a LATER `|`-segment (e.g. `/data|g:/db`, like real roundcube).
 * Exercises the case where the sync flag is NOT the first segment — the shape that
 * deadlocks today because syncthingMonitor only inspects segment 0.
 * See design-gapp-placement-and-coldstart.md (F1) and project_harness_gaps #2.
 */
export async function buildSeedableMixedMountApp({
  name,
  mode = 'g',
  plainPath = '/data',
  syncPath = '/db',
  repotag = `${REGISTRY_REPO_HOST}/${name}:v1`,
  containerPorts = [80],
  ...rest
}) {
  const compose = [{
    name,
    description: `mixed plain + ${mode}: component`,
    repotag,
    ports: [],
    domains: [''],
    environmentParameters: [],
    commands: [],
    containerPorts,
    containerData: `${plainPath}|${mode}:${syncPath}`,
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    repoauth: '',
  }];

  return buildSeedableApp({ name, compose, ...rest });
}

/**
 * A seedable app with MULTIPLE synced (g:/r:) components — like real SimpleXxFTP
 * (xftp + onion, both g:). Each component gets its own syncthing folder, exercising
 * multi-folder masterSlave election/coordination. `components` controls the count.
 * See project_harness_gaps #3.
 */
export async function buildSeedableMultiSyncthingApp({
  name,
  mode = 'g',
  components = 2,
  repotag = `${REGISTRY_REPO_HOST}/${name}:v1`,
  containerPorts = [80],
  ...rest
}) {
  const compose = [];
  for (let i = 0; i < components; i += 1) {
    compose.push({
      name: `${name}c${i}`,
      description: `${mode}: component ${i}`,
      repotag,
      ports: [],
      domains: [''],
      environmentParameters: [],
      commands: [],
      containerPorts,
      containerData: `${mode}:/appdata${i}`,
      cpu: 0.1,
      ram: 100,
      hdd: 1,
      repoauth: '',
    });
  }

  return buildSeedableApp({ name, compose, ...rest });
}

/**
 * A seedable app exercising component index-ref mounts (`N:` references component
 * N's volume). `selfRef:false` (default) builds a VALID two-component app whose
 * second component references the first (index 1 -> 0, like real SimpleXxFTP's
 * `…|0:/srv/xftp`). `selfRef:true` builds the INVALID single-component self-ref
 * (`g:/data|0:/x`, like real baserow) that volumeConstructor must reject
 * ("Component 0 cannot reference component 0"). See project_harness_gaps #1.
 */
export async function buildSeedableIndexRefApp({
  name,
  selfRef = false,
  mode = 'g',
  repotag = `${REGISTRY_REPO_HOST}/${name}:v1`,
  containerPorts = [80],
  ...rest
}) {
  const base = {
    domains: [''],
    environmentParameters: [],
    commands: [],
    containerPorts,
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    repoauth: '',
    repotag,
  };

  const compose = selfRef
    ? [{
      ...base,
      name,
      description: 'invalid self-referencing component (index 0 -> 0)',
      ports: [],
      containerData: `${mode}:/appdata|0:/selfref`,
    }]
    : [
      {
        ...base,
        name: `${name}c0`,
        description: `${mode}: base component (index 0)`,
        ports: [],
        containerData: `${mode}:/appdata`,
      },
      {
        ...base,
        name: `${name}c1`,
        description: 'component referencing component 0 volume (index 1 -> 0)',
        ports: [],
        containerData: '/own|0:/shared',
      },
    ];

  return buildSeedableApp({ name, compose, ...rest });
}

/**
 * A seedable ENTERPRISE app in exactly the production storage shape: version 8,
 * compose EMPTY, the real component list AES-encrypted into the enterprise blob
 * (the daemon stub's decryptrsamessage hands FluxOS the known AES key, so the
 * node decrypts it through the normal path). Pass the same `compose` you would
 * give buildSeedableApp.
 */
export async function buildSeedableEnterpriseApp({
  name, compose, contacts = [], allowPortReuse = false, ...rest
}) {
  const components = compose ?? [{
    name,
    description: 'seeded enterprise component',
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
  }];
  // Ported here, not in buildSeedableApp: once these are encrypted into the
  // blob the spec's own compose is empty and there is nothing left to give a
  // port to. Copied first, for the reason buildSeedableApp copies.
  const ported = components.map((component) => ({ ...component }));
  assignPorts(ported, name, { allowPortReuse });
  const enterprise = buildEnterpriseBlob(ported, contacts);
  return buildSeedableApp({
    name, compose: [], enterprise, ...rest,
  });
}
