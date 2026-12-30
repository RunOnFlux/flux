// The harness-only telemetry surface: an event stream, a set of counters and a
// set of state snapshots, all dead in production (`testEventStream` is false
// there, and every entry point below returns before doing any work).
//
// THE RULE, and it is what keeps the ring a sensible size: FACTS AS EVENTS,
// CADENCE AS A COUNTER, STATE AS A SNAPSHOT.
//
// An event marks something that HAPPENED - a block processed, a container
// actuated, a spec stored. Every one of the publishers in this codebase is of
// that kind, and because things happening are rare, a 1024-entry ring is
// generous. A heartbeat - "the loop ran again and did nothing" - is not a fact
// about the system, it is a fact about the clock, and putting one in here
// spends a SHARED budget that every other consumer draws from. The chatty
// publisher does not pay that cost; whichever other event a test needed pays
// it, silently.
//
// So when a test needs to know a loop has run N times, or which branch it took
// on each pass, that is a TALLY, not a stream: increment a counter with
// `count()` and let the reader ask for the number over /flux/testcounters,
// rather than broadcasting twenty messages a minute so it can count them.
// Publish an event only for the thing that actually happened.
//
// And when a test needs to know what a node holds NOW - its peers, its
// connections - that is a SNAPSHOT: register a reader with `snapshot()` and let
// the test ask /flux/teststate/<name>. The reader runs at the moment of asking,
// so the answer is never older than the request. A state rebuilt from events is
// only as complete as the events are, and a public route that reports the same
// state is cached for production's sake; neither answers "what is true now".

const { EventEmitter } = require('node:events');
const config = require('config');
const log = require('../../lib/log');

const RING_BUFFER_SIZE = 1024;

// Points in the product where the harness can pause a code path, to hold open a
// window it otherwise cannot reach. Each is named here, so holding a name no
// code path passes is refused rather than waited on for ever.
const Checkpoint = Object.freeze({
  // A gate's grace has run out and it has not yet confirmed its loss; it confirms
  // nothing if it has opened meanwhile. Keyed by the gate's name.
  GATE_BEFORE_LOSS_CONFIRMED: 'gate:beforeLossConfirmed',
  // A node is becoming the primary of a g: component: committed, not yet running.
  MASTERSLAVE_BEFORE_START: 'masterSlave:beforeStart',
  // A node's announcement cycle has waited for boot's decision, the placements
  // and its address, and has not yet taken the cycle lock a removal waits on.
  APPS_BEFORE_ANNOUNCEMENT_CYCLE: 'apps:beforeAnnouncementCycle',
  // A node has recorded its running announcement where the state sync serves it
  // from, and has not yet sent it.
  APPS_BEFORE_ANNOUNCEMENT_SENT: 'apps:beforeAnnouncementSent',
  // A node becoming the primary of a g: component has its folder sending and its
  // restart covered, and has not yet asked for the container to run. Keyed by
  // the component identifier.
  MASTERSLAVE_BEFORE_RUN: 'masterSlave:beforeRun',
  // An adoption of a controller opinion holds the component's slot and has found
  // no opinion recorded; it has not yet read the operator lock or docker. Keyed by
  // the component identifier.
  RECONCILER_BEFORE_ADOPT: 'reconciler:beforeAdopt',
  // A reconcile pass is about to start a stopped container and has not yet
  // checked that no controller opinion was written since it read the verdict.
  // Keyed by the component identifier.
  RECONCILER_BEFORE_START: 'reconciler:beforeStart',
  // A container start has fixed the top folder of each volume the container is
  // given from and looked at every mount source, and has not yet asked docker.
  // Keyed by the container's name.
  CONTAINER_START_BEFORE_DOCKER: 'containerStart:beforeDocker',
  // A reconcile pass is about to restart a component its restart was requested
  // for. Keyed by the component identifier.
  RECONCILER_BEFORE_RESTART: 'reconciler:beforeRestart',
  // A reconcile pass has found a component's container missing and has not yet
  // recreated it. Keyed by the component identifier.
  RECONCILER_BEFORE_RECREATE: 'reconciler:beforeRecreate',
  // A container is about to be connected to a network it is missing. Keyed by the
  // container's name.
  CONTAINER_BEFORE_NETWORK_CONNECT: 'container:beforeNetworkConnect',
  // An election pass is about to decide a g: component it does not skip. Keyed
  // by the component identifier.
  MASTERSLAVE_BEFORE_DECISION: 'masterSlave:beforeDecision',
  // The hash sync is done and the registry has not begun to be rebuilt, so
  // appDatabase is still closed.
  APPSYNC_BEFORE_REBUILD: 'appSync:beforeRebuild',
  // A state-sync attempt's budget has run out and the attempt is still open.
  APPSYNC_BEFORE_BUDGET_SPENT: 'appSync:beforeBudgetSpent',
  // A state sync has every answer it needs and the node has not yet become
  // authoritative from them, so it still refuses to answer a peer's sync.
  APPSYNC_BEFORE_AUTHORITATIVE: 'appSync:beforeAuthoritative',
  // The explorer is about to process a block, and has not fetched it yet. Keyed
  // by the block's height.
  EXPLORER_BEFORE_BLOCK: 'explorer:beforeBlock',
  // FluxOS is about to have fluxd publish the ZMQ topics it follows, and then
  // follow what fluxd publishes.
  FLUXD_BEFORE_PUBLISHES: 'fluxd:beforePublishes',
  // A rebuild of the app registry has built its new copy from the message log and
  // holds the registry lock; the copy has not yet replaced the registry.
  REGISTRY_BEFORE_SWAP: 'registry:beforeSwap',
  // A new IP location baseline is in its staging collection, and the staging
  // collection has not yet replaced the live table.
  IPLOCATION_BEFORE_SWAP: 'ipLocation:beforeSwap',
  // A rebuilt address record is in its staging collection, and the staging
  // collection has not yet replaced the record.
  ADDRESS_RECORD_BEFORE_SWAP: 'addressRecord:beforeSwap',
  // A give-up pass holds the pass lock and has not yet read anything.
  GIVEUP_BEFORE_PASS: 'giveUp:beforePass',
  // A block that arrived inside the node list's fetch interval has waited it out,
  // and whether a fetch since has read it is not yet decided.
  NETWORKSTATE_BEFORE_DEFERRED_READ: 'networkState:beforeDeferredRead',
  // The spawn loop is between passes: the last pass, and any install it started,
  // has finished, and the next has read nothing.
  SPAWNER_BEFORE_PASS: 'spawner:beforePass',
  // A spawner attempt has chosen its app and made its claim, and has not yet
  // taken the spawner's lock for its install. Keyed by the app name.
  SPAWNER_BEFORE_INSTALL: 'spawner:beforeInstall',
  // The Docker event stream was lost and its next subscribe is due, and has not
  // been made. Keyed by 'docker'.
  DOCKER_EVENTS_BEFORE_RESUBSCRIBE: 'dockerEvents:beforeResubscribe',
  // A give-up pass has decided to remove an app and its safety gate has let it,
  // and the removal has not started: for a hand-back, the chain height is not yet
  // checked either. Keyed by the app name.
  GIVEUP_BEFORE_REMOVAL: 'giveUp:beforeRemoval',
  // A give-up pass has read the apps this node holds, decrypted, and has decided
  // about none of them.
  GIVEUP_AFTER_READ: 'giveUp:afterRead',
  // A copy is stopped to be handed back and its folder is not yet scanned. Keyed by
  // the folder id.
  LEAVING_COPY_BEFORE_SCAN: 'leavingCopy:beforeScan',
  // A node's folder records request is admitted and syncthing not yet read. Keyed by
  // the folder id.
  FOLDER_RECORDS_BEFORE_READ: 'folderRecords:beforeRead',
  // A removal is committed, has told the network if it tells it, and has not yet
  // torn anything down. Keyed by the app name.
  REMOVAL_BEFORE_TEARDOWN: 'removal:beforeTeardown',
  // FluxOS has recorded that it is taking an app container down and has not yet
  // asked docker to remove it. Keyed by the container's docker name.
  CONTAINER_BEFORE_REMOVE: 'container:beforeRemove',
  // Docker has stopped an app container FluxOS stopped, and FluxOS still marks it
  // as stopping, so a die event handled now is taken as its own. Keyed by the
  // container's docker name.
  CONTAINER_STOPPED_BEFORE_SETTLED: 'container:stoppedBeforeSettled',
  // An install holds its app and has the app's record, and has not created any
  // of its containers. Keyed by the app name.
  INSTALL_BEFORE_CONTAINERS: 'install:beforeContainers',
  // A test run has judged its containers and not yet removed anything. Keyed by
  // the app name.
  TESTRUN_BEFORE_REMOVAL: 'testrun:beforeRemoval',
  // An install has its room on the node reserved and has not yet written its
  // app's record. Keyed by the app name.
  INSTALL_AFTER_ADMISSION: 'install:afterAdmission',
  // An install has its app's image verified and has not started pulling it.
  // Keyed by the app name.
  INSTALL_BEFORE_PULL: 'install:beforePull',
  // A redeploy has taken its app's containers, or its component's, down and has
  // not yet created them again. Keyed by the app's name.
  REDEPLOY_AFTER_TEARDOWN: 'redeploy:afterTeardown',
  // An in-place update has taken down the components it drops or replaces and
  // has not yet written the app's new row. Keyed by the app's name.
  UPDATE_AFTER_TEARDOWN: 'update:afterTeardown',
  // Any step of an app's update - preparing it or switching to it - before it is
  // handed to the app's manager. Keyed by the app's name.
  REINSTALL_BEFORE_UPDATE: 'reinstall:beforeUpdate',
  // A volume's image is allocated under its build name and not yet formatted.
  // Keyed by the app's name.
  VOLUME_BEFORE_FORMAT: 'volume:beforeFormat',
  // A volume's image is built and not yet moved to its own name. Keyed by the
  // app's name.
  VOLUME_BEFORE_COMMIT: 'volume:beforeCommit',
  // A volume's image is under its own name and recorded, and not yet mounted.
  // Keyed by the app's name.
  VOLUME_BEFORE_MOUNT: 'volume:beforeMount',
  // A shrink's copy and the volume are unmounted and the copy's UUID recorded as
  // the shrink's intent; the copy is not yet renamed over the image. Keyed by the
  // component's docker app id.
  SHRINK_BEFORE_RENAME: 'shrink:beforeRename',
  // A shrink's copy is renamed over the image; the image is not yet recorded.
  // Keyed by the component's docker app id.
  SHRINK_BEFORE_RECORD: 'shrink:beforeRecord',
  // A volume shrunk in place is unmounted and not yet checked or resized.
  // Keyed by the component's docker app id.
  SHRINK_IN_PLACE: 'shrink:inPlace',
  // An owner file operation's container has started; the operation holds its
  // slot and the volume until it ends. Keyed by the component's docker app id.
  FILEOP_RUNNING: 'fileop:running',
  // An install's port test is listening on the app's ports and has not yet
  // asked a peer to reach them. Keyed by the app name.
  INSTALL_PORT_TEST_LISTENING: 'install:portTestListening',
  // The availability check is listening on the port it tests and has not yet
  // asked a peer to reach it. Keyed by the port.
  AVAILABILITY_LISTENING: 'availability:listening',
  // A hash sync has started and has not yet chosen which hashes to fetch.
  HASHSYNC_BEFORE_SELECT: 'hashSync:beforeSelect',
  // A node asked for app messages by hash has read the request and not yet
  // answered it. Keyed by the asking node's IP.
  HASH_REQUEST_BEFORE_ANSWER: 'hashRequest:beforeAnswer',
  // A bulk hash sync has staged what its peers sent and has not yet verified
  // any of it.
  HASHSYNC_BEFORE_VERIFY: 'hashSync:beforeVerify',
  // A node serving its permanent message log by height is about to write the
  // next piece of it. Keyed by the number of pieces it has written.
  MESSAGE_LOG_BEFORE_PIECE: 'messageLog:beforePiece',
  // A start decision is about to ask a peer what it holds. Keyed by the peer's
  // socket address.
  MASTERSLAVE_BEFORE_PEER_PROBE: 'masterSlave:beforePeerProbe',
  // A receive-only folder has read its sync status as synced and has not yet
  // checked the disk holds what that status claims. Keyed by folder id.
  SYNCTHING_BEFORE_PROMOTION_CHECK: 'syncthing:beforePromotionCheck',
  // The elected leader has read its sync status and has not yet checked the disk
  // it would seed from holds what that status claims. Keyed by folder id.
  SYNCTHING_BEFORE_SEED_CHECK: 'syncthing:beforeSeedCheck',
  // A check of a receive-only folder's local changes has been started and has not
  // read anything. Keyed by folder id.
  SYNCTHING_BEFORE_LOCAL_CHANGE_CHECK: 'syncthing:beforeLocalChangeCheck',
  // A check of a receive-only folder's local changes has its answer and has not
  // left it for the monitor pass. Keyed by folder id.
  SYNCTHING_BEFORE_LOCAL_CHANGE_ANSWER: 'syncthing:beforeLocalChangeAnswer',
  // A revert of a receive-only folder's local changes has not yet read whether they
  // are still the ones checked. Keyed by folder id.
  SYNCTHING_BEFORE_LOCAL_CHANGE_REVERT: 'syncthing:beforeLocalChangeRevert',
  // A revert of a receive-only folder's local changes holds the folder's config,
  // has found the folder the one checked, and has not yet sent the revert. Keyed
  // by folder id.
  SYNCTHING_BEFORE_LOCAL_CHANGE_REVERT_SENT: 'syncthing:beforeLocalChangeRevertSent',
  // The heal of a folder whose data is held has found a holder to revert to, and has
  // not sent the revert. Keyed by folder id.
  SYNCTHING_BEFORE_HELD_REVERT: 'syncthing:beforeHeldRevert',
  // The syncthing monitor has reached a receive-only folder and not yet measured
  // what this node holds in it. Keyed by folder id.
  SYNCTHING_BEFORE_HOLDINGS: 'syncthing:beforeHoldings',
  // The syncthing monitor has found a single-writer folder sending on a node
  // that does not hold it, and has not yet asked for it to be held as a
  // standby. Keyed by folder id.
  SYNCTHING_BEFORE_STANDBY_HOLD: 'syncthing:beforeStandbyHold',
  // The syncthing monitor has read the folder list its pass opens with, and has
  // not yet published which folders this node holds writable.
  SYNCTHING_AFTER_FOLDER_READ: 'syncthing:afterFolderRead',
  // The syncthing monitor's pass on an app has begun on one of its syncing
  // components and has decided nothing of it yet. Keyed by the folder id.
  SYNCTHING_BEFORE_FOLDER_STEP: 'syncthing:beforeFolderStep',
  // A folder held for a volume with no file has been brought up shared with no other
  // device, and its own index has not been read. Keyed by folder id.
  SYNCTHING_BEFORE_OWN_INDEX_READ: 'syncthing:beforeOwnIndexRead',
  // A folder whose own index lists nothing has had its hold released, and has not
  // been set back among its holders. Keyed by folder id.
  SYNCTHING_BEFORE_OWN_INDEX_SET_BACK: 'syncthing:beforeOwnIndexSetBack',
  // The syncthing monitor has computed a folder's config from the folder list
  // its pass opened with, and has not written it. Keyed by folder id.
  SYNCTHING_BEFORE_FOLDER_WRITE: 'syncthing:beforeFolderWrite',
  // A node confirmed as a folder's cold-start seed is about to decide whether it
  // seeds. Keyed by folder id.
  SYNCTHING_BEFORE_SEED_DECISION: 'syncthing:beforeSeedDecision',
  // A node deciding to seed a folder has read its peers and is about to record
  // that it seeds. Keyed by folder id.
  SYNCTHING_BEFORE_SEED_RECORD: 'syncthing:beforeSeedRecord',
  // This node has recorded a move of its own address and has not yet switched to
  // it, nor taken the announcement cycle lock to. Keyed by the address it moves to.
  OWN_ADDRESS_BEFORE_SWITCH: 'ownAddress:beforeSwitch',
  // This node has switched to a move of its own address and has not yet acted on
  // it. Keyed by the address it moved to.
  OWN_ADDRESS_BEFORE_RECONCILE: 'ownAddress:beforeReconcile',
  // This node finds an address with location rows the node list does not hold,
  // and has not yet evicted it. Keyed by the address.
  LOCATIONS_BEFORE_EVICTION: 'locations:beforeEviction',
  // Boot is about to read this node's location record of an app it found stopped,
  // on its first read or a read again. Keyed by app name.
  BOOT_BEFORE_LOCATION_READ: 'boot:beforeLocationRead',
  // Boot has read the location record of an app it held unconfirmed, and has not
  // yet released the app or acted on the answer. Keyed by app name.
  BOOT_BEFORE_LOCATION_DECISION: 'boot:beforeLocationDecision',
  // Boot, before it waits a bounded time for the database: held, the wait starts
  // only on release.
  BOOT_BEFORE_SYNC_WAIT: 'boot:beforeSyncWait',
  // A removal has taken an app's containers and volume down and has not yet
  // deleted its row. Keyed by app name.
  REMOVAL_BEFORE_ROW_DELETE: 'removal:beforeRowDelete',
  // A port refresh has read the installed apps and not yet mapped this app's
  // ports. Keyed by app name.
  PORTS_REFRESH_BEFORE_APP: 'portsRefresh:beforeApp',
  // Boot has wanted every installed app's ports and has not yet mapped any of
  // them. Keyed 'boot'.
  BOOT_AFTER_PORTS_DECLARED: 'boot:afterPortsDeclared',
  // A peer has checked an unpaid app message another node proposed and has not
  // yet answered held. Keyed by the message hash.
  ADMISSION_BEFORE_HELD: 'admission:beforeHeld',
  // A copy of a gossiped message is marked as verifying and is not yet verified.
  // Keyed by the message hash.
  GOSSIP_BEFORE_VERIFY: 'gossip:beforeVerify',
  // The local removal queue has taken an app as the one it removes next, and has
  // not started removing it. Keyed by app name.
  REMOVAL_QUEUE_BEFORE_REMOVAL: 'removalQueue:beforeRemoval',
  // A restore has recorded that it is replacing a component's data and has not
  // yet cleared any of it. Keyed by the component's folder id.
  RESTORE_BEFORE_CLEAR: 'restore:beforeClear',
  // A backup holds its app stopped and has not yet archived a component. Keyed by
  // the app name.
  BACKUP_BEFORE_ARCHIVE: 'backup:beforeArchive',
  // A backup's or a restore's container on a held volume is made and has not been
  // started. Keyed by the volume's identifier.
  ARCHIVE_BEFORE_START: 'archive:beforeStart',
  // The app swap pool has chosen a chunk to remove and has not yet switched it
  // off. Keyed by the chunk's file name.
  SWAP_POOL_BEFORE_SWAPOFF: 'swapPool:beforeSwapoff',
});
const CHECKPOINT_NAMES = new Set(Object.values(Checkpoint));
// Holds a key for every key of its checkpoint.
const ANY_KEY = '*';

// Express compression middleware buffers res.write() calls to build
// compressible chunks. SSE writes are too small to trigger a flush on
// their own, so events never reach the client. Calling res.flush()
// after each write forces the compression buffer to drain immediately.
function sseWrite(res, data) {
  res.write(data);
  if (res.flush) res.flush();
}

class FluxEventBus extends EventEmitter {
  #buffer;
  #writeIndex;
  #writeCount;
  #nextId;
  #enabled;
  #counters;
  #holds;
  #parked;

  #withheld;
  #snapshots;

  constructor(enabled) {
    super();
    this.#buffer = new Array(RING_BUFFER_SIZE);
    this.#writeIndex = 0;
    // How many events this bus has published, which is what since() needs to
    // know whether the ring has wrapped. Kept separate from #nextId: ids are
    // seeded from the clock and carry no count information.
    this.#writeCount = 0;
    // Seeded from the monotonic clock (microseconds since boot) so event ids
    // stay monotonic across a FluxOS restart on a running host: a fresh process
    // mints ids larger than anything the previous one served, so a consumer
    // filtering on last-seen-id - any SSE client sending Last-Event-ID - does
    // not silently discard every post-restart event. Starting from 1 made the
    // whole post-restart stream invisible to such a consumer until the counter
    // happened to climb past the id it last saw, which on a busy node is never.
    // Not monotonic across a HOST reboot (the clock restarts near zero), which
    // is fine - no consumer survives one.
    this.#nextId = Number(process.hrtime.bigint() / 1000n);
    this.#enabled = enabled ?? (config.has('testEventStream') && config.get('testEventStream') === true);
    this.#counters = new Map();
    // checkpoint name -> keys held, ANY_KEY for all of them
    this.#holds = new Map();
    // code paths paused at a checkpoint: { name, key, resume }
    this.#parked = [];
    // app message hashes this node drops on arrival, as a node the message never reached
    this.#withheld = new Set();
    this.#snapshots = new Map();
    // Held from the moment the process starts, for a path that runs before the
    // harness can reach the node: its boot.
    if (this.#enabled && config.has('testCheckpointsHeldAtStart')) {
      config.get('testCheckpointsHeldAtStart').forEach((name) => this.holdCheckpoint(name));
    }
  }

  get enabled() { return this.#enabled; }

  publish(name, data) {
    if (!this.#enabled) return;
    const entry = {
      id: this.#nextId++,
      event: name,
      data,
      timestamp: Date.now(),
    };
    this.#buffer[this.#writeIndex] = entry;
    this.#writeIndex = (this.#writeIndex + 1) % RING_BUFFER_SIZE;
    this.#writeCount += 1;
    try {
      this.emit('event', entry);
    } catch (err) { log.error(`FluxEventBus listener error: ${err.message}`); }
  }

  since(afterId) {
    const count = Math.min(this.#writeCount, RING_BUFFER_SIZE);
    if (count === 0) return [];
    // Once the ring has wrapped, the oldest surviving entry is the one about to
    // be overwritten; before that it is slot 0.
    const startIdx = this.#writeCount > RING_BUFFER_SIZE ? this.#writeIndex : 0;
    const result = [];
    for (let i = 0; i < count; i++) {
      const idx = (startIdx + i) % RING_BUFFER_SIZE;
      const entry = this.#buffer[idx];
      if (entry && entry.id > afterId) {
        result.push(entry);
      }
    }
    return result;
  }

  // The id of the oldest entry the ring still holds, or 0 while it has never
  // wrapped (nothing has been dropped, so every id is still reachable).
  //
  // Ids are minted with a single ++, so they are contiguous: anything between a
  // consumer's last-seen id and this one was published and then overwritten.
  // Without this, since() cannot tell "nothing happened since you last looked"
  // apart from "plenty happened and I threw it away", and a consumer that
  // reconnects into a gap waits out its whole budget for an event that already
  // came and went - failing at the deadline, as a product bug, rather than at
  // the cause.
  oldestRetainedId() {
    if (this.#writeCount === 0 || this.#writeCount <= RING_BUFFER_SIZE) return 0;
    const oldest = this.#buffer[this.#writeIndex];
    return oldest ? oldest.id : 0;
  }

  // Cadence, not facts - see the rule at the top of this file. A no-op when
  // disabled, exactly like publish().
  //
  // count('masterSlave:cycles')                       -> counters['masterSlave:cycles']
  // count('masterSlave:decision', id, 'heldOnPeer')   -> counters['masterSlave:decision'][id].heldOnPeer
  count(name, ...path) {
    if (!this.#enabled) return;
    let node = this.#counters.get(name);
    if (!node) {
      node = path.length ? new Map() : 0;
      this.#counters.set(name, node);
    }
    if (!path.length) {
      this.#counters.set(name, (typeof node === 'number' ? node : 0) + 1);
      return;
    }
    let cursor = node;
    for (let i = 0; i < path.length - 1; i += 1) {
      let next = cursor.get(path[i]);
      if (!(next instanceof Map)) {
        next = new Map();
        cursor.set(path[i], next);
      }
      cursor = next;
    }
    const leaf = path[path.length - 1];
    cursor.set(leaf, (cursor.get(leaf) || 0) + 1);
  }

  // Pauses the caller here while the harness holds this checkpoint for this key,
  // and returns at once otherwise - always, when disabled. It never changes what
  // the caller does next, only when. A paused caller is announced as
  // checkpoint:held, so a test knows the window is open.
  async checkpoint(name, key) {
    if (!this.#enabled || !this.#isHeld(name, key)) return;
    await new Promise((resume) => {
      this.#parked.push({ name, key, resume });
      this.publish('checkpoint:held', { name, key });
    });
  }

  // Whether a caller reaching `name` for `key` now would pause there. For a
  // caller that runs straight through unless held, and so takes the pause only
  // when there is one to take. Always false when disabled.
  isCheckpointHeld(name, key) {
    return this.#enabled && this.#isHeld(name, key);
  }

  // Whether this node drops an app message with this hash on arrival. Always false when disabled.
  isMessageWithheld(hash) {
    return this.#enabled && this.#withheld.has(hash);
  }

  #isHeld(name, key) {
    const keys = this.#holds.get(name);
    return !!keys && (keys.has(ANY_KEY) || keys.has(key));
  }

  // Every caller that reaches `name` for `key` from now on pauses there, until
  // released. ANY_KEY holds it for every key.
  holdCheckpoint(name, key = ANY_KEY) {
    if (!CHECKPOINT_NAMES.has(name)) throw new Error(`No checkpoint named ${name}`);
    if (!this.#holds.has(name)) this.#holds.set(name, new Set());
    this.#holds.get(name).add(key);
  }

  // Drops the hold on `name` for `key` and resumes every caller it was pausing.
  releaseCheckpoint(name, key = ANY_KEY) {
    if (!CHECKPOINT_NAMES.has(name)) throw new Error(`No checkpoint named ${name}`);
    this.#holds.get(name)?.delete(key);
    this.#resumeUnheld();
  }

  releaseAllCheckpoints() {
    this.#holds.clear();
    this.#withheld.clear();
    this.#resumeUnheld();
  }

  #resumeUnheld() {
    const stillHeld = [];
    for (const parked of this.#parked) {
      if (this.#isHeld(parked.name, parked.key)) stillHeld.push(parked);
      else parked.resume();
    }
    this.#parked = stillHeld;
  }

  // POST { name, key, action: 'hold' | 'release' | 'releaseAll' }, or { key, action:
  // 'withholdMessage' | 'releaseMessage' } with an app message hash as the key. 404s when
  // disabled, like the counters.
  checkpointsHandler(req, res) {
    if (!this.#enabled) {
      res.status(404).json({ status: 'error', data: { message: 'Test checkpoints not enabled' } });
      return;
    }
    const { name, key, action } = req.body || {};
    try {
      if (action === 'hold') this.holdCheckpoint(name, key);
      else if (action === 'release') this.releaseCheckpoint(name, key);
      else if (action === 'releaseAll') this.releaseAllCheckpoints();
      else if (action === 'withholdMessage') this.#withheld.add(key);
      else if (action === 'releaseMessage') this.#withheld.delete(key);
      else throw new Error(`Unknown checkpoint action ${action}`);
    } catch (error) {
      res.status(400).json({ status: 'error', data: { message: error.message } });
      return;
    }
    res.json({ status: 'success', data: { parked: this.#parked.map((p) => ({ name: p.name, key: p.key })) } });
  }

  counters() {
    const plain = (value) => {
      if (!(value instanceof Map)) return value;
      const out = {};
      for (const [k, v] of value) out[k] = plain(v);
      return out;
    };
    return plain(this.#counters);
  }

  // State, not facts or cadence - see the rule at the top of this file. The
  // reader is called on every request and never between them. A no-op when
  // disabled, so production holds no reference to it.
  //
  // snapshot('peers', () => ({ outbound: [...], inbound: [...] }))
  snapshot(name, reader) {
    if (!this.#enabled) return;
    this.#snapshots.set(name, reader);
  }

  snapshotHandler(req, res) {
    if (!this.#enabled) {
      res.status(404).json({ status: 'error', data: { message: 'Test state not enabled' } });
      return;
    }
    const { name } = req.params;
    const reader = this.#snapshots.get(name);
    if (!reader) {
      res.status(404).json({ status: 'error', data: { message: `No test state named ${name}` } });
      return;
    }
    try {
      res.json({ status: 'success', data: reader() });
    } catch (err) {
      res.status(500).json({ status: 'error', data: { message: err.message } });
    }
  }

  countersHandler(req, res) {
    if (!this.#enabled) {
      res.status(404).json({ status: 'error', data: { message: 'Test counters not enabled' } });
      return;
    }
    res.json({ status: 'success', data: this.counters() });
  }

  sseHandler(req, res) {
    if (!this.#enabled) {
      res.status(404).json({ status: 'error', data: { message: 'Event stream not enabled' } });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();

    const lastId = parseInt(req.headers['last-event-id'], 10) || 0;
    // A resuming consumer that fell behind the ring is told so, and told how
    // much, before it is handed the survivors. Silence here is what turns a
    // dropped event into a timeout somewhere else entirely.
    const oldestRetained = this.oldestRetainedId();
    if (lastId > 0 && oldestRetained > lastId + 1) {
      sseWrite(res, `event: stream:gap\ndata: ${JSON.stringify({ afterId: lastId, oldestRetainedId: oldestRetained, dropped: oldestRetained - lastId - 1 })}\nid: ${lastId}\n\n`);
    }
    const missed = this.since(lastId);
    for (const entry of missed) {
      sseWrite(res, `event: ${entry.event}\ndata: ${JSON.stringify(entry.data)}\nid: ${entry.id}\n\n`);
    }

    const onEvent = (entry) => {
      sseWrite(res, `event: ${entry.event}\ndata: ${JSON.stringify(entry.data)}\nid: ${entry.id}\n\n`);
    };

    this.on('event', onEvent);

    const keepalive = setInterval(() => {
      sseWrite(res, ': keepalive\n\n');
    }, 15000);

    // The request has already closed once its body is read; the response closes
    // when the client leaves.
    res.on('close', () => {
      this.removeListener('event', onEvent);
      clearInterval(keepalive);
    });
  }
}

const fluxEventBus = new FluxEventBus();
fluxEventBus.FluxEventBus = FluxEventBus;
fluxEventBus.Checkpoint = Checkpoint;

module.exports = fluxEventBus;
