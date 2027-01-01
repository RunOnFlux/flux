// One answer per peer per monitor pass to "are you there, and which folders do
// you hold?"
//
// Both promotion decisions ask that of the same peers on the same endpoint, and
// the reply carries the peer's whole folder list - so the question is per PEER,
// and only its interpretation is per folder. Asked inside the folder loop it
// became per folder as well: the loop is sequential, an unreachable peer costs
// the full timeout, and a node recovering nine synced folders paid that timeout
// nine times. Past three the pass outruns its own 30s interval and the monitor
// drops whole cycles, so promotions, stall detection and error draining stop for
// every folder on the node, not just the slow one.
//
// Answers live exactly as long as the pass that created them. A peer's liveness
// is the one thing here that must not be remembered: carried into the next pass
// it would report a recovered holder as dead, or a dead one as serving, which is
// the judgement this whole path exists to make.
const { performance } = require('perf_hooks');
const axios = require('axios');
const log = require('../../lib/log');
const fluxCommunication = require('../fluxCommunication');
const syncthingService = require('../syncthingService');
const globalState = require('../utils/globalState');
const { extractIp, extractPort, socketAddressesMatch } = require('../utils/socketAddressUtils');
const { nodeSigner, signedRequestTo } = require('../utils/nodeSigner');
const peerIdentityService = require('../peerIdentityService');
const registryManager = require('../appDatabase/registryManager');
const { ABSENCE_GRACE_MS } = require('../utils/appConstants');
const askedFolders = require('./askedFolders');

// Bounded because this runs on the pass a node is about to promote, and a slow
// peer must not hold the promotion open.
const PROBE_TIMEOUT_MS = 10 * 1000;

// What a node answers while it still cannot say who its peers are: alive, and not able
// to answer this yet. Distinguished from every other status because it is the one that
// means "ask me again", and the caller blocks a promotion on it.
const SERVICE_UNAVAILABLE = 503;
// What a node answers once its boot has stopped waiting for fluxd to name it: out
// of service, holding no app.
const OUT_OF_SERVICE = 403;

// What proportion of this node's peers must still be answering before it will
// conclude that an unreachable holder is dead rather than that it is itself cut
// off. A proportion, not a count: an absolute floor is a fleet size in disguise,
// and a node holding two peers could never clear one written for a node holding
// twelve - trading a two-hour stall for a permanent one.
//
// This detects total isolation, which is what it claims. It does NOT establish
// that this node is on the majority side of a partial split; no local count can,
// and pretending otherwise is how the second writer gets made.
const MIN_RESPONDING_PEER_FRACTION = 0.5;

/**
 * The signed body that asks a peer for what it holds, or null when this node cannot
 * sign as itself.
 *
 * Signed for ONE recipient, one moment and one call: `target` is the peer being asked,
 * so a body captured in flight cannot be turned on the rest of the fleet, the timestamp
 * is read against the bound every signed Flux broadcast is held to, and `challenge` is
 * the one the answer is signed over, which the body is sent with and the peer verifies
 * the signature over. Built per peer because of the first of those, which is
 * affordable: nothing is probed at all unless a folder is awaiting promotion, so this
 * is a cold start's cost and not a steady state's.
 *
 * @param {string} socketAddr - the peer being asked
 * @param {string} challenge - this call's challenge
 * @param {object|function(number): object} [fields] - what the question carries, which the
 *   signature covers; as a function, of the version it is signed in
 * @returns {Promise<object|null>} Null when this node cannot sign, or signs in version 2
 *   and the list shows no node at `socketAddr` to name as the recipient.
 */
async function signedPeerRequest(socketAddr, challenge, fields = {}) {
  const signer = await nodeSigner();
  if (!signer) return null;
  return signedRequestTo(signer, socketAddr, {
    target: socketAddr, timestamp: Date.now(), challenge, ...(typeof fields === 'function' ? fields(signer.version) : fields),
  });
}

/**
 * What the question carries of the folders this node asks its peers about
 * (askedFolders): the folders, each with since when, and this node's own address, as
 * a peer answers for a folder only to a holder of its app at the address the question
 * comes from. Nothing while no folder is named or the address is not given.
 * @param {string} [localSocketAddr] This node's socket address.
 * @returns {object|function(number): object} As signedPeerRequest takes its fields.
 */
function namedFolders(localSocketAddr) {
  const asked = askedFolders.named();
  if (!localSocketAddr || !Object.keys(asked).length) return {};
  // A version 2 request's `from` is its signer's collateral, so the address goes as `asker`.
  return (version) => ({ asked, [version === 2 ? 'asker' : 'from']: localSocketAddr });
}

/**
 * A peer's answer as the callers read it.
 * @param {object} answer The `data` of the reply.
 * @returns {{reachable: boolean, answerable: boolean, ready: boolean, folders: string[], holding: object, seeding: object, notLookedAt: string[], heldOut: string[], volumeGone: string[], published: object, asked: object, answersNamedFolders: boolean}}
 */
function readAnswer(answer) {
  // A peer that has not completed its first monitor pass cannot tell "I hold
  // nothing" from "I have not looked", so its empty list is not a clearance.
  const ready = answer?.ready === true;
  const folders = Array.isArray(answer?.folders) ? answer.folders : [];
  // Absent on a peer too old to publish it, and on one that would not serve it to
  // this caller. Both read as "claims nothing" - the answer that node's behaviour has
  // always amounted to.
  const holding = (answer && typeof answer.holding === 'object' && answer.holding) || {};
  // Where the peer stands in deciding a cold-start seed, per folder. Absent reads as
  // nowhere, for the same reasons.
  const seeding = (answer && typeof answer.seeding === 'object' && answer.seeding) || {};
  // The folders the peer holds and has not yet measured. Absent on a peer too old to
  // say, which reads as none, as that node's answer always has.
  const notLookedAt = Array.isArray(answer?.notLookedAt) ? answer.notLookedAt : [];
  // The folders the peer cannot seed because their volume will not mount, with the
  // volume's image on the node (heldOut) or gone (volumeGone). Absent on a peer too
  // old to say, which reads as none, as that node's answer always has.
  const heldOut = Array.isArray(answer?.heldOut) ? answer.heldOut : [];
  const volumeGone = Array.isArray(answer?.volumeGone) ? answer.volumeGone : [];
  // What each folder the peer sends holds in the index, in file bytes. Absent on a peer
  // too old to say and on one that would not serve it to this caller: no evidence.
  const published = (answer && typeof answer.published === 'object' && answer.published) || {};
  // What the peer says of the folders this node named in the question (askedFolders),
  // by folder. Absent for a folder it does not answer for, and on a peer too old to
  // answer for any: nothing is known of that folder there.
  const asked = (answer && typeof answer.asked === 'object' && answer.asked) || {};
  // Whether the peer answers for named folders at all. One that does says so to every
  // node that asks, with no folder when it answers for none; one whose answer carries
  // no `asked` is on a release that does not know the question.
  const answersNamedFolders = Boolean(answer && typeof answer.asked === 'object' && answer.asked);
  return {
    reachable: true, answerable: true, ready, folders, holding, seeding, notLookedAt, heldOut, volumeGone, published, asked, answersNamedFolders,
  };
}

// Answered, and what it answered is that it is not ready - which findPeerBlocking
// Promotion blocks on, where a peer it merely cannot ask does not. The difference
// decides whether this node seeds while that one is still starting, and that node
// may be the one holding the copy.
function notReady() {
  return {
    reachable: true, answerable: true, ready: false, folders: [], holding: {}, seeding: {}, notLookedAt: [], heldOut: [], volumeGone: [],
  };
}

/**
 * Ask one peer what it is holding.
 *
 * The outcomes the callers need to tell apart:
 *
 *   REACHABLE AND ANSWERABLE - the peer replied with an answer. `ready` and
 *   `folders` carry it.
 *
 *   REACHABLE BUT NOT ANSWERABLE - the peer replied with an error status. It is
 *   alive, and that is the half that matters most: a peer that answered anything
 *   is not a peer that has died, and treating it as dead drops a live holder out
 *   of the election. It cannot answer THIS question - the endpoint is new, so
 *   every node that has not been upgraded yet replies 404 - and that is not the
 *   same as "has not looked yet": an older peer will never grow the endpoint, so
 *   it never resolves the way an unready peer does.
 *
 *   NOT REACHABLE - no reply at all. Whether the peer is dead or this node is cut
 *   off is the question its callers then have to answer.
 *
 *   MISROUTED - a different node answered at the address. Reachable and not
 *   answerable, and flagged `misrouted` so a caller can tell it from an old peer.
 *
 *   UNPROVEN - a reply that does not prove it came from a peer that can prove who
 *   it is. Reachable and not answerable, and flagged `unproven`: it came from
 *   somewhere else, and says nothing of the peer.
 *
 * @param {string} socketAddr Peer socket address
 * @param {string} [localSocketAddr] This node's socket address, sent with the folders
 *   it asks its peers about.
 * @returns {Promise<{reachable: boolean, answerable: boolean, misrouted?: boolean, unproven?: boolean, ready: boolean, folders: string[], holding: object, seeding: object, notLookedAt: string[], heldOut: string[], volumeGone: string[]}>}
 */
async function probePeer(socketAddr, localSocketAddr) {
  const ip = extractIp(socketAddr);
  const port = extractPort(socketAddr);
  const { IdentityVerdict, AnswerPurpose } = peerIdentityService;

  // Signed both ways. The request, because `holding` is the tenant's data and the
  // peer serves it to a node or to the Flux team and to nobody else; a node that
  // cannot sign as itself asks without it and is answered without `holding`. The
  // answer, over a challenge only this call carries, because every answer here is
  // filed as this peer's.
  const asked = await peerIdentityService.askSigned(
    socketAddr,
    '/apps/promotedfolders',
    AnswerPurpose.PROMOTED_FOLDERS,
    async (challenge) => (await signedPeerRequest(socketAddr, challenge, namedFolders(localSocketAddr))) ?? {},
    { timeout: PROBE_TIMEOUT_MS },
  );

  if (asked.verdict === IdentityVerdict.VERIFIED) return readAnswer(asked.answer);
  if (asked.verdict === IdentityVerdict.MISROUTED) {
    log.info(`peerFolderLiveness - a call to ${ip} was answered by ${asked.answeredAs}; nothing it holds is known`);
    return {
      reachable: true, answerable: false, misrouted: true, ready: false, folders: [], holding: {}, seeding: {}, notLookedAt: [], heldOut: [], volumeGone: [],
    };
  }
  if (asked.verdict === IdentityVerdict.UNREACHABLE) {
    log.info(`peerFolderLiveness - could not read ${ip}: ${asked.reason}`);
    return {
      reachable: false, answerable: false, ready: false, folders: [], holding: {}, seeding: {}, notLookedAt: [], heldOut: [], volumeGone: [],
    };
  }

  // 503 IS AN ANSWER, and a blocker, so it needs no proof: a node that cannot yet
  // say who its peers are refuses rather than waiting, so it can say so in
  // milliseconds.
  if (asked.status === SERVICE_UNAVAILABLE) {
    log.info(`peerFolderLiveness - ${ip} is up and not ready yet`);
    return notReady();
  }
  // Out of service: its boot removed every app it held.
  if (asked.status === OUT_OF_SERVICE) {
    log.info(`peerFolderLiveness - ${ip} is out of service and holds no folder`);
    return readAnswer({ ready: true, folders: [] });
  }
  if (!asked.mayReadUnsigned) {
    log.info(`peerFolderLiveness - a reply from ${ip} does not prove it came from that node; nothing it holds is known`);
    return {
      reachable: true, answerable: false, unproven: true, ready: false, folders: [], holding: {}, seeding: {}, notLookedAt: [], heldOut: [], volumeGone: [],
    };
  }

  // A peer that cannot prove who it is at all is read unsigned: its reply when it
  // had the route, and the open GET when it did not.
  if (asked.status >= 200 && asked.status < 300) return readAnswer(asked.data?.data);
  try {
    const response = await axios.get(`http://${ip}:${port}/apps/promotedfolders`, { timeout: PROBE_TIMEOUT_MS });
    return readAnswer(response.data?.data);
  } catch (error) {
    // error.response exists only when the peer sent one, so this separates a
    // reply we cannot use from no reply at all.
    if (error.response) {
      if (error.response.status === SERVICE_UNAVAILABLE) {
        log.info(`peerFolderLiveness - ${ip} is up and not ready yet`);
        return notReady();
      }
      log.info(`peerFolderLiveness - ${ip} answered ${error.response.status} and cannot say which folders it holds`);
      return {
        reachable: true, answerable: false, ready: false, folders: [], holding: {}, seeding: {}, notLookedAt: [], heldOut: [], volumeGone: [],
      };
    }
    log.info(`peerFolderLiveness - could not read ${ip}: ${error.message}`);
    return {
      reachable: false, answerable: false, ready: false, folders: [], holding: {}, seeding: {}, notLookedAt: [], heldOut: [], volumeGone: [],
    };
  }
}

/**
 * A pass's view of its peers. Every peer is asked at most once; `prewarm` asks a
 * whole set at once so the pass pays one timeout rather than one per folder, and
 * `read` answers from that set or asks on demand for a peer it did not cover.
 * Both share one map of in-flight requests, so a peer is never asked twice even
 * when the two paths race.
 * @param {string} [localSocketAddr] This node's socket address: given, each peer is
 *   also asked about the folders this node names (askedFolders).
 * @returns {{read: Function, reread: Function, prewarm: Function, localConnectivity: Function}}
 */
function createPeerFolderLiveness(localSocketAddr) {
  const answers = new Map();
  let connectivity = null;

  const read = (socketAddr) => {
    if (!answers.has(socketAddr)) answers.set(socketAddr, probePeer(socketAddr, localSocketAddr));
    return answers.get(socketAddr);
  };

  return {
    read,

    /**
     * Ask a peer again, now, and keep the new answer for the rest of the pass. For a
     * decision that has to see what the peer is doing at the moment it is made,
     * which the answer the pass opened with may predate.
     * @param {string} socketAddr Peer socket address
     * @returns {Promise<object>} As read.
     */
    reread(socketAddr) {
      answers.set(socketAddr, probePeer(socketAddr, localSocketAddr));
      return answers.get(socketAddr);
    },

    /**
     * Ask every given peer at once. Duplicates collapse, and a peer already read
     * is not asked again.
     * @param {Iterable<string>} socketAddrs Peer socket addresses
     * @returns {Promise<void>}
     */
    async prewarm(socketAddrs) {
      await Promise.all([...new Set(socketAddrs)].map((addr) => read(addr)));
    },

    /**
     * Whether this node can still see the fleet, decided once for the pass. Two
     * folders in one pass must not reach opposite conclusions about whether the
     * silence is a peer's or this node's own.
     * @returns {{connected: boolean, responding: number, total: number}}
     */
    localConnectivity() {
      if (connectivity === null) {
        const { responding, total } = fluxCommunication.peerResponsiveness();
        // No peers at all is not evidence of health: this node holds an app whose
        // other holders exist, so having nobody to talk to is itself the isolation
        // case.
        const connected = total > 0 && responding >= Math.ceil(total * MIN_RESPONDING_PEER_FRACTION);
        connectivity = { connected, responding, total };
      }
      return connectivity;
    },
  };
}

// How long this node's syncthing must have been up before a peer it was once
// connected to, and has not reconnected to since, counts as gone: the time the
// network gives a node to come back from a restart. A live peer redials within
// a minute or two.
const RECONNECT_GRACE_MS = ABSENCE_GRACE_MS;

// The syncthing start time this FluxOS last read, and when it first read it on
// its own monotonic clock: never earlier than that syncthing started, and not
// moved when the system clock is stepped, as it is on a node that booted with
// a wrong clock and then synced it.
let observedSyncthing = { startTime: null, atMs: 0 };

/**
 * How long this FluxOS has known the syncthing that started at `startTime`.
 * @param {string} startTime syncthing's own start time, as it reports it
 * @returns {number} milliseconds
 */
function msSinceSyncthingObserved(startTime) {
  const now = performance.now();
  if (observedSyncthing.startTime !== startTime) observedSyncthing = { startTime, atMs: now };
  return now - observedSyncthing.atMs;
}

const PeerConnection = Object.freeze({
  CONNECTED: 'connected',
  DISCONNECTED: 'disconnected',
  UNKNOWN: 'unknown',
});

/**
 * Why this node cannot hear a peer. `GONE` is the only answer that authorises
 * acting on the silence; the others are reasons to leave the peer alone.
 */
const SilenceVerdict = Object.freeze({
  GONE: 'gone',
  CONNECTION_ALIVE: 'connectionAlive',
  NO_EVIDENCE: 'noEvidence',
  RESTARTING: 'restarting',
  LOCALLY_ISOLATED: 'locallyIsolated',
});

/**
 * Whether a peer announced a shutdown less than ABSENCE_GRACE_MS ago and has
 * not announced its apps running since: the time the network gives it to come
 * back from a reboot, before its locations expire.
 * @param {string} peerIp The peer's socket address
 * @returns {Promise<boolean|null>} null when the announcements cannot be read
 */
async function announcedShutdown(peerIp) {
  const departing = await registryManager.shuttingDownNodes().catch(() => null);
  if (!Array.isArray(departing)) return null;
  return departing.some((address) => socketAddressesMatch(address, peerIp));
}

/**
 * The syncthing device id this node knows the peer by, or null.
 *
 * @param {string} peerIp
 * @returns {Promise<string|null>}
 */
async function peerDeviceId(peerIp) {
  const name = `${extractIp(peerIp)}:${extractPort(peerIp)}`;
  const cached = globalState.syncthingDevicesIDCache.get(name);
  if (cached) return cached;

  // That cache is in-memory and is filled by asking the PEER, so it is empty for
  // exactly the peer this matters for: one that died while this node's own process
  // was restarting, and can no longer be asked anything. This node's syncthing
  // holds the answer on disk - the monitor configured the device under this same
  // name while the peer was still up, and that config outlives both processes.
  // Left unread, the node with a perfectly good local record would report itself
  // ignorant and hold a start for as long as the dead peer's location record lives.
  const devices = await syncthingService.getConfigDevices().catch(() => null);
  if (!Array.isArray(devices)) return null;
  return devices.find((device) => device.name === name)?.deviceID ?? null;
}

/**
 * This node's syncthing's view of its own connection to a peer, for one
 * folder: PeerConnection.CONNECTED, DISCONNECTED, or UNKNOWN.
 *
 * FluxOS and syncthing are separate processes on that peer and fail
 * independently, so silence from its API is not evidence that it has stopped
 * writing - a FluxOS restart takes the API away for tens of seconds while
 * syncthing and the container carry on. A live sync connection IS evidence:
 * syncthing reports remoteState 'valid' only for a device whose connection is
 * open, and clears it the moment the connection closes.
 *
 * The three answers are kept apart because a silence may be acted on only with
 * evidence. 'disconnected' is an answer - this node's syncthing was asked
 * about the device and does not consider it connected. 'unknown' is the
 * absence of one - the peer's device is in neither this node's cache nor its
 * syncthing's own device config, this node's syncthing did not answer, or it
 * has never been connected to the device. A connection that was never up says
 * nothing about the peer: a node placed minutes ago may not have reached it
 * yet, and reading that as a closed connection would let it start beside a
 * primary whose FluxOS is only restarting. Nor does a connection this node's
 * syncthing closed by pausing the device, as a syncthing started paused does
 * with every device until the monitor resumes them. A connection that closed
 * before this node's syncthing last started is 'disconnected' only once this
 * FluxOS has known that syncthing for RECONNECT_GRACE_MS and the peer has not
 * reconnected to it.
 * Collapsing 'unknown' into 'disconnected' would let the one node with the
 * least knowledge authorise a second writer.
 *
 * The peer's own syncthing API is not reachable - it binds to localhost - and
 * does not need to be. This is local state, maintained by the connection
 * itself.
 *
 * @param {string} folderId Folder id, always passed explicitly: the completion
 *   endpoint's aggregate form never sets remoteState and reports 'unknown'.
 * @param {string} peerIp
 * @returns {Promise<string>} One of PeerConnection
 */
async function peerSyncthingConnection(folderId, peerIp) {
  const deviceId = await peerDeviceId(peerIp);
  if (!deviceId) return PeerConnection.UNKNOWN;

  const completion = await syncthingService.getDbCompletion({
    folder: folderId,
    device: deviceId,
  }).catch(() => null);

  if (!completion) return PeerConnection.UNKNOWN;
  if (completion.remoteState === 'valid') return PeerConnection.CONNECTED;

  // A device this node's syncthing has paused is disconnected by this node, not
  // by the peer; a config that cannot be read cannot rule that out.
  const devices = await syncthingService.getConfigDevices().catch(() => null);
  if (!Array.isArray(devices)) return PeerConnection.UNKNOWN;
  if (devices.find((device) => device.deviceID === deviceId)?.paused) return PeerConnection.UNKNOWN;

  const stats = await syncthingService.getDeviceStats().catch(() => null);
  const lastSeen = Date.parse(stats?.[deviceId]?.lastSeen);

  // Both times are rounded down to the second, so a connection closed as the
  // previous syncthing stopped can read the same second as this one's start;
  // only a later second is a closing this syncthing saw.
  const status = await syncthingService.getSystemStatus().catch(() => null);
  const startedAt = Date.parse(status?.startTime);
  if (!(startedAt > 0)) return PeerConnection.UNKNOWN;
  if (lastSeen > startedAt) return PeerConnection.DISCONNECTED;

  // One that closed before this syncthing started says nothing at first: a
  // syncthing that has just started has not reconnected to anyone. A peer that
  // has still not reconnected once the grace has passed is gone. One never
  // connected, which syncthing records as 1970, may be a node placed minutes
  // ago that has not reached this one yet.
  if (lastSeen > 0 && msSinceSyncthingObserved(status.startTime) > RECONNECT_GRACE_MS) {
    return PeerConnection.DISCONNECTED;
  }
  return PeerConnection.UNKNOWN;
}

/**
 * What a peer's silence is worth as evidence that it has stopped: one of
 * SilenceVerdict. The caller has already established the silence - this
 * answers only whether it may be acted on.
 *
 * Two decisions rest on this and they ask it identically: dropping a dead
 * holder out of the election, and starting a container a peer may still be
 * running. Both turn a silence into an action over a shared volume, so both
 * owe the same proof.
 *
 * Silence alone is never enough. The verdict needs this node's own syncthing
 * to have been asked about the peer's device and to have answered that it is
 * not connected, AND this node to still be able to see the fleet - a node
 * whose peers have all gone quiet is the one that fell over, and the peer is
 * very likely still serving on the other side of the split.
 *
 * A peer that announced its shutdown is rebooting until ABSENCE_GRACE_MS has
 * passed: its closed connection is the reboot, and a node back within that
 * time keeps what it holds. Once it has passed, the closed connection is
 * evidence again.
 *
 * @param {string} folderId
 * @param {string} peerIp
 * @param {Object} liveness This pass's peer view
 * @returns {Promise<string>} One of SilenceVerdict
 */
async function silenceVerdict(folderId, peerIp, liveness) {
  const connection = await peerSyncthingConnection(folderId, peerIp);
  if (connection === PeerConnection.CONNECTED) return SilenceVerdict.CONNECTION_ALIVE;
  if (connection === PeerConnection.UNKNOWN) return SilenceVerdict.NO_EVIDENCE;
  const shutdown = await announcedShutdown(peerIp);
  if (shutdown === null) return SilenceVerdict.NO_EVIDENCE;
  if (shutdown) return SilenceVerdict.RESTARTING;
  if (!liveness.localConnectivity().connected) return SilenceVerdict.LOCALLY_ISOLATED;
  return SilenceVerdict.GONE;
}

module.exports = {
  createPeerFolderLiveness,
  signedPeerRequest,
  peerDeviceId,
  silenceVerdict,
  SilenceVerdict,
  PROBE_TIMEOUT_MS,
  MIN_RESPONDING_PEER_FRACTION,
  RECONNECT_GRACE_MS,
};
