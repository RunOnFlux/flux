// Shared bootstrap for the reconciler integration suites. bootAndPeer brings a
// fleet to the peered/ticking state. Two deployment interfaces are available and
// shared by all suites:
//   - SPAWNER path: seedAndInstall / seedAndInstallMany / seedSimpleApp — seed the
//     global spec and let the spawner self-select nodes (exercises real placement).
//   - TARGETED path: installOnNodes — install on specific chosen nodes via the
//     node's installapplocally endpoint (deterministic, fast, you pick the nodes).
import { pushImage, pushTestApp } from './registry-helper.js';
import {
  startTicker, stopTicker, advanceBlock, driveUntil, getState, holdRpc, releaseRpc,
} from './daemon-control.js';
import { dbClient } from './db-client.js';
import {
  deliverApp, deliverAppByBlock, deliverToFleet, onlineNodes,
} from './app-delivery.js';
import {
  buildSeedableApp, buildSeedableSyncthingApp, buildSeedableTestApp, buildSeedableUpdate,
} from './seed-helper.js';
import { authenticate } from '../auth.js';
import { fluxTeamKey } from './keys.js';
import {
  waitForDaemonReady, waitForConfirmed, waitForBlockProcessed, waitForAppInstalled, waitFor,
  waitForInstallSettled,
  waitForFolderTakenOn, waitForBootSettled, waitForUp, waitForReconcileActuated,
} from './wait.js';
import { throwIfInfraDead, sleepUnlessInfraDead } from './infra-death.js';
import { REGISTRY_REPO_HOST, getSubnetConfig } from './subnet-config.js';
import { dialerCount, expectedPeerTotal, ringPeerFloors } from './peer-topology.js';
import { setSynced, setSyncState, setNoPeerData } from './syncthing-control.js';
import { execInContainer } from './container.js';
import { appId as volumeAppId, hideFolderVolume } from './volume-fixture.js';

// A folder the suite pins "synced" (setSynced reports a non-zero global index)
// must also HOLD data on disk, like any really-synced folder. Seeded apps write
// nothing themselves, and an index that claims bytes over an empty disk is the
// phantom-index state the mount-safety guard refuses to promote (and demotes) -
// the stub never rescans, so the disagreement never converges and the app never
// (re)starts. Call once the sync layer has taken the folder on
// (waitForFolderTakenOn). seedSyncthingApp runs this ordering itself; only suites
// installing through another path need to call it directly.
export async function seedSyncScopedData(env, name, index) {
  const folder = `flux${name}_${name}`;
  const dataFile = `/mnt/appdata/flux-apps/${folder}/appdata/seed-data`;
  const r = await execInContainer(env.clients[index].container, `sh -c 'echo seeded > ${dataFile}'`);
  if (r.exitCode !== 0) {
    throw new Error(`seedSyncScopedData: could not write ${dataFile} on node ${index}: ${r.output}`);
  }
  // Tell the stub what was just written. Against the control-plane stub this is the
  // only way the bytes on the volume can reach the decision: the stub runs in its own
  // container and the appdata is a loop-mounted image in the node's namespace, so it
  // can never read them. Declared HERE rather than left to each suite, because a suite
  // that seeds data and forgets to say so describes a folder syncthing cannot produce -
  // real bytes on disk with the local-change list denying them - and the node then
  // decides as though the volume were empty. That is what let the cold-start suites
  // pass against a data-holder that could not seed.
  //
  // Harmless on a `syncthing: 'binary'` fleet, where the daemon has already scanned the
  // file and the control surface is not in the path.
  await setSyncState({
    ip: getSubnetConfig().nodeIp(index + 1),
    folder,
    state: 'idle',
    globalBytes: 0,
    inSyncBytes: 0,
    localChanged: [
      { name: 'appdata', type: 'FILE_INFO_TYPE_DIRECTORY', size: 128, deleted: false, modified: new Date().toISOString() },
      { name: 'appdata/seed-data', type: 'FILE_INFO_TYPE_FILE', size: 7, deleted: false, modified: new Date().toISOString() },
    ],
  }).catch(() => {});
}

// expireGlobalApplications runs every 2 blocks x the post-PON speed multiplier
// (explorerService).
const EXPIRY_PERIOD_BLOCKS = 2 * 4;
// The term a retiring app's last update gives it, from the block it lands in.
const RETIRE_TERM_BLOCKS = 4 * EXPIRY_PERIOD_BLOCKS;

/**
 * Take an app off the whole fleet the way an app leaves the network: its
 * owner's specification runs out. An update with a term of a few expiry passes
 * is paid for in the next block, which every node scans whatever its state, then
 * the chain is driven until each node's expiry job has deleted the specification
 * and uninstalled the app, and nothing places it again. Drives the chain with the
 * ticker stopped, and leaves the ticker running.
 * @param {object} env
 * @param {object} app The app as seeded (buildSeedableApp or buildSeedableUpdate).
 * @param {object} [opts]
 * @param {number} [opts.timeout] How long every node has to uninstall it once
 *   its specification is gone.
 * @returns {Promise<void>} Once no node holds its specification or runs it.
 */
export async function retireApp(env, app, { timeout = 120000 } = {}) {
  const { name } = app.spec;
  const ending = await buildSeedableUpdate(app, (spec) => { spec.expire = RETIRE_TERM_BLOCKS; });
  await stopTicker();
  try {
    await deliverAppByBlock(env, ending, onlineNodes(env));
    await driveUntil(env.clients[1], async () => (await Promise.all(env.clients
      .map((_unused, i) => dbClient(i + 1).globalAppSpec(name)))).every((row) => row === null), {
      // the block the update lands in, its term, then two expiry passes
      blocks: 1 + RETIRE_TERM_BLOCKS + (2 * EXPIRY_PERIOD_BLOCKS), label: `every node expires ${name}`,
    });
  } finally {
    await startTicker();
  }
  await waitFor(async () => (await Promise.all(env.clients.map((client) => client.installedApps())))
    .every((res) => !res.data.map((a) => a.name).includes(name)), {
    timeout, interval: 2000, label: `every node uninstalls ${name}`,
  });
}

// TARGETED deployment: install a pre-built app on exactly the given node indices
// via each node's installapplocally endpoint (real install: pull + create + start
// + syncthing config). Deterministic and fast — no spawner-placement timing. Auth
// as the flux team (adminandfluxteam) since these are seeded global specs.
// Returns the indices it installed on.
export async function installOnNodes(env, app, indices, { timeout = 120000 } = {}) {
  await deliverApp(env, app, indices);
  return installSeededOnNodes(env, app, indices, { timeout });
}

// installOnNodes for an app whose chain records the nodes already hold: an app
// uninstalled from a node and installed on it again, say. A local uninstall
// leaves those records, and seeding them a second time is refused.
export async function installSeededOnNodes(env, app, indices, { timeout = 120000 } = {}) {
  const teamKey = fluxTeamKey();
  await Promise.all(indices.map(async (i) => {
    const client = env.clients[i];
    // The install endpoint refuses with a 503 until boot reconciliation has
    // decided which apps this node is keeping. Waiting for the node to say it
    // has settled, rather than for its API to answer: the API is up long before
    // that decision, and an app installed in between has no location record for
    // reconciliation to keep it by, so it is removed as one that moved away.
    await waitForBootSettled(client);
    const auth = await authenticate(client.url, teamKey);
    // WHAT THIS PROMISES IS THAT THE NODE HOLDS THE APP, not that this call is what put it
    // there, so the app:installed event decides and the response body never does. A node's
    // own spawner goes after any app short of instances - which is every app a suite seeds
    // and then installs - so it can be installing this one already and refuse the explicit
    // call, or have finished and answer "already installed". Both keep the promise by the
    // other route.
    //
    // The body is carried only as evidence for the failure message. Reading it to decide
    // would put this helper's control flow on the wording of a message, which is what it
    // did: "already installed" was a failure here, and a spawner that got there first
    // failed a suite whose fixture had in fact worked.
    //
    // An attempt that will not install says so on the bus, so this settles as soon as
    // either answer arrives rather than spending the whole budget on a refusal.
    const mark = client.getLastEventId();
    const body = await client.installAppLocally(app.spec.name, auth.zelidauth);
    try {
      await waitForInstallSettled(client, app.spec.name, timeout, { afterId: mark });
    } catch (error) {
      throw new Error(`node ${i} does not hold ${app.spec.name}: ${error.message} :: ${body.slice(-400)}`);
    }
  }));
  return indices;
}

// The election's own comparator (masterSlaveApps): runningSince ascending, holders
// carrying none first, ip as the final tiebreak. Exported so a suite can assert the
// order it arranged rather than assume it.
export function electionOrder(locations) {
  return [...locations].sort((a, b) => {
    if (!a.runningSince && b.runningSince) return -1;
    if (a.runningSince && !b.runningSince) return 1;
    if (a.runningSince < b.runningSince) return -1;
    if (a.runningSince > b.runningSince) return 1;
    if (a.ip < b.ip) return -1;
    if (a.ip > b.ip) return 1;
    return 0;
  });
}

// Place a g: app on holders ONE AT A TIME so their runningSince values are distinct
// and follow `placementOrder`. Two orderings decide who runs a g: app: the syncthing
// seed is the LOWEST IP among the holders, while the masterSlave election index is
// runningSince ascending — and runningSince is broadcast on placement, so it records
// the order the holders were placed. Installing them in parallel (installOnNodes over
// several indices) collapses that distinction: every holder's placement lands in the
// same instant, the sort falls through to its ip tiebreak, and the lowest-IP seed is
// always ALSO index 0. Every rule reading `index > 0` is dead under that fixture.
//
// Pass a placementOrder that puts the seed in the MIDDLE to get the divergent shape:
// the seed sits at index > 0 with a peer ABOVE it. `coldStart` pins every holder to a
// true cold start first (empty global, no connected peer holding the data), which must
// happen BEFORE install so the first election evaluation sees it.
export async function placeGAppInOrder(env, app, {
  placementOrder, folder, identifier, coldStart = true, gapMs = 3000,
}) {
  if (coldStart) {
    await Promise.all(placementOrder.map((i) => Promise.all([
      setSyncState({
        ip: getSubnetConfig().nodeIp(i + 1), folder, state: 'idle', globalBytes: 0, inSyncBytes: 0,
        // 0 is a claim about this node's disk, and it holds only while the app declares
        // no f:/m:/ml: mount - a real daemon counts the scaffolding those leave behind.
        receiveOnlyChangedFiles: 0,
      }),
      setNoPeerData({ ip: getSubnetConfig().nodeIp(i + 1), folder }),
    ])));
  }

  // EVERY HOLDER IS READY BEFORE THE FIRST PLACEMENT, because the stamp this
  // loop orders on is written when a container starts and a node still syncing
  // defers that start until its own sync completes. The masterSlave primary is
  // the most SENIOR holder - the one placed first - so the deferred start lands
  // after the later placements and re-stamps it as the NEWEST, handing "the
  // newest copy" to whoever the caller deliberately placed there. Waited for
  // rather than slept past: it is read from the event buffer, so a node that
  // reached READY during bootAndPeer satisfies it at once.
  await Promise.all(placementOrder.map((i) => waitFor(
    () => env.clients[i].getEventBuffer().some(
      (e) => e.event === 'orchestrator:stateChanged' && e.data?.to === 'READY',
    ),
    {
      timeout: 300000,
      interval: 1000,
      label: `holder ${i} reached READY before any placement`,
    },
  )));

  for (const i of placementOrder) {
    const installAfter = env.clients[i].getLastEventId();
    // eslint-disable-next-line no-await-in-loop
    await installOnNodes(env, app, [i]);
    // Every holder enters the election empty, as a newborn app's holders do, and the
    // sync layer has taken its folder on before the next holder is placed. A folder a
    // suite pins synced later gets its bytes from the synced-data keeper.
    // eslint-disable-next-line no-await-in-loop
    await waitForFolderTakenOn(env.clients[i], identifier, 60000, { afterId: installAfter });

    // WAITED FOR, not slept past. The ordering these placements exist to create
    // is the runningSince stamps, and a fixed gap produces it only while every
    // install finishes inside the gap. Under a parallel gate they do not: suite
    // 96 lost a run to a holder that registered after the next one had already
    // been placed, so "the newest copy" named a different node than the fixture
    // had arranged and the suite refused on its own precondition.
    //
    // THE STAMP is the fact the order is ranked on, not the record carrying it.
    // A location present without a runningSince sorts as the MOST SENIOR holder
    // - electionOrder puts holders carrying none first - so a holder waited for
    // on presence alone can be placed last and still rank oldest, handing "the
    // newest copy" to whoever was placed before it. Observed exactly that: the
    // three containers started 11:32:55, 11:33:44, 11:34:39 in the order asked
    // for, and the suite still refused on its own precondition because the last
    // one's record had arrived without its stamp.
    //
    // Waiting for the stamp makes the order what the caller asked for at any
    // speed. The gap below stays: it separates two stamps that would otherwise
    // land in the same millisecond and fall through to the ip tiebreak.
    // eslint-disable-next-line no-await-in-loop
    await waitFor(async () => {
      const res = await env.clients[i].getAppLocations(app.spec.name);
      if (res?.status !== 'success' || !Array.isArray(res.data)) return false;
      const mine = getSubnetConfig().nodeIp(i + 1);
      return res.data.some(
        (location) => location.ip.split(':')[0] === mine && location.runningSince,
      );
    }, {
      timeout: 120000,
      interval: 1000,
      label: `holder ${i} registered WITH a runningSince before the next is placed`,
    });

    // eslint-disable-next-line no-await-in-loop
    await sleepUnlessInfraDead(gapMs);
  }
  return placementOrder;
}

// Resolve a holder's position in the election order, from the location list the
// election itself reads. Returns -1 when the holder has not been broadcast yet.
export async function electionIndexOf(env, appName, holderIndex, { timeout = 90000 } = {}) {
  const targetIp = getSubnetConfig().nodeIp(holderIndex + 1);
  let position = -1;
  await waitFor(async () => {
    const res = await env.clients[holderIndex].getAppLocations(appName);
    if (res.status !== 'success' || !res.data?.length) return false;
    position = electionOrder(res.data).findIndex((entry) => entry.ip.split(':')[0] === targetIp);
    return position > -1;
  }, { timeout, interval: 3000, label: `node ${holderIndex} present in ${appName}'s election order` });
  return position;
}

/**
 * Every node's app registry built (the orchestrator's appDatabase): until then a node refuses
 * to admit an app message, and a peer it asks refuses it too, so an app registered before
 * every node is ready can be refused by the network.
 * @param {object[]} nodes Node clients.
 * @param {number} [timeout]
 */
export async function waitForRegistriesBuilt(nodes, timeout = 180000) {
  await waitFor(
    async () => (await Promise.all(nodes.map((n) => n.getTestState('orchestrator')))).every((s) => s?.appDatabase === true),
    { timeout, interval: 1000, label: `the app registry built on each of ${nodes.length} nodes` },
  );
}

export async function bootAndPeer(env, { minOutbound, minInbound } = {}) {
  // A stub peer holds an index with no client behind it. It is something for the
  // fleet to talk to, never a node this boots, confirms or reads a height from -
  // so the waits run over the real nodes while the peering ceiling below still
  // counts every index, because a stub IS a peer.
  const nodes = env.clients.filter(Boolean);
  for (const client of nodes) await waitForDaemonReady(client);
  await Promise.all(nodes.map(
    (c) => waitForConfirmed(c, true, 30000),
  ));
  await advanceBlock();
  for (const client of nodes) {
    await waitForBlockProcessed(client, (d) => d.height > env.initialHeight, 50000);
  }
  await env.startDiscovery();
  // A node apart from the fleet (createTestEnv's nodeChains) boots and discovers
  // with it but is never its peer, so the peering waits below leave it out and
  // count its slot as one that gives no peer.
  const apart = new Set(env.apartNodes ?? []);
  const peering = env.clients.filter((client, index) => client && !apart.has(index));
  // Peering is a property of the fleet, not a literal. The ring's two halves are
  // disjoint only when dialers >= 2k+1 (peer-topology.js), and the fleet's own
  // config is derived to satisfy that, so outbound and inbound both settle at k.
  // A suite may still ask for its own numbers; they are capped by what a fleet of
  // this size can hold rather than waiting out a timeout on an impossible one.
  // Stubs are excluded: a stub holds a ring slot but supplies no connection. So
  // does a DEFERRED node that has not been started - it is in the deterministic
  // list, the ring routes through its index, and it neither dials nor answers an
  // addoutgoingpeer request. Counting it as a dialer asks each node for a peer
  // that cannot exist, and the wait then times out on arithmetic rather than on
  // anything the fleet did. env.clients carries a hole for both, which is what
  // the filter above removes, so the difference IS the absent count.
  const absent = env.clients.length - peering.length;
  const dialers = dialerCount(env.clients.length, absent);
  const ceiling = Math.max(dialers - 1, 1);
  const outboundTarget = minOutbound ?? Math.min(4, ceiling);
  const inboundTarget = minInbound ?? Math.min(2, ceiling);
  // Waited as a TOTAL. With the arcs disjoint the split is the ring's to decide,
  // but a suite that overrides the arc into an overlapping shape hands the split
  // to whichever half reaches the shared peer first - a race. The sum survives
  // both, and is the same demand either way.
  const totalTarget = expectedPeerTotal(outboundTarget, inboundTarget, dialers, absent);
  // Every real node, not nodes[0]. One node's counts are not the fleet's, and
  // node 0 is the least representative of them: it is the index every other
  // node's backward arc wraps onto, so it is where an overlapping ring strands
  // its connections first.
  //
  // Polled, not awaited on a peers:added event. That event is edge-triggered:
  // a small fleet finishes peering in a handful of events, so if the counts are
  // already satisfied when the listener attaches, nothing further is ever
  // published and the wait burns its full timeout on a condition that is
  // already true. The REST counts are the state itself.
  await waitFor(
    async () => {
      const totals = await Promise.all(peering.map(async (n) => {
        const [outgoing, incoming] = await Promise.all([n.getPeers(), n.getIncomingPeers()]);
        return (outgoing.data?.length ?? 0) + (incoming.data?.length ?? 0);
      }));
      return totals.every((t) => t >= totalTarget);
    },
    { timeout: 120000, interval: 2000, label: `>=${totalTarget} peers on each of ${peering.length} nodes` },
  );

  // Between two Arcane nodes a connection joins the peer set only once its link
  // handshake settles, so a node can meet the total above with some of its
  // connections still handshaking and short of the floor its door checks in one
  // direction. Settled, every connection it holds is a peer.
  await waitFor(
    async () => {
      const states = await Promise.all(peering.map((n) => n.getTestState('peers')));
      return states.every(({ outbound, inbound }) => ![...outbound, ...inbound].some((peer) => peer.handshaking));
    },
    { timeout: 60000, interval: 500, label: 'no connection on any node still handshaking' },
  );

  // The door refuses a node short of either floor, and the total above can be met
  // with one direction short: a dial a stub refused waits for the next discovery
  // pass. A node not listed at its own address holds no place on the ring, and a
  // slot env.cutOff has cut a node off from answers it nothing.
  const unlistedNodes = env.unlistedNodes ?? [];
  const stubs = [...env.stubPeerClients.keys()];
  const ring = env.clients.map((_client, index) => index).filter((index) => !unlistedNodes.includes(index));
  const unanswered = ring.filter((index) => (!env.clients[index] || apart.has(index)) && !stubs.includes(index));
  const ringed = env.nodeConfigs
    .filter((cfg) => env.clients[cfg.index] && !apart.has(cfg.index) && ring.includes(cfg.index))
    .map(({ index, minOutgoing, minIncoming }) => ({
      index,
      floors: ringPeerFloors(index, ring, {
        minOutgoing, minIncoming, absent: [...unanswered, ...(env.peerCuts.get(index) ?? [])], stubs,
      }),
    }));
  await waitFor(
    async () => {
      const short = await Promise.all(ringed.map(async ({ index, floors }) => {
        const { outbound, inbound } = await env.clients[index].getTestState('peers');
        const out = outbound.filter((peer) => !peer.handshaking).length;
        const incoming = inbound.filter((peer) => !peer.handshaking).length;
        return out >= floors.outbound && incoming >= floors.inbound
          ? null
          : `node ${index} holds ${out}/${floors.outbound} out, ${incoming}/${floors.inbound} in`;
      }));
      if (short.some(Boolean)) throw new Error(short.filter(Boolean).join('; '));
      return true;
    },
    { timeout: 60000, interval: 500, label: `the door's peer floors on ${ringed.length} nodes` },
  );

  // An Arcane node admits an app message by quorum only once it holds
  // admissionQuorum authenticated links on distinct IPs, which follows peering by
  // a handshake per link. Waited here so a suite registering an app straight
  // after boot meets a door that admits by quorum. A node can link to no more
  // than the fleet's other Arcane nodes and its Arcane stubs listed at their own
  // address, so one whose quorum is more than that never reaches it and is not
  // waited for, nor is a node not listed at its own address or on a release with
  // no links, which links with nothing.
  const unlisted = new Set([...(env.unlistedNodes ?? []), ...(env.releaseImageNodes ?? [])]);
  const linkedStubs = (env.arcaneStubPeers ?? []).filter((index) => !unlisted.has(index));
  const arcaneNodes = env.nodeConfigs.filter((cfg) => cfg.arcane && env.clients[cfg.index] && !unlisted.has(cfg.index) && !apart.has(cfg.index));
  const linkable = arcaneNodes.length - 1 + linkedStubs.length;
  const admitting = arcaneNodes.filter((cfg) => cfg.admissionQuorum > 0 && cfg.admissionQuorum <= linkable);
  await waitFor(
    async () => {
      const counts = await Promise.all(admitting.map(async (cfg) => {
        const { outbound, inbound } = await env.clients[cfg.index].getTestState('peers');
        return new Set([...outbound, ...inbound].filter((peer) => peer.authenticated).map((peer) => peer.ip)).size;
      }));
      return counts.every((count, i) => count >= admitting[i].admissionQuorum);
    },
    { timeout: 60000, interval: 1000, label: `authenticated links for the admission quorum on ${admitting.length} Arcane nodes` },
  );
  // A stub that speaks as an Arcane node relays as one only over a link it has
  // authenticated, so a suite sending through it waits until every link it holds
  // with a node that speaks the protocol has. A stub not listed at its own
  // address authenticates none, and is not waited for.
  await waitFor(
    async () => {
      const stats = await Promise.all(linkedStubs.map((index) => env.stubPeerClients.get(index).getStats()));
      return stats.every((s) => s.linksOpen > 0 && s.linksAuthenticatedOpen === s.linksOpen);
    },
    { timeout: 60000, interval: 1000, label: 'every link of every Arcane stub peer authenticated' },
  );

  await startTicker();
  // A peer the quorum asks refuses to admit an app message until its own registry is
  // built, so a suite registering an app straight after boot waits for every node's.
  // Waited with blocks flowing, which a registry may need to finish. A node on a release
  // image does not report it, and is not waited for.
  const releaseImage = new Set(env.releaseImageNodes ?? []);
  await waitForRegistriesBuilt(env.clients.filter((client, index) => client && !releaseImage.has(index) && !apart.has(index)));
}

// The location table never gates boot: the fetch starts at DB-ready and a
// real-scale artifact takes seconds to ingest and swap, so a request racing
// the boot lands on the designed degrade posture (/16 domains, geo answers
// 503). A suite that asserts table-backed answers waits for the swap to land
// first. domains: the organisation count the published artifact splits the
// fleet into - reaching it proves every node resolved (an unresolved node
// falls to its /16 rung and inflates the count).
export async function waitForLocationTable(node, { domains, timeout = 90000 } = {}) {
  await waitFor(async () => {
    // the placement geography, which is what this is actually waiting for -
    // asking the advice endpoint would be putting a question to a node to find
    // out whether its data has loaded, and that endpoint wants a Flux ID
    const response = await node.get('/apps/placementlocations');
    return response.status === 'success'
      && response.data.tableAvailable === true
      && (domains === undefined || response.data.total.domains === domains);
  }, { timeout, interval: 2000, label: `location table live${domains === undefined ? '' : ` with ${domains} domains`}` });
}

// Seed a pre-built app (buildSeedableApp / buildSeedableSyncthingApp) into every
// node's DB and wait until it installs on some node; resolves that node index.
export async function seedAndInstall(env, app, { timeout = 120000 } = {}) {
  await deliverToFleet(env, app);
  return Promise.any(env.clients.map(async (c, i) => {
    await waitForAppInstalled(c, app.spec.name, timeout);
    return i;
  }));
}

// Seed a pre-built app into every node and wait until at least `minCount` nodes
// install it; resolves the sorted list of those node indices. Used by the
// multi-node gates (g: election needs >= 2 holders).
export async function seedAndInstallMany(env, app, minCount, { timeout = 150000 } = {}) {
  await deliverToFleet(env, app);
  const installed = [];
  await Promise.all(env.clients.map(async (c, i) => {
    try {
      await waitForAppInstalled(c, app.spec.name, timeout);
      installed.push(i);
    } catch { /* this node didn't install within the window */ }
  }));
  installed.sort((a, b) => a - b);
  if (installed.length < minCount) {
    throw new Error(`app ${app.spec.name} installed on ${installed.length} nodes (${installed.join(',')}), needed >= ${minCount}`);
  }
  return installed;
}

// SPAWNER path: deliver an app to every running node (deliverToFleet) so each node's
// spawner sees it as missing instances and self-selects. No running or installing
// location exists, so `actual` starts at 0 and the spawner drives real placement and
// collision resolution. The app image must be pushed first.
//
// `indices` limits delivery to those nodes, which orders placement by construction:
// a node the spec has not reached cannot select the app.
export async function seedSpawnerApp(env, app, indices = null) {
  if (indices) await deliverApp(env, app, indices);
  else await deliverToFleet(env, app);
}

// Ground-truth count of where an app is actually installed across the fleet
// (queries each node's installedapps endpoint). Returns sorted node indices.
export async function installedInstanceIndices(env, appName) {
  const idx = [];
  await Promise.all(env.clients.map(async (c, i) => {
    try {
      const res = await c.getInstalledApps();
      if (res.status === 'success' && res.data.find((a) => a.name === appName)) idx.push(i);
    } catch { /* node unreachable this tick */ }
  }));
  return idx.sort((a, b) => a - b);
}

// What each node believes about who is installing an app, as an array indexed by
// node. A claim only matters where OTHER nodes can see it - it is their view
// that decides whether they stand down - so a suite asserting a claim was
// retracted has to ask every node, not the one that sent it.
// A node that cannot answer contributes null rather than an empty list, so
// "unreachable" is never mistaken for "holds no claims".
export async function installingClaimIpsByNode(env, appName) {
  return Promise.all(env.clients.map(async (client) => {
    try {
      const res = await client.get('/apps/installinglocations');
      if (res?.status !== 'success') return null;
      return res.data.filter((entry) => entry.name === appName).map((entry) => entry.ip);
    } catch {
      return null;
    }
  }));
}

// The installing ERRORS each node holds for an app, indexed by node. An error
// means an install was attempted and failed; nothing else may appear here.
export async function installingErrorsByNode(env, appName) {
  return Promise.all(env.clients.map(async (client) => {
    try {
      const res = await client.get('/apps/installingerrorslocations');
      if (res?.status !== 'success') return null;
      return res.data.filter((entry) => entry.name === appName);
    } catch {
      return null;
    }
  }));
}

// Wait until exactly `target` nodes have the app installed, then confirm the count
// HOLDS at exactly `target` for `stableMs` (so a late overshoot is caught, not
// missed by checking once). Returns the final sorted node indices.
// exact:false holds the window against `>= target` instead of `=== target`, for
// the callers whose subject is that the count is REACHED. Enforcing the ceiling
// as well only belongs to a caller whose subject is the ceiling - otherwise a
// suite proving one thing fails for the other, and the failure reads as the
// thing it was written to prove.
export async function waitForInstanceCount(env, appName, target, {
  timeout = 120000, stableMs = 12000, interval = 3000, exact = true,
} = {}) {
  await waitFor(
    async () => (await installedInstanceIndices(env, appName)).length >= target,
    { timeout, interval, label: `>=${target} instances of ${appName}` },
  );
  const deadline = Date.now() + stableMs;
  let last = await installedInstanceIndices(env, appName);
  while (Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    await sleepUnlessInfraDead(interval);
    // eslint-disable-next-line no-await-in-loop
    const now = await installedInstanceIndices(env, appName);
    if (exact ? now.length !== target : now.length < target) {
      throw new Error(`${appName} instance count = ${now.length} [${now.join(',')}], expected ${exact ? 'exactly' : 'at least'} ${target}`);
    }
    last = now;
  }
  // A count that "held" over an env that died during the window must not read
  // as a pass - nodes keep answering from memory over a dead env.
  throwIfInfraDead();
  return last;
}

// Deploy a syncthing (r:/g:/s:) app on a chosen node (targeted install) and wait
// for it to install. The syncthing folder id the deciders query is
// getAppIdentifier(`${name}_${name}`) i.e. `flux${name}_${name}` — returned as
// `folder` for driving syncthing-control.
//
// forceNonLeader: make the installed node a follower rather than the syncthing
// leader (a leader starts immediately; only a follower waits for sync). Done the
// honest way — actually run the app on a real peer node first. That peer becomes
// the leader, starts, and advertises its running location via the normal gossip
// path (checkAndNotifyPeersOfRunningApps, carrying runningSince). We wait until the
// subject node has received that location, so when it installs it sees a genuine
// running peer and takes the sync-gated follower path. No fabricated DB rows — the
// alternative (seeding a location) is reaped by nodeStatusMonitor unless it points
// at a real node, and even then misrepresents an instance that isn't running.
//
// The peer's stub must report a genuinely synced source (setSynced) so it PROMOTES
// to sendreceive and keeps running for the whole test. On stub defaults the peer
// reports an empty global (globalBytes 0) plus a phantom connected synced peer:
// once an empty global is correctly no longer treated as synced, that node sits as
// an un-synced follower with a "connected synced peer" and the stall ladder removes
// it (broadcasting fluxappremoved) ~40s in — which collapses the SUBJECT's running-
// peer list to itself and makes the subject win a spurious single-peer election and
// cold-start. Pinning the peer synced keeps it the stable running source the subject
// must defer to.
//
// Every install here waits for the sync layer to take the folder on and then
// writes sync-scoped disk data, so a folder any test later pins synced already
// holds the data its index claims (see seedSyncScopedData). Whether/when to pin the
// SUBJECT synced stays the caller's choice.
//
// repotag: the image under another name the harness registry answers to, such as
// REGISTRY_FAULTS_HOST's, whose pulls a suite can fail.
export async function seedSyncthingApp(env, {
  name, mode = 'r', forceNonLeader = false, index = 0, extraMounts = [], repotag,
}) {
  await pushImage(name, 'v1');
  const app = await buildSeedableSyncthingApp({ name, mode, extraMounts, repotag });
  const folder = `flux${name}_${name}`;
  const identifier = `${name}_${name}`;

  const peerIndex = forceNonLeader ? (index === 0 ? env.clients.length - 1 : 0) : null;
  if (forceNonLeader) {
    // run the app on a real peer first: it becomes the syncthing leader, starts, and
    // gossips its running location. Wait until the subject node receives that
    // broadcast (surfaced as network:apprunning) before installing it, so its first
    // leader-election sees a running peer and takes the sync-gated follower path.
    const afterId = env.clients[index].getLastEventId();
    const peerInstallAfter = env.clients[peerIndex].getLastEventId();
    await installOnNodes(env, app, [peerIndex]);
    await waitForFolderTakenOn(env.clients[peerIndex], identifier, 60000, { afterId: peerInstallAfter });
    await seedSyncScopedData(env, name, peerIndex);
    await setSynced({ ip: getSubnetConfig().nodeIp(peerIndex + 1), folder });
    await env.clients[index].waitForEvent(
      'network:apprunning', (d) => d.apps?.some((a) => a.name === name), 60000, { afterId },
    );
  }

  const installAfter = env.clients[index].getLastEventId();
  await installOnNodes(env, app, [index]);
  await waitForFolderTakenOn(env.clients[index], identifier, 60000, { afterId: installAfter });
  await seedSyncScopedData(env, name, index);
  return {
    app, index, peerIndex, folder, identifier,
  };
}

// Convenience for a plain single-component app (the suite-28 shape) via the
// SPAWNER path: push an image, build the spec, seed + install. Returns { app, index }.

// Seed the configurable test-app (controllable exit code / timed exit) and wait
// for it to install. Returns { app, index, identifier }. Requires the test-app
// binary to be built (bash test-infra/test-app/build.sh).
export async function seedTestApp(env, {
  name, exitCode = 0, exitAfterS = null, logEveryMs = null,
} = {}) {
  await pushTestApp(name);
  const app = await buildSeedableTestApp({
    name, exitCode, exitAfterS, logEveryMs,
  });
  const index = await seedAndInstall(env, app);
  return { app, index, identifier: `${name}_${name}` };
}

// One component whose data does not sync, its container started as it is.
async function buildSimpleApp(appName, options = {}) {
  await pushImage(appName, 'v1');
  return buildSeedableApp({
    name: appName,
    compose: [{
      name: appName,
      description: 'test container',
      repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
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
    ...options,
  });
}

/**
 * seedSimpleApp's app on the given nodes, running on each.
 * @param {object} env
 * @param {string} appName
 * @param {number[]} indices
 * @returns {Promise<object>} the app, as buildSeedableApp gives it
 */
export async function installSimpleAppOn(env, appName, indices) {
  const app = await buildSimpleApp(appName, { env, instances: indices.length });
  await installOnNodes(env, app, indices);
  await Promise.all(indices.map((i) => waitForUp(env.clients[i], appName, `${appName} runs on node ${i}`)));
  return app;
}

export async function seedSimpleApp(env, appName) {
  const app = await buildSimpleApp(appName);
  const index = await seedAndInstall(env, app);
  return { app, index };
}

/**
 * Leaves an app of one component, which shares its name, stopped over a volume the node cannot
 * mount and keeps trying to (hideFolderVolume). A running container keeps the volume it started
 * with and is left alone, so it is stopped here; resolves once the node has passed the stopped
 * component and deferred its start.
 * @param {object} client
 * @param {string} name
 * @returns {Promise<void>}
 */
export async function stopOverHiddenVolume(client, name) {
  const identifier = `${name}_${name}`;
  const beforeHide = client.getLastEventId();
  await hideFolderVolume(client.container, volumeAppId(name));
  await waitForReconcileActuated(client, identifier, 'volumeUnavailable', 90000, { afterId: beforeHide });
  const beforeStop = client.getLastEventId();
  const stopped = await execInContainer(client.container, `docker stop ${volumeAppId(name)}`);
  if (stopped.exitCode !== 0) throw new Error(`stopOverHiddenVolume: ${name} was not stopped: ${stopped.output}`);
  await waitForReconcileActuated(client, identifier, 'volumeUnavailable', 90000, { afterId: beforeStop });
}

/**
 * Holds a node's record of the chain a block behind its node list, with the block ticker stopped.
 * The list fetch a block brings is held at fluxd, the explorer is held before the next block, and
 * the fetch is answered once the chain has that block. Resolves once the list is ahead.
 * @param {object} client A confirmed node.
 * @returns {Promise<function(): Promise<void>>} Lets the explorer go on.
 */
export async function holdRecordBehindList(client) {
  await stopTicker();
  await holdRpc(client.ip, 'viewdeterministicfluxnodelist');
  try {
    const mark = client.getLastEventId();
    await advanceBlock();
    const { currentHeight: recorded } = await getState();
    await client.waitForEvent('block:processed', (d) => d.height === recorded, 60000, { afterId: mark });
    await client.holdCheckpoint('explorer:beforeBlock');
    await advanceBlock();
    await releaseRpc(client.ip);
    await waitFor(async () => (await client.getNodeList()).some((node) => Number(node.last_confirmed_height) > recorded), {
      timeout: 60000, interval: 500, label: `the node list past block ${recorded}, which the record ends at`,
    });
  } finally {
    await releaseRpc(client.ip);
  }
  return () => client.releaseCheckpoint('explorer:beforeBlock');
}
