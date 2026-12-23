/* eslint-disable no-underscore-dangle */
const config = require('config');
const hash = require('object-hash');
const WebSocket = require('ws');
const log = require('../lib/log');
const { callerAddress } = require('./utils/apiSocket');
const serviceHelper = require('./serviceHelper');
const messageStore = require('./appMessaging/messageStore');
const heldAppMessages = require('./appMessaging/heldAppMessages');
const dbHelper = require('./dbHelper');
const messageVerifier = require('./appMessaging/messageVerifier');
const admissionQuorum = require('./appMessaging/admissionQuorum');
const verificationHelper = require('./verificationHelper');
const daemonServiceMiscRpcs = require('./daemonService/daemonServiceMiscRpcs');
const daemonNodeKey = require('./daemonService/daemonNodeKey');
const fluxCommunicationMessagesSender = require('./fluxCommunicationMessagesSender');
const policyStore = require('./policyStore');
const setSync = require('./setSync');
const nodeOperators = require('./nodeOperators');
const fluxCommunicationUtils = require('./fluxCommunicationUtils');
const ownCollateral = require('./utils/ownCollateral');
const fluxNetworkHelper = require('./fluxNetworkHelper');
const arcaneLink = require('./arcaneLink');
const messageHelper = require('./messageHelper');
const { peerManager, PEER_SOURCE, CLOSE_CODES } = require('./utils/peerState');
const { RUNNING_EXPIRY_MS, isArcane } = require('./utils/appConstants');
const cacheManager = require('./utils/cacheManager').default;
const networkStateService = require('./networkStateService');
const fluxnodeAddressRecord = require('./fluxnodeAddressRecord');
const daemonServiceFluxnodeRpcs = require('./daemonService/daemonServiceFluxnodeRpcs');
const nodeConfirmationService = require('./nodeConfirmationService');
const {
  extractIp, extractPort, normalizeSocketAddress, parseSocketAddress, socketAddressesMatch,
} = require('./utils/socketAddressUtils');
const registryManager = require('./appDatabase/registryManager');
const fluxEventBus = require('./utils/fluxEventBus');
const { appSyncEvents, EVENTS: SYNC_EVENTS } = require('./utils/appSyncEvents');
const { INTENT } = require('./utils/messageIntent');
const {
  ROUTE, register, declaredIntent, declaredRelayCapability, handlerFor, isOrdered,
} = require('./utils/messageRoutes');

const {
  announcementSeen, announcementStore, announcementPeers,
} = cacheManager;
// The hashes of app messages being handled from copies that cannot settle them (see
// dispatchFluxMessage), each only while its copy is handled.
const unsettledInHand = new Set();

/* const LRUTest = {
  max: 25000000, // 25M
  ttl: 60 * 60 * 1000, // 1h
  maxAge: 60 * 60 * 1000, // 1h
};

const testListCache = new LRUCache(LRUTest); */

const {
  FluxPeerManager, DIRECTION, FLUX_VERSION, FLUX_CAPABILITIES, isValidPeerKey,
} = require('./utils/FluxPeerManager');
const { NetworkStateManager } = require('./utils/networkStateManager');
const {
  arrivedAuthenticated, EPHEMERAL_HEADER,
} = require('./utils/FluxPeerSocket');
const { NAK_REASON, buildSyncSignatureMessage, buildSyncSignatureMessageV2 } = require('./utils/peerCodec');
const { networkHealthMonitor } = require('./utils/NetworkHealthMonitor');
const announcementFetch = require('./utils/announcementFetch');
const networkPath = require('./utils/networkPath');
const { nodeSigner } = require('./utils/nodeSigner');
const ephemeralAdmission = require('./ephemeralAdmission');
const { envelopeOf, signedBroadcast, signerName } = require('./utils/fluxBroadcastHelper');
const { wellFormed } = require('./utils/broadcastShape');
const globalState = require('./utils/globalState');
const verifyPool = require('./utils/verifyPool');
const tempMessageHold = require('./appMessaging/tempMessageHold');
const sessionRevocations = require('./sessionGrants/sessionRevocations');
const appInstructions = require('./appInstructions/appInstructions');

// The random peers discovery keeps beyond the deterministic ring (fluxapps).
const DISCOVERY = {
  maxOutbound: config.fluxapps.discoveryMaxOutbound ?? 14,
  minUniqueOutboundIps: config.fluxapps.discoveryMinUniqueOutboundIps ?? 9,
  maxInbound: config.fluxapps.discoveryMaxInbound ?? 12,
  minUniqueInboundIps: config.fluxapps.discoveryMinUniqueInboundIps ?? 5,
  maxIterations: config.fluxapps.discoveryMaxIterations ?? 100,
  connectionDelayMs: config.fluxapps.discoveryConnectionDelayMs ?? 500,
};

// The broadcast type each signed event of a sync response carries.
const SIGNED_EVENT_TYPES = new Map([
  ['apprunning', 'fluxapprunning'],
  ['sigterm', 'fluxnodesigterm'],
  ['appremoved', 'fluxappremoved'],
  ['ipchanged', 'fluxipchanged'],
]);

// How many events of a sync response are carried through verification and
// storage together. A response holds up to 2500, and each event fans out into a
// database operation per app it reports, so the whole response is never held at
// once.
const SYNC_EVENTS_PER_SLICE = 250;

/**
 * To handle temporary app messages.
 * @param {object} message Message.
 * @param {string} fromIP Sender's IP address.
 * @param {string} port Sender's node Api port.
 */
async function handleAppMessages(message, fromIP, port) {
  try {
    const authenticated = arrivedAuthenticated(message);
    if (admissionQuorum.takeRelay(message.data?.hash, authenticated)) return;
    if (await tempMessageHold.isPaidAndMissing(message.data?.hash)) {
      await messageStore.storeAppTemporaryMessage(message.data, { frame: message, authenticated });
      return;
    }
    await tempMessageHold.hold([{ message: message.data, authenticated, relay: { message, from: `${fromIP}:${port}` } }]);
  } catch (error) {
    // Held and written again (heldAppMessages).
    if (dbHelper.isDatabaseError(error)) throw error;
    // Not kept, so a copy from another peer has to be let through.
    announcementSeen.delete(hash(message.data));
    log.error(error);
    fluxEventBus.publish('network:appmessageRefused', {
      hash: message.data?.hash, type: message.data?.type, name: message.data?.appSpecifications?.name, reason: error.message,
    });
  }
}

const APP_MESSAGE_TYPES = new Set(['zelappregister', 'zelappupdate', 'fluxappregister', 'fluxappupdate']);

/**
 * An unpaid app message an authenticated peer proposes (admissionQuorum): check
 * it as any network message is checked, hold it pending, and write and relay it
 * only on that peer's commit.
 * @param {object} msg The proposal: {type, envelope}.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer
 */
async function handleAppProposal(msg, peer) {
  const { envelope } = msg;
  const appHash = envelope?.data?.hash;
  if (!admissionQuorum.isMessageHash(appHash) || !APP_MESSAGE_TYPES.has(envelope.data.type)) return;
  const { RECEIPT_STATE } = admissionQuorum;
  admissionQuorum.sendReceipt(peer, appHash, RECEIPT_STATE.RECEIVED);
  // Its checks read the registry, so a node rebuilding it holds no opinion.
  if (!globalState.appDatabase.ready) {
    admissionQuorum.sendReceipt(peer, appHash, RECEIPT_STATE.REFUSED, 'its registry is not ready');
    return;
  }
  // Only the first proposal of a message runs its checks; every proposer is
  // answered from them.
  if (!admissionQuorum.openProposal(appHash, peer)) return;
  const refuse = (reason) => admissionQuorum.answerProposal(appHash, RECEIPT_STATE.REFUSED, reason);

  const verdict = await fluxCommunicationUtils.verifyFluxBroadcast(envelope);
  if (verdict !== fluxCommunicationUtils.VerifyResult.OK) {
    refuse(`its envelope does not verify: ${verdict}`);
    return;
  }
  if (!fluxCommunicationUtils.verifyTimestampInFluxBroadcast(envelope, Date.now())) {
    refuse('its envelope is outside the broadcast window');
    return;
  }
  if (await messageVerifier.checkAppMessageExistence(appHash) || await messageVerifier.checkAppTemporaryMessageExistence(appHash)) {
    admissionQuorum.answerProposal(appHash, RECEIPT_STATE.HELD);
    return;
  }

  let refusal = null;
  let held = false;
  try {
    const stored = await messageStore.storeAppTemporaryMessage(envelope.data, {
      frame: envelope,
      authenticated: true,
      beforeWrite: async () => {
        await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.ADMISSION_BEFORE_HELD, appHash);
        held = true;
        return admissionQuorum.hold(appHash);
      },
      onRefusal: (reason) => { refusal = reason; },
    });
    if (stored === true) {
      fluxEventBus.publish('network:appmessage', { hash: appHash, type: envelope.data.type, name: envelope.data.appSpecifications?.name });
      announcementSeen.set(hash(envelope.data), true);
      announceToPeers(envelope, peer.key);
    } else if (!held) {
      refuse(refusal ?? (stored instanceof Error ? stored.message : 'not taken'));
    }
  } catch (error) {
    if (held) log.error(error);
    else refuse(error.message);
  }
}

/**
 * The admission protocol's messages, which arrive only in frames carrying a
 * valid link MAC.
 * @param {object} msg
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer
 */
function dispatchLinkMessage(msg, peer) {
  if (msg.type === ARCANE_PEERS_TYPE) {
    // eslint-disable-next-line no-use-before-define
    takeArcanePeers(msg, peer);
  } else if (msg.type === admissionQuorum.PROPOSAL) {
    handleAppProposal(msg, peer).catch((error) => log.error(error));
  } else if (msg.type === admissionQuorum.RECEIPT) {
    admissionQuorum.onReceipt(peer, msg);
  } else if (msg.type === admissionQuorum.COMMIT) {
    admissionQuorum.onCommit(peer, msg);
  }
}

/**
 * What a held message's check came to: passed on while its broadcast is fresh enough for
 * peers to take it, or reported as refused.
 * @param {{message: object, from: string}} held
 * @param {boolean|Error} outcome What the store answered, or the error that refused it.
 * @returns {void}
 */
function settleHeldAppMessage({ message, from }, outcome) {
  if (outcome instanceof Error) {
    fluxEventBus.publish('network:appmessageRefused', {
      hash: message.data?.hash, type: message.data?.type, name: message.data?.appSpecifications?.name, reason: outcome.message,
    });
    return;
  }
  if (outcome !== true) return;
  fluxEventBus.publish('network:appmessage', { hash: message.data.hash, type: message.data.type, name: message.data.appSpecifications?.name });
  if (fluxCommunicationUtils.mayRelay(message)) announceToPeers(message, from);
}

/**
 * The broadcasts of a sync response that are well formed and verify. Rejects when any of them
 * could not be verified because the database did not answer: the response is
 * then not all recorded, and its peer has not answered.
 * @param {object[]} broadcasts
 * @param {string} label
 * @returns {Promise<object[]>}
 */
async function batchVerifyBroadcasts(broadcasts, label) {
  if (broadcasts.length === 0) return [];

  // A broadcast not shaped as its type says is not verified: nothing it carries is taken.
  const shaped = broadcasts.filter((broadcast) => wellFormed(broadcast.data));
  if (shaped.length < broadcasts.length) log.warn(`${label} - ${broadcasts.length - shaped.length} broadcasts are not well formed`);
  if (shaped.length === 0) return [];

  const { VerifyResult } = fluxCommunicationUtils;
  const verdicts = await fluxCommunicationUtils.verifyBroadcasts(shaped, {
    verifySignatures: (items) => verifyPool.verify(items),
  });
  const unreadable = verdicts.filter(({ result }) => result === VerifyResult.UNREADABLE).length;
  if (unreadable > 0) throw new Error(`${label} - ${unreadable} broadcasts could not be verified, the database did not answer`);
  const verified = shaped.filter((broadcast, i) => verdicts[i].result === VerifyResult.OK);
  const refused = Object.entries(fluxCommunicationUtils.countResults(verdicts))
    .filter(([result]) => result !== VerifyResult.OK)
    .map(([result, count]) => `${count} ${result}`);
  if (refused.length) log.warn(`${label} - Verified ${verified.length}/${shaped.length} broadcasts, refused: ${refused.join(', ')}`);
  else log.info(`${label} - Verified ${verified.length}/${shaped.length} broadcasts`);
  return verified;
}

async function handleTempSyncResponse(message, peerSocket) {
  try {
    if (!peerManager.isSyncResponseWanted(peerSocket, 'apptemp')) return;
    const peerKey = peerSocket.key;
    if (!message.data || message.data.type !== 'fluxapptempsync') return;
    const { messages, done, refused } = message.data;
    // A peer that does not yet hold every pending registration says so rather
    // than sending the fraction it has. A refusal is an answer and not a
    // completion - see handleAppRunningSyncResponse.
    if (refused) {
      log.info(`handleTempSyncResponse - ${peerKey} declined: it does not yet hold all of apptemp`);
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_REFUSED, 'apptemp', peerKey);
      return;
    }
    if (!Array.isArray(messages) || messages.length > 2500) return;
    log.info(`handleTempSyncResponse - Received ${messages.length} temp messages from ${peerKey} (done: ${!!done})`);
    const authenticated = arrivedAuthenticated(message);
    try {
      await tempMessageHold.hold(messages.map((msg) => ({ message: msg, authenticated })));
    } catch (err) {
      // What this peer sent is not all kept, so its request ends here and another
      // peer is asked; the rest of its answer is not read.
      log.warn(`handleTempSyncResponse - a write failed, ending ${peerKey}'s request: ${err.message}`);
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, 'apptemp', peerKey);
      return;
    }
    if (done) {
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, 'apptemp', peerKey);
      log.info('handleTempSyncResponse - Sync complete');
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * Ends a peer's request for one stream whose response threw part way: what it
 * sent is not all recorded, so another peer is asked for the stream, and the rest
 * of this answer is not read. A response this node no longer wants has no request
 * to end.
 * @param {{key: string, connectionId?: number}} peerSocket
 * @param {string} handler Names the handler in the log.
 * @param {string} stream utils/syncStreams name
 * @returns {void}
 */
function endUnrecordedRequest(peerSocket, handler, stream) {
  if (!peerManager.isSyncResponseWanted(peerSocket, stream)) return;
  log.warn(`${handler} - the response was not all recorded, ending ${peerSocket.key}'s ${stream} request`);
  appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, stream, peerSocket.key);
}

async function handleAppRunningSyncResponse(message, peerSocket) {
  try {
    if (!message.data || message.data.type !== 'fluxapprunningsync') return;
    if (!peerManager.isSyncResponseWanted(peerSocket, 'apprunning')) return;
    const peerKey = peerSocket.key;
    const { messages, done, refused } = message.data;
    // A peer that says it does not yet hold the stream has ANSWERED, and the
    // answer is not a completion. Marking it declined stops it being asked for
    // this stream again on this connection, which opens a deficit in the
    // stream's pool and gets another peer asked for it.
    if (refused) {
      log.info(`handleAppRunningSyncResponse - ${peerKey} declined: it does not yet hold all of apprunning`);
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_REFUSED, 'apprunning', peerKey);
      return;
    }
    if (!Array.isArray(messages) || messages.length > 2500) return;
    log.info(`handleAppRunningSyncResponse - Received ${messages.length} events from ${peerKey} (done: ${!!done})`);

    // A sync response is processed a slice at a time. Verifying and storing the
    // whole response at once holds the events, their verification copies and the
    // database encoding of every location update in memory together, which is
    // what made a single response cost hundreds of megabytes that were never
    // returned to the OS.
    // Evictions are applied ahead of the other state events, as they were
    // before this response was processed in slices.
    const evictions = [];
    const stateEvents = [];
    // Which apps a node still runs is only known from its newest broadcast in
    // the whole response, so pruning cannot be decided from inside a slice. Only
    // verified broadcasts count - pruning deletes rows, and an unsigned event
    // must never be able to do that.
    const newestByIp = new Map();
    let locationWriteFailed = false;

    await serviceHelper.processInSlices(messages, SYNC_EVENTS_PER_SLICE, async (slice) => {
      const appRunningBroadcasts = [];
      const otherBroadcasts = [];
      const evictedEvents = [];
      for (const event of slice) {
        // A sync event's `type` is its sender's word: only `data` is signed.
        if (event.envelope && event.data?.type !== SIGNED_EVENT_TYPES.get(event.type)) continue;
        if (event.envelope && event.type === 'apprunning') {
          appRunningBroadcasts.push({ ...event.envelope, data: event.data });
        } else if (event.type === 'evicted') {
          // Evicted events lack per-event signatures because they are generated
          // locally by nodeStatusMonitor, which makes non-deterministic HTTP
          // probe decisions about whether a remote node is alive. The
          // isSyncResponseWanted check above ensures only solicited responses are
          // processed, but a compromised confirmed peer we sync from could still
          // include fake evictions. Impact is limited: it reaches the named
          // node's location rows here and on nodes syncing from here, and
          // self-heals on the next apprunning broadcast (≤60 min).
          //
          // The root cause is nodeStatusMonitor itself — it will be replaced by
          // a peer quorum approach where eviction is determined by consensus of
          // signed "peer unreachable" events (3 missed pongs on the WebSocket
          // layer). Once that lands, evicted events will carry verifiable
          // signatures and this path will verify them like all other event types.
          if (typeof event.ip === 'string') evictedEvents.push(event);
        } else if (event.envelope) {
          otherBroadcasts.push(event);
        }
      }

      const verifiedAppRunning = await batchVerifyBroadcasts(appRunningBroadcasts, 'handleAppRunningSyncResponse');

      const otherToVerify = otherBroadcasts.map((e) => ({ ...e.envelope, data: e.data }));
      const verifiedOther = await batchVerifyBroadcasts(otherToVerify, 'handleAppRunningSyncResponse');
      const verifiedOtherSet = new Set(verifiedOther);
      evictions.push(...evictedEvents);
      for (let i = 0; i < otherBroadcasts.length; i++) {
        if (verifiedOtherSet.has(otherToVerify[i])) {
          stateEvents.push(otherBroadcasts[i]);
        }
      }

      for (const broadcast of verifiedAppRunning) {
        const { data } = broadcast;
        if (!data || data.version !== 2 || !Array.isArray(data.apps) || !data.apps.length) continue;
        // Skipped for the same reason messageStore skips it when it builds this
        // map itself: an expired broadcast is not evidence of what an IP is
        // running now. The prune it feeds only deletes rows at or below the
        // broadcast's own timestamp, so an expired one could only ever take
        // already-expired rows - but that is a bound to be read out of another
        // file, and two builders of one input should not need reconciling.
        if (data.broadcastedAt + RUNNING_EXPIRY_MS < Date.now()) continue;
        const seen = newestByIp.get(data.ip);
        if (!seen || data.broadcastedAt > seen.broadcastedAt) {
          newestByIp.set(data.ip, { names: data.apps.map((a) => a.name), broadcastedAt: data.broadcastedAt });
        }
      }

      if (verifiedAppRunning.length > 0) {
        const { stored, writeFailed } = await messageStore.storeBatchAppRunningMessages(verifiedAppRunning);
        if (writeFailed) locationWriteFailed = true;
        log.info(`handleAppRunningSyncResponse - Stored ${stored} of ${verifiedAppRunning.length} verified apprunning events`);
        fluxEventBus.publish('sync:chunkVerified', { syncType: 'apprunning', peer: peerKey, verified: verifiedAppRunning.length, stored });
      }
    });

    if (locationWriteFailed) {
      // What this peer sent is not all recorded, so its request ends here and
      // another peer is asked; the rest of its answer is not read.
      log.warn(`handleAppRunningSyncResponse - a location write failed, ending ${peerKey}'s request`);
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, 'apprunning', peerKey);
      return;
    }
    await messageStore.pruneAppRunningLocations(newestByIp);

    // Applied after every slice, once every apprunning row in the response is
    // stored. Each event removes, shortens or carries only the rows broadcast
    // before it. An eviction's time is createdAt, when the evicting node made it.
    for (const event of [...evictions, ...stateEvents]) {
      if (event.type === 'sigterm') {
        await messageStore.storeAppStateEvent(event.type, { message: event.data, envelope: event.envelope });
        await messageStore.expireLocationsForSigterm(event.data.ip, event.data.broadcastedAt);
      } else if (event.type === 'appremoved') {
        await messageStore.storeAppStateEvent(event.type, { message: event.data, envelope: event.envelope });
        // eslint-disable-next-line no-restricted-syntax
        for (const appName of messageStore.removedAppNames(event.data) ?? []) {
          await messageStore.removeLocationForAppRemoved(event.data.ip, appName, event.data.broadcastedAt);
        }
      } else if (event.type === 'evicted') {
        // no node takes an eviction of the address it holds
        if (!socketAddressesMatch(event.ip, fluxNetworkHelper.getKnownLocalSocketAddress())) {
          await messageStore.applyEviction(event.ip, Date.parse(event.createdAt));
        }
      } else if (event.type === 'ipchanged') {
        await messageStore.storeAppStateEvent(event.type, { message: event.data, envelope: event.envelope });
        if (await messageStore.storeIPChangedMessage(event.data) === true) {
          await arcaneLink.noteMoveTaken(event.data.newIP, signerName(event.envelope), event.data.broadcastedAt + messageStore.IP_CHANGED_VALIDITY_MS);
        }
      }
    }

    if (done) {
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, 'apprunning', peerKey);
      log.info('handleAppRunningSyncResponse - Sync complete');
    }
  } catch (error) {
    log.error(error);
    endUnrecordedRequest(peerSocket, 'handleAppRunningSyncResponse', 'apprunning');
  }
}

async function handleAppInstallingSyncResponse(message, peerSocket) {
  try {
    if (!peerManager.isSyncResponseWanted(peerSocket, 'appinstalling')) return;
    const peerKey = peerSocket.key;
    if (!message.data || message.data.type !== 'fluxappinstallingsync') return;
    const { messages, done, refused } = message.data;
    // A refusal is an answer and not a completion - see handleAppRunningSyncResponse.
    if (refused) {
      log.info(`handleAppInstallingSyncResponse - ${peerKey} declined: it does not yet hold all of appinstalling`);
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_REFUSED, 'appinstalling', peerKey);
      return;
    }
    if (!Array.isArray(messages) || messages.length > 2500) return;
    log.info(`handleAppInstallingSyncResponse - Received ${messages.length} broadcasts from ${peerKey} (done: ${!!done})`);
    let writeFailed = false;
    await serviceHelper.processInSlices(messages, SYNC_EVENTS_PER_SLICE, async (slice) => {
      const verified = await batchVerifyBroadcasts(slice, 'handleAppInstallingSyncResponse');
      if (verified.length === 0) return;
      const stored = await messageStore.storeBatchAppInstallingMessages(verified);
      if (stored.writeFailed) writeFailed = true;
      log.info(`handleAppInstallingSyncResponse - Stored ${stored.stored} of ${verified.length} verified broadcasts`);
      fluxEventBus.publish('sync:chunkVerified', { syncType: 'appinstalling', peer: peerKey, verified: verified.length, stored: stored.stored });
    });
    if (writeFailed) {
      // What this peer sent is not all recorded, so its request ends here and
      // another peer is asked; the rest of its answer is not read.
      log.warn(`handleAppInstallingSyncResponse - a write failed, ending ${peerKey}'s request`);
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, 'appinstalling', peerKey);
      return;
    }
    if (done) {
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, 'appinstalling', peerKey);
      log.info('handleAppInstallingSyncResponse - Sync complete');
    }
  } catch (error) {
    log.error(error);
    endUnrecordedRequest(peerSocket, 'handleAppInstallingSyncResponse', 'appinstalling');
  }
}

async function handleAppInstallingErrorsSyncResponse(message, peerSocket) {
  try {
    if (!peerManager.isSyncResponseWanted(peerSocket, 'apperrors')) return;
    const peerKey = peerSocket.key;
    if (!message.data || message.data.type !== 'fluxappinstallingerrorssync') return;
    const { messages, done, refused } = message.data;
    // A refusal is an answer and not a completion - see handleAppRunningSyncResponse.
    if (refused) {
      log.info(`handleAppInstallingErrorsSyncResponse - ${peerKey} declined: it does not yet hold all of apperrors`);
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_REFUSED, 'apperrors', peerKey);
      return;
    }
    if (!Array.isArray(messages) || messages.length > 2500) return;
    log.info(`handleAppInstallingErrorsSyncResponse - Received ${messages.length} broadcasts from ${peerKey} (done: ${!!done})`);
    let writeFailed = false;
    await serviceHelper.processInSlices(messages, SYNC_EVENTS_PER_SLICE, async (slice) => {
      const verified = await batchVerifyBroadcasts(slice, 'handleAppInstallingErrorsSyncResponse');
      if (verified.length === 0) return;
      const stored = await messageStore.storeBatchAppInstallingErrorMessages(verified);
      if (stored.writeFailed) writeFailed = true;
      log.info(`handleAppInstallingErrorsSyncResponse - Stored ${stored.stored} of ${verified.length} verified broadcasts`);
      fluxEventBus.publish('sync:chunkVerified', { syncType: 'apperrors', peer: peerKey, verified: verified.length, stored: stored.stored });
    });
    if (writeFailed) {
      // What this peer sent is not all recorded, so its request ends here and
      // another peer is asked; the rest of its answer is not read.
      log.warn(`handleAppInstallingErrorsSyncResponse - a write failed, ending ${peerKey}'s request`);
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, 'apperrors', peerKey);
      return;
    }
    if (done) {
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, 'apperrors', peerKey);
      log.info('handleAppInstallingErrorsSyncResponse - Sync complete');
    }
  } catch (error) {
    log.error(error);
    endUnrecordedRequest(peerSocket, 'handleAppInstallingErrorsSyncResponse', 'apperrors');
  }
}

/**
 * A peer's answer to a request for the session revocations: each line is verified
 * and recorded as a gossiped one is (sessionGrants/sessionRevocations.js). A line
 * that does not verify is not recorded and the rest of the answer is taken; one this
 * node could not record ends the request, as for every stream.
 * @param {object} message
 * @param {{key: string, connectionId?: number}} peerSocket
 */
async function handleSessionRevocationsSyncResponse(message, peerSocket) {
  try {
    if (!peerManager.isSyncResponseWanted(peerSocket, 'sessionrevocations')) return;
    const peerKey = peerSocket.key;
    if (!message.data || message.data.type !== 'fluxsessionrevocationssync') return;
    const { messages, done, refused } = message.data;
    // A refusal is an answer and not a completion - see handleAppRunningSyncResponse.
    if (refused) {
      log.info(`handleSessionRevocationsSyncResponse - ${peerKey} declined: it does not yet hold all of sessionrevocations`);
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_REFUSED, 'sessionrevocations', peerKey);
      return;
    }
    if (!Array.isArray(messages) || messages.length > 2500) return;
    let skipped = 0;
    for (const { line, sig } of messages) {
      // eslint-disable-next-line no-await-in-loop
      const result = await sessionRevocations.recordRevocation({ line, sig }, { via: 'sync' });
      if (result.outcome === 'refused') skipped += 1;
    }
    if (skipped) log.warn(`handleSessionRevocationsSyncResponse - ${skipped} of ${messages.length} revocations from ${peerKey} did not verify`);
    if (done) {
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, 'sessionrevocations', peerKey);
      log.info('handleSessionRevocationsSyncResponse - Sync complete');
    }
  } catch (error) {
    log.error(error);
    endUnrecordedRequest(peerSocket, 'handleSessionRevocationsSyncResponse', 'sessionrevocations');
  }
}

/**
 * A peer's answer to a request for the app instructions: each is verified against
 * this node's registry and recorded as a gossiped one is (appInstructions). One
 * that does not verify is not recorded and the rest of the answer is taken; one this
 * node could not record ends the request, as for every stream.
 * @param {object} message
 * @param {{key: string, connectionId?: number}} peerSocket
 */
async function handleAppInstructionsSyncResponse(message, peerSocket) {
  try {
    if (!peerManager.isSyncResponseWanted(peerSocket, 'appinstructions')) return;
    const peerKey = peerSocket.key;
    if (!message.data || message.data.type !== 'fluxappinstructionssync') return;
    const { messages, done, refused } = message.data;
    // A refusal is an answer and not a completion - see handleAppRunningSyncResponse.
    if (refused) {
      log.info(`handleAppInstructionsSyncResponse - ${peerKey} declined: it does not yet hold all of appinstructions`);
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_REFUSED, 'appinstructions', peerKey);
      return;
    }
    if (!Array.isArray(messages) || messages.length > 2500) return;
    let skipped = 0;
    for (const signed of messages) {
      // eslint-disable-next-line no-await-in-loop
      const result = await appInstructions.recordInstruction(signed);
      if (result.outcome === 'refused' || result.outcome === 'unready') skipped += 1;
    }
    if (skipped) log.warn(`handleAppInstructionsSyncResponse - ${skipped} of ${messages.length} instructions from ${peerKey} were not recorded`);
    if (done) {
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, 'appinstructions', peerKey);
      log.info('handleAppInstructionsSyncResponse - Sync complete');
    }
  } catch (error) {
    log.error(error);
    endUnrecordedRequest(peerSocket, 'handleAppInstructionsSyncResponse', 'appinstructions');
  }
}

/**
 * Tell peers this node holds a message, and keep it for whichever of them asks.
 *
 * The store is written here rather than at dispatch because this is where a message
 * becomes something a peer can ask for: a request follows an announcement, and only a
 * verified message reaches a handler. The sender keeps what this node creates, the one
 * other thing a peer asks of it.
 * @param {object} message The verified signed envelope, as it will be handed over.
 * @param {string} excludeKey The peer it came from, which has it already.
 */
function announceToPeers(message, excludeKey) {
  const messageHash = hash(message.data);
  announcementStore.set(messageHash, signedBroadcast(message));
  peerManager.broadcastHash(messageHash, excludeKey, announcementPeers.get(messageHash), declaredRelayCapability(message.data.type));
}

/**
 * To handle a node's operator announcement: relayed once it is the node's latest.
 * @param {object} message Message.
 * @param {object} peer The peer it came from.
 */
async function handleNodeOperatorMessage(message, peer) {
  try {
    if (await nodeOperators.receive(message)) announceToPeers(message, peer.key);
  } catch (error) {
    log.error(error);
  }
}

async function handleCheckMessageHashPresent(messageHash, fromIP, port) {
  try {
    // The filter, not the store: the question is whether this node already has the
    // message, and it has plenty it never announced - anything the database already
    // held when it arrived. Asking the store would re-request those.
    const peerKey = `${fromIP}:${port}`;
    const announcers = announcementPeers.get(messageHash) ?? new Set();
    announcers.add(peerKey);
    announcementPeers.set(messageHash, announcers);
    announcementFetch.announced(messageHash, peerKey);
  } catch (error) {
    log.error(error);
  }
}

/**
 * Answer a request for a message by its hash, on the connection that asked: a
 * peer's, or a temporary connection another node opened to ask.
 * @param {string} messageHash Message hash.
 * @param {FluxPeerSocket} peer The connection the request came on.
 */
async function handleRequestMessageHash(messageHash, peer) {
  try {
    // The store, not the filter: this hands the message over, so it needs the message.
    // What a peer can ask for is what this node announced or created, which is exactly
    // what the store holds.
    if (announcementStore.has(messageHash)) {
      const message = announcementStore.get(messageHash);
      if (message) {
        const signer = await nodeSigner();
        const sign = signer ? signer.sign : async () => null;
        peer.send(await networkPath.framed(message, sign, peer.key));
      }
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * Handles an app state broadcast a peer sent. `write` records it and answers whether
 * it is one to pass on; it is passed on while this node may relay it (mayRelay). A
 * database error is passed up, so the dispatcher holds the message and handles it
 * again once the database may write it (heldAppMessages); any other is logged. The
 * message's age was judged when it arrived: a held message handled later is
 * written whatever its age, and relayed only while it may be.
 * @param {object} message The signed broadcast.
 * @param {string} from `ip:port` of the peer it came from.
 * @param {function(): Promise<boolean>} write
 * @returns {Promise<boolean>} Whether it was passed on.
 */
async function handleAppStateBroadcast(message, from, write) {
  try {
    const relayed = (await write()) === true && fluxCommunicationUtils.mayRelay(message);
    if (relayed) announceToPeers(message, from);
    return relayed;
  } catch (error) {
    if (dbHelper.isDatabaseError(error)) throw error;
    log.error(error);
    return false;
  }
}

/**
 * To handle running app messages.
 * @param {object} message Message.
 * @param {string} fromIP Sender's IP address.
 * @param {string} port Sender's node Api port.
 */
async function handleAppRunningMessage(message, fromIP, port) {
  let result = null;
  const relayed = await handleAppStateBroadcast(message, `${fromIP}:${port}`, async () => {
    await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.APPRUNNING, { signedBroadcast: message });
    result = await messageStore.storeAppRunningMessage(message.data);
    if (result instanceof Error) {
      log.warn(`handleAppRunningMessage - not stored, from ${fromIP}:${port} for ${message.data?.ip}: ${result.message}`);
      return false;
    }
    return Boolean(result.rebroadcast);
  });
  // Everything this node did with the message: the entries it wrote, whether it
  // cleared the sender's rows, and whether it passed it on. A message that did
  // none of these, such as a copy of one already stored, publishes nothing.
  if (result && !(result instanceof Error) && (result.written.length || result.cleared || relayed)) {
    fluxEventBus.publish('network:apprunning', {
      ip: message.data.ip,
      apps: result.written,
      cleared: result.cleared,
      relayed,
      at: Date.now(),
    });
  }
}

/**
 * To handle installing app messages.
 * @param {object} message Message.
 * @param {string} fromIP Sender's IP address.
 * @param {string} port Sender's node Api port.
 */
async function handleAppInstallingMessage(message, fromIP, port) {
  await handleAppStateBroadcast(message, `${fromIP}:${port}`, async () => {
    const rebroadcastToPeers = await messageStore.storeAppInstallingMessage(message.data);
    if (rebroadcastToPeers === true) {
      // Version 2 withdraws the sender's claim rather than recording one and
      // arrives through this handler too, so the event names which it was.
      fluxEventBus.publish('network:appinstalling', {
        ip: message.data.ip,
        name: message.data.name,
        withdrawn: message.data.withdrawn === true,
      });
    }
    // The signed claim is what this node serves to peers syncing from it: one that is
    // not recorded is not relayed as though it were.
    await messageStore.storeSignedAppInstallingBroadcast(message);
    return rebroadcastToPeers === true;
  });
}

/**
 * To handle installing error app messages.
 * @param {object} message Message.
 * @param {string} fromIP Sender's IP address.
 * @param {string} port Sender's node Api port.
 */
async function handleAppInstallingErrorMessage(message, fromIP, port) {
  await handleAppStateBroadcast(message, `${fromIP}:${port}`, async () => {
    const rebroadcastToPeers = await messageStore.storeAppInstallingErrorMessage(message.data);
    if (rebroadcastToPeers === true) {
      fluxEventBus.publish('network:appinstallingerror', { ip: message.data.ip, name: message.data.name });
    } else if (rebroadcastToPeers instanceof Error) {
      fluxEventBus.publish('network:appinstallingerrorRefused', { ip: message.data?.ip, name: message.data?.name, reason: rebroadcastToPeers.message });
    }
    await messageStore.storeSignedAppInstallingErrorBroadcast(message);
    return rebroadcastToPeers === true;
  });
}

/**
 * Record this node's own address move the way its peers record it: the signed
 * ipchanged event, and its location rows carried to the new address. Its own
 * broadcast reaches it only if a peer happens to relay it back, so without this
 * the one node that moved would be the one that cannot follow the move - it
 * would read FDM naming its old IP, for the minute or two FDM takes to catch up,
 * as another node holding its primary. Carrying its rows also keeps the
 * runningSince it announces, and with it its place in every app's order.
 * @param {string} oldIp This node's former socket address.
 * @param {string} newIp Its new socket address.
 * @param {number} broadcastedAt When the move was made (ms).
 */
async function recordOwnAddressMove(oldIp, newIp, broadcastedAt) {
  const move = {
    type: 'fluxipchanged', version: 1, oldIP: oldIp, newIP: newIp, broadcastedAt,
  };
  const signed = await fluxCommunicationMessagesSender.serialiseAndSignFluxBroadcast(move);
  if (!signed) {
    log.warn(`recordOwnAddressMove - this node cannot sign as itself; its move from ${oldIp} to ${newIp} is not recorded`);
    return;
  }
  await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.IPCHANGED, {
    message: move, envelope: envelopeOf(JSON.parse(signed)),
  });
  await messageStore.storeIPChangedMessage(move);
}

// A signed copy of a move is re-signed once it is this old, so a peer it reaches
// still has at least half of the relay window (BROADCAST_RELAY_MS) to pass it on.
const OWN_MOVE_RESIGN_MS = fluxCommunicationUtils.BROADCAST_RELAY_MS / 2;

// This node's latest move, while it is told to the network: sent to every peer as
// it connects until this node's fluxd lists the node at the move's new address and
// enough peers have been sent the move (sentToEnoughPeers), which gossip carries on;
// until a later move replaces it; or until it is too old to be applied. A replaced
// move is never sent again. The move keeps its time however often it is signed: that
// time decides which rows it carries and where it falls among the node's moves.
// `recordedLoaded` is whether the moves recorded before this process started have
// been read yet.
let pendingOwnMove = null;
let sendingOwnMoves = false;
let recordedLoaded = true;
let followingNodeKey = false;
let stopListingCheck = null;

/**
 * Sign a move afresh: a new envelope timestamp over the same move.
 * @param {object} move A pending move.
 * @returns {Promise<void>}
 */
async function signOwnMove(move) {
  const signed = await fluxCommunicationMessagesSender.serialiseAndSignFluxBroadcast(move.data);
  if (!signed) return;
  /* eslint-disable no-param-reassign */
  move.signed = signed;
  move.signedAt = Date.now();
  /* eslint-enable no-param-reassign */
}

/**
 * Makes a move the one told to the network, unless the move told already is the
 * same or later.
 * @param {string} oldIp
 * @param {string} newIp
 * @param {number} broadcastedAt
 * @returns {void}
 */
function setPendingOwnMove(oldIp, newIp, broadcastedAt) {
  if (pendingOwnMove && pendingOwnMove.data.broadcastedAt >= broadcastedAt) return;
  if (pendingOwnMove) log.info(`Address move from ${pendingOwnMove.oldIp} to ${pendingOwnMove.newIp} is replaced by the move to ${newIp} - no longer sent`);
  const data = {
    type: 'fluxipchanged', version: 1, oldIP: oldIp, newIP: newIp, broadcastedAt,
  };
  pendingOwnMove = {
    oldIp, newIp, data, signed: null, signedAt: 0, sentTo: new Set(), listed: false,
  };
  // eslint-disable-next-line no-use-before-define
  watchOwnListing();
}

/**
 * Whether a move has been sent to as many peers as the node must hold outgoing
 * connections. A send says nothing of whether the peer took the move: one with no node
 * list yet, or a wrong clock, drops it.
 * @param {object} move A pending move.
 * @returns {boolean}
 */
function sentToEnoughPeers(move) {
  return move.sentTo.size >= config.fluxapps.minOutgoing;
}

/**
 * Stops telling the network of the pending move.
 * @param {string} why
 * @returns {void}
 */
function dropPendingOwnMove(why) {
  if (!pendingOwnMove) return;
  log.info(`Address move from ${pendingOwnMove.oldIp} to ${pendingOwnMove.newIp} ${why} - no longer sent`);
  pendingOwnMove = null;
  // eslint-disable-next-line no-use-before-define
  stopSendingOwnMovesWhenDone();
}

/**
 * Whether this node's fluxd lists the node at `socketAddress`.
 * @param {string} socketAddress
 * @returns {Promise<boolean>}
 */
async function fluxdListsOwnNodeAt(socketAddress) {
  const status = await daemonServiceFluxnodeRpcs.getFluxNodeStatus();
  return status?.status === 'success' && Boolean(status.data?.ip) && socketAddressesMatch(status.data.ip, socketAddress);
}

/**
 * On each node list update while a move is told, notes when this node's fluxd lists
 * the node at its new address, and drops the move once enough peers have been sent it
 * too: from then on gossip carries the move, and the chain proves it to any peer that
 * missed it.
 * @returns {void}
 */
function watchOwnListing() {
  if (stopListingCheck) return;
  stopListingCheck = networkStateService.onUpdated(async () => {
    const move = pendingOwnMove;
    if (!move) return;
    try {
      if (!await fluxdListsOwnNodeAt(move.newIp) || pendingOwnMove !== move) return;
      move.listed = true;
      if (sentToEnoughPeers(move)) dropPendingOwnMove('is listed by the chain and sent to enough peers');
    } catch (error) {
      log.warn(`Whether the chain lists this node at ${move.newIp} cannot be read: ${error.message}`);
    }
  });
}

/**
 * Drops the pending move once it is too old for a peer to apply.
 * @returns {void}
 */
function dropExpiredOwnMove() {
  if (pendingOwnMove && Date.now() - pendingOwnMove.data.broadcastedAt >= messageStore.IP_CHANGED_VALIDITY_MS) {
    dropPendingOwnMove('is too old to be applied');
  }
}

/**
 * The latest move this node signed to the address it holds now, read once fluxd's
 * status has said where the node key is, and again when that changes: a restart
 * between noticing a move and the chain listing it would otherwise leave the network
 * without it. A move to this address that another key signed is the previous
 * holder's. One the chain lists already is sent until enough peers have been sent it.
 */
async function loadRecordedOwnMoves() {
  try {
    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
    // This node's moves were signed under its key in version 1, its collateral in version 2.
    const own = [await fluxNetworkHelper.getFluxNodePublicKey(), ownCollateral.get()].filter(Boolean);
    if (!own.length) return;
    const recorded = await registryManager.addressMovesTo(localSocketAddr);
    const latest = [...recorded].filter(([, { signer }]) => own.includes(signer))
      .reduce((newest, move) => (!newest || move[1].at > newest[1].at ? move : newest), null);
    if (latest) {
      const [oldIp, { to, at }] = latest;
      setPendingOwnMove(oldIp, to, at);
      if (pendingOwnMove?.data.broadcastedAt === at && await fluxdListsOwnNodeAt(localSocketAddr)) pendingOwnMove.listed = true;
    }
    // Only a completed read counts: until then each connecting peer asks again.
    recordedLoaded = true;
  } catch (error) {
    log.warn(`loadRecordedOwnMoves - this node's recorded moves cannot be read: ${error.message}`);
  }
}

/**
 * Send the pending move to a peer that has just connected.
 * @param {string} peerKey
 */
async function sendOwnMovesTo(peerKey) {
  if (!recordedLoaded && daemonNodeKey.get() !== null) await loadRecordedOwnMoves();
  dropExpiredOwnMove();
  const peer = peerManager.get(peerKey);
  const move = pendingOwnMove;
  if (peer && move) {
    try {
      if (!move.signed || Date.now() - move.signedAt > OWN_MOVE_RESIGN_MS) await signOwnMove(move);
      if (move.signed && peer.send(move.signed)) {
        log.info(`Address move from ${move.oldIp} to ${move.newIp} sent to ${peerKey}`);
        move.sentTo.add(peerKey);
        if (move.listed && sentToEnoughPeers(move) && pendingOwnMove === move) dropPendingOwnMove('is listed by the chain and sent to enough peers');
      }
    } catch (error) {
      log.error(`sendOwnMovesTo - the move from ${move.oldIp} to ${move.newIp} could not be sent to ${peerKey}: ${error.message}`);
    }
  }
  // eslint-disable-next-line no-use-before-define
  stopSendingOwnMovesWhenDone();
}

function startSendingOwnMoves() {
  if (sendingOwnMoves) return;
  sendingOwnMoves = true;
  peerManager.on('peerConnected', sendOwnMovesTo);
}

function stopSendingOwnMoves() {
  if (!sendingOwnMoves) return;
  sendingOwnMoves = false;
  peerManager.off('peerConnected', sendOwnMovesTo);
}

/**
 * Stop listening for peers and list updates once nothing is left to send: no move
 * is pending and the recorded ones have been read.
 */
function stopSendingOwnMovesWhenDone() {
  if (!recordedLoaded || pendingOwnMove) return;
  stopSendingOwnMoves();
  if (stopListingCheck) {
    stopListingCheck();
    stopListingCheck = null;
  }
}

/**
 * Tell the network that this node moved. Every connection it holds was made to
 * its old address and carries nothing now, so all of them are dropped; the move
 * replaces any move told before it and goes to each peer as it connects at the
 * new address, until the chain lists the node there and enough peers have been sent it.
 * @param {string} oldIp This node's former socket address.
 * @param {string} newIp Its new socket address.
 * @param {number} broadcastedAt The move's time: when the node's address switched (ms).
 */
function announceOwnAddressMove(oldIp, newIp, broadcastedAt) {
  setPendingOwnMove(oldIp, newIp, broadcastedAt);
  peerManager.dropAllConnections();
  startSendingOwnMoves();
}

// The moves this process recorded as its address switched, not yet told to the
// network.
const ownMovesRecordedAtSwitch = new Set();
const ownMoveKey = (oldIp, newIp, broadcastedAt) => `${normalizeSocketAddress(oldIp)} ${normalizeSocketAddress(newIp)} ${broadcastedAt}`;

/**
 * Whether this node's move from `oldIp` to `newIp` made at `broadcastedAt` is
 * recorded.
 * @param {string} oldIp
 * @param {string} newIp
 * @param {number} broadcastedAt
 * @returns {Promise<boolean>}
 */
async function ownMoveRecorded(oldIp, newIp, broadcastedAt) {
  const recorded = (await registryManager.addressMovesFrom([oldIp])).get(normalizeSocketAddress(oldIp));
  return Boolean(recorded && recorded.at === broadcastedAt && socketAddressesMatch(recorded.to, newIp));
}

/**
 * Record this node's own move as its address switches to the new one, once: the
 * move, stamped with the switch, and every row reported at the old address before
 * it carried to the new one. What serviceManager wires to fluxNetworkHelper's
 * address-recorded seam, which calls it inside the announcement cycle lock.
 * @param {string} oldIp This node's former socket address.
 * @param {string} newIp Its new socket address.
 * @param {number} broadcastedAt The move's time: when the node's address switched (ms).
 */
async function recordOwnAddressMoveAtSwitch(oldIp, newIp, broadcastedAt) {
  if (await ownMoveRecorded(oldIp, newIp, broadcastedAt)) return;
  await recordOwnAddressMove(oldIp, newIp, broadcastedAt);
  ownMovesRecordedAtSwitch.add(ownMoveKey(oldIp, newIp, broadcastedAt));
}

/**
 * Record this node's own move and announce it, once: a move a previous process
 * recorded is left as it is, since the network hears it from the moves sent at
 * startup. What serviceManager wires to fluxNetworkHelper's address-moved seam.
 * @param {string} oldIp This node's former socket address.
 * @param {string} newIp Its new socket address.
 * @param {number} broadcastedAt The move's time: when the node's address switched (ms).
 */
async function handleOwnAddressMove(oldIp, newIp, broadcastedAt) {
  const key = ownMoveKey(oldIp, newIp, broadcastedAt);
  if (await ownMoveRecorded(oldIp, newIp, broadcastedAt)) {
    if (!ownMovesRecordedAtSwitch.has(key)) return;
  } else {
    await recordOwnAddressMove(oldIp, newIp, broadcastedAt);
  }
  ownMovesRecordedAtSwitch.delete(key);
  announceOwnAddressMove(oldIp, newIp, broadcastedAt);
}

/**
 * At startup, send the latest move this node recorded to the address it holds now
 * to each peer as it connects, until the chain lists the node there and enough peers
 * have been sent it.
 */
function announceRecordedOwnMovesWhenConnected() {
  recordedLoaded = false;
  startSendingOwnMoves();
  daemonNodeKey.onKnown(loadRecordedOwnMoves);
  if (followingNodeKey) return;
  followingNodeKey = true;
  daemonNodeKey.onChange(() => {
    recordedLoaded = false;
    startSendingOwnMoves();
    loadRecordedOwnMoves();
  });
}

/**
 * To handle IP changed messages.
 * @param {object} message Message.
 * @param {string} fromIP Sender's IP address.
 * @param {string} port Sender's node Api port.
 */
async function handleIPChangedMessage(message, fromIP, port) {
  await handleAppStateBroadcast(message, `${fromIP}:${port}`, async () => {
    const envelope = envelopeOf(message);
    await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.IPCHANGED, { message: message.data, envelope });
    // storeIPChangedMessage answers true, false for a move too old to apply, or an
    // Error for one it refused - only true is a move worth passing on
    const rebroadcastToPeers = await messageStore.storeIPChangedMessage(message.data);
    if (rebroadcastToPeers === true) {
      fluxEventBus.publish('network:ipchanged', { oldIP: message.data.oldIP, newIP: message.data.newIP });
      await arcaneLink.noteMoveTaken(message.data.newIP, signerName(message), message.data.broadcastedAt + messageStore.IP_CHANGED_VALIDITY_MS);
    }
    return rebroadcastToPeers === true;
  });
}

/**
 * To handle app removed messages.
 * @param {object} message Message.
 * @param {string} fromIP Sender's IP address.
 * @param {string} port Sender's node Api port.
 */
async function handleAppRemovedMessage(message, fromIP, port) {
  await handleAppStateBroadcast(message, `${fromIP}:${port}`, async () => {
    const envelope = envelopeOf(message);
    await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.APPREMOVED, { message: message.data, envelope });
    // storeAppRemovedMessage answers true, false for a removal too old to apply, or
    // an Error for one it refused - only true is a removal worth passing on
    const rebroadcastToPeers = await messageStore.storeAppRemovedMessage(message.data);
    if (rebroadcastToPeers === true) {
      messageStore.removedAppNames(message.data).forEach((name) => fluxEventBus.publish('network:appremoved', { ip: message.data.ip, name }));
    }
    return rebroadcastToPeers === true;
  });
}

/**
 * To handle node sigterm messages: the sender withdraws the locations it announced
 * before it (announcementWithdrawal). Applied whatever its age once taken: its rows
 * are shortened from its broadcast time, so applying it late is still right.
 * @param {object} message Message.
 * @param {string} fromIP Sender's IP address.
 * @param {string} port Sender's node Api port.
 */
/**
 * A session revocation from a peer: recorded, and relayed only if it is new to this
 * node. Recorded whether or not this node's switch admits grants, so it crosses
 * nodes still running with grants off.
 * @param {object} message Message.
 * @param {string} fromIP Sender's IP address.
 * @param {string} port Sender's node Api port.
 */
async function handleSessionRevocation(message, fromIP, port) {
  try {
    const { line, sig } = message.data;
    const result = await sessionRevocations.recordRevocation({ line, sig }, { via: 'gossip' });
    if (result.outcome === 'refused') {
      log.info(`handleSessionRevocation - refused a revocation from ${fromIP}:${port}: ${result.message}`);
      return;
    }
    if (result.outcome !== 'recorded') return;
    if (fluxCommunicationUtils.verifyTimestampInFluxBroadcast(message, Date.now(), 240000)) {
      announceToPeers(message, `${fromIP}:${port}`);
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * An app instruction gossiped by a peer: verified and recorded as one posted to this
 * node is (appInstructions), and announced to this node's peers only when it was new
 * here and is still fresh, so a stale or repeated one goes no further.
 * @param {object} message Message.
 * @param {string} fromIP Sender's IP address.
 * @param {string} port Sender's node Api port.
 */
async function handleAppInstruction(message, fromIP, port) {
  try {
    const result = await appInstructions.recordInstruction(message.data);
    if (result.outcome === 'refused' || result.outcome === 'unready') {
      log.info(`handleAppInstruction - did not record an instruction from ${fromIP}:${port}: ${result.message}`);
      return;
    }
    if (result.outcome !== 'recorded') return;
    if (fluxCommunicationUtils.verifyTimestampInFluxBroadcast(message, Date.now(), 240000)) {
      announceToPeers(message, `${fromIP}:${port}`);
    }
  } catch (error) {
    log.error(error);
  }
}

async function handleNodeSigtermMessage(message, fromIP, port) {
  await handleAppStateBroadcast(message, `${fromIP}:${port}`, async () => {
    const { ip, broadcastedAt } = message.data;
    log.info(`Received SIGTERM notification from node ${ip} (broadcasted at ${new Date(broadcastedAt).toISOString()})`);

    const appsOnNode = await registryManager.appLocationFromEvents({ ip });
    if (!appsOnNode || appsOnNode.length === 0) {
      log.info(`No apps found for node ${ip} in event log view, not rebroadcasting sigterm`);
      return false;
    }
    log.info(`Found ${appsOnNode.length} apps for node ${ip}, updating expiration and rebroadcasting sigterm`);

    const envelope = envelopeOf(message);
    await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.SIGTERM, { message: message.data, envelope });
    fluxEventBus.publish('network:sigterm', { ip });
    await messageStore.expireLocationsForSigterm(ip, broadcastedAt);
    return true;
  });
}

/**
 * Unified message dispatcher for both inbound and outbound peer connections.
 * Handles message validation, cache checking, signature verification, and message type dispatch.
 * Registered as peerManager.messageDispatcher to break circular dependencies.
 * @param {object} msgObj Parsed message object.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peerSocket FluxPeerSocket instance.
 */
// Only an announcement is a fact whose identity is its payload, so only an announcement
// is deduplicated. An ask and an answer are about the two nodes exchanging them, and
// `hash(data)` throws the sender away - see utils/messageIntent for the table.
//
// THE FILTER WAS NEVER WHAT BOUNDED THESE. It keys on the payload, which a peer sending a
// question controls: varying the hash on a fluxapprequest defeats it in one line. What it
// suppresses is accidental duplicates, which is the job it is for. The per-peer bound is
// FluxPeerSocket's inbound token bucket - lruRateLimit(ip:port, 120), applied to every
// frame before dispatch.
//
// That bucket counts messages, not bytes, and a ~60-byte fluxpolicyrequest draws a whole
// bundle back. It is still not a reflection vector: these arrive on an established
// websocket, so the sender cannot be spoofed and receives every byte it asks for. A peer
// can make this node serve it quickly; it cannot make this node serve anyone else. If a
// byte budget is ever wanted it belongs in lruRateLimit, covering every type, not in a
// second counter here.

// How long a broadcast this node could not verify, because its database did
// not answer, waits before it is dispatched again.
const BROADCAST_VERIFY_RETRY_MS = 30 * 1000;

const RECENT_NETWORK_PATHS = 256;
const recentNetworkPaths = [];

/**
 * A corrupted or forged message from a peer, tracked against it with a rolling
 * window: 5 in 10 minutes disconnect it.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peerSocket
 * @param {string} verifyResult
 */
function noteBadMessage(peerSocket, verifyResult) {
  const BAD_MSG_WINDOW = 10 * 60 * 1000;
  const BAD_MSG_THRESHOLD = 5;
  const now = Date.now();
  const cutoff = now - BAD_MSG_WINDOW;
  peerSocket.badMessageTimestamps.push(now);
  while (peerSocket.badMessageTimestamps.length > 0 && peerSocket.badMessageTimestamps[0] < cutoff) {
    peerSocket.badMessageTimestamps.shift();
  }
  // Safety cap — prevent unbounded growth from adversarial peers
  if (peerSocket.badMessageTimestamps.length > 20) {
    peerSocket.badMessageTimestamps = peerSocket.badMessageTimestamps.slice(-10);
  }
  const count = peerSocket.badMessageTimestamps.length;
  log.warn(`Bad message (${verifyResult}) from ${peerSocket.direction} peer ${peerSocket.key}, count: ${count}/10min`);
  if (count >= BAD_MSG_THRESHOLD) {
    log.warn(`Disconnecting ${peerSocket.direction} peer ${peerSocket.key} after ${count} bad messages in 10 minutes`);
    peerSocket.close(peerSocket.closeCodes.badOrigin, 'too many bad messages');
  }
}

/**
 * What a peer has been asked for in the current hashFetchMissWindowMs.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peerSocket
 * @returns {{startedAt: number, misses: number, served: number}}
 */
function fetchRecordOf(peerSocket) {
  const now = Date.now();
  const { fetchRecord } = peerSocket;
  if (now - fetchRecord.startedAt < config.fluxapps.hashFetchMissWindowMs) return fetchRecord;
  Object.assign(fetchRecord, {
    startedAt: now, misses: 0, served: 0,
  });
  return fetchRecord;
}

/**
 * A peer announced a message, did not deliver it when asked, and another peer
 * did. A peer that delivers at all keeps its connection through a burst that
 * outruns it: one that announces and never delivers misses nearly everything.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peerSocket
 */
function noteFetchMiss(peerSocket) {
  const record = fetchRecordOf(peerSocket);
  record.misses += 1;
  const { hashFetchMissesToDisconnect, hashFetchMissesPerServed } = config.fluxapps;
  if (record.misses < hashFetchMissesToDisconnect || record.misses <= hashFetchMissesPerServed * record.served) return;
  log.warn(`Disconnecting ${peerSocket.direction} peer ${peerSocket.key}: ${record.misses} announced messages not delivered, ${record.served} delivered`);
  peerSocket.close(peerSocket.closeCodes.badOrigin, 'announced messages it did not deliver');
}

/**
 * Whether a refused broadcast counts against the peer that sent it. Not where the
 * refusal says nothing of that peer: this node's database not answering
 * (UNREADABLE), version 2 before it is in force, a signer the list does not show
 * (NODE_NOT_FOUND: a list behind the chain, or a move ahead of it), a move the chain
 * has contradicted since it was passed on (MOVE_REFUSED), a time its node signed
 * (MISDATED), and a version 2 signature that does not verify while this node's
 * fluxd is behind the chain. A
 * version 2 certificate names no node key - it is recovered from the signature -
 * so a key the list does not show yet reads as a bad signature; once fluxd is
 * synced its list shows a new key before any node signs under it (runtimeKey
 * KEY_CHANGE_SPREAD_BLOCKS).
 * @param {string} verifyResult
 * @param {number} version The broadcast's.
 * @returns {boolean}
 */
function chargeable(verifyResult, version) {
  const { VerifyResult } = fluxCommunicationUtils;
  if ([VerifyResult.UNREADABLE, VerifyResult.NODE_NOT_FOUND, VerifyResult.MOVE_REFUSED, VerifyResult.MISDATED, VerifyResult.VERSION_NOT_IN_FORCE].includes(verifyResult)) return false;
  if (verifyResult === VerifyResult.BAD_SIGNATURE && version === 2) return daemonServiceMiscRpcs.isDaemonSynced().data.synced === true;
  return true;
}

/**
 * Whether a link handshake frame may be handled: it is signed by a listed node,
 * and it is inside the broadcast window.
 * @param {object} msgObj
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peerSocket
 * @returns {Promise<boolean>}
 */
async function verifyHandshakeFrame(msgObj, peerSocket) {
  const now = Date.now();
  const { VerifyResult } = fluxCommunicationUtils;
  const verifyResult = await fluxCommunicationUtils.verifyFluxBroadcast(msgObj);
  if (verifyResult === VerifyResult.OK) return fluxCommunicationUtils.verifyTimestampInFluxBroadcast(msgObj, now) === true;
  if (chargeable(verifyResult, msgObj.version)) noteBadMessage(peerSocket, verifyResult);
  return false;
}

/**
 * Keeps the path of a message that arrived with one.
 * @param {string} messageHash
 * @param {object} msgObj
 */
function noteNetworkPath(messageHash, msgObj) {
  const path = networkPath.validPath(msgObj.networkPath);
  if (!path.length) return;
  recentNetworkPaths.push({
    hash: messageHash, type: msgObj.data.type, timestamp: msgObj.timestamp, receivedAt: Date.now(), networkPath: path,
  });
  if (recentNetworkPaths.length > RECENT_NETWORK_PATHS) recentNetworkPaths.shift();
}

/**
 * The paths of the messages this node received most recently, each read back
 * from this node and verified.
 * GET /flux/networkpaths
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {Promise<object>} The response.
 */
async function getNetworkPaths(req, res) {
  const ownAddress = peerManager.getOwnSocketAddress();
  const addressesOf = async (pubKey) => [...((await networkStateService.getFluxnodesByPubkey(pubKey))?.keys() ?? [])];
  const paths = await Promise.all(recentNetworkPaths.map(async (received) => ({
    hash: received.hash,
    type: received.type,
    timestamp: received.timestamp,
    receivedAt: received.receivedAt,
    ...await networkPath.readPath(received, ownAddress, addressesOf),
  })));
  return res.json(messageHelper.createDataMessage(paths));
}

// Moves refused as their nodes' own (MOVE_REFUSED), by hash(data), with their signer's
// collateral. A message refused before its signature is checked is not one: anyone can
// put a move's data under a name of their own, and holding that would silence the move.
// A copy of a held one is dropped unverified and unlogged while the chain has not
// confirmed that node again since, and no longer than the move could be applied. A
// confirmation of the node is a change of what proves or refutes the move, and the next
// copy is judged again.
const refusedMoves = new Map();
const REFUSED_MOVES_KEPT = 10_000;
// Listening to the address record while any move is held.
let stopHearingConfirmations = null;

function forgetRefusedMove(messageHash) {
  refusedMoves.delete(messageHash);
  if (!refusedMoves.size && stopHearingConfirmations) {
    stopHearingConfirmations();
    stopHearingConfirmations = null;
  }
}

function onNodesConfirmed(collaterals) {
  const confirmed = new Set(collaterals);
  refusedMoves.forEach(({ collateral }, messageHash) => {
    if (confirmed.has(collateral)) forgetRefusedMove(messageHash);
  });
}

/**
 * Whether a move with `messageHash` stands refused.
 * @param {string} messageHash
 * @returns {boolean}
 */
function moveStandsRefused(messageHash) {
  const refused = refusedMoves.get(messageHash);
  if (!refused) return false;
  if (refused.until > Date.now()) return true;
  forgetRefusedMove(messageHash);
  return false;
}

/**
 * Holds a refused move against its copies, while its signer is listed to hold it by.
 * @param {string} messageHash
 * @param {object} msgObj The refused move.
 * @returns {Promise<void>}
 */
async function holdRefusedMove(messageHash, msgObj) {
  const signer = msgObj.version === 2 ? { from: msgObj.from } : msgObj.pubKey;
  const collateral = await fluxCommunicationUtils.moveSignerCollateral(msgObj.data, signer).catch(() => null);
  if (!collateral) return;
  if (refusedMoves.size >= REFUSED_MOVES_KEPT) forgetRefusedMove(refusedMoves.keys().next().value);
  refusedMoves.set(messageHash, { collateral, until: msgObj.data.broadcastedAt + messageStore.IP_CHANGED_VALIDITY_MS });
  if (!stopHearingConfirmations) stopHearingConfirmations = fluxnodeAddressRecord.onConfirmed(onNodesConfirmed);
}

async function dispatchFluxMessage(msgObj, peerSocket) {
  const codes = peerSocket.closeCodes;
  const {
    timestamp, signature, version, data,
    messageHashPresent, requestMessageHash,
  } = msgObj;
  // Who signed it: a public key in version 1, a collateral with its certificate in version 2.
  const signer = version === 2 && !msgObj.cert ? undefined : signerName(msgObj);

  if (messageHashPresent) {
    if (typeof messageHashPresent !== 'string' || messageHashPresent.length !== 40) {
      try {
        log.info(`Invalid message of type messageHashPresent received from ${peerSocket.direction} peer ${peerSocket.key}. Closing connection`);
        peerSocket.close(codes.invalidMsg, 'Message not valid, disconnect');
      } catch (e) {
        log.error(e);
      }
      return;
    }
    const counter = peerSocket.msgMap.get('newHash');
    peerSocket.msgMap.set('newHash', counter + 1);
    setImmediate(() => handleCheckMessageHashPresent(messageHashPresent, peerSocket.ip, peerSocket.port));
    return;
  }
  if (requestMessageHash) {
    if (typeof requestMessageHash !== 'string' || requestMessageHash.length !== 40) {
      try {
        log.info(`Invalid message of type requestMessageHash from ${peerSocket.direction} peer ${peerSocket.key}. Closing connection`);
        peerSocket.close(codes.invalidMsg, 'Message not valid, disconnect');
      } catch (e) {
        log.error(e);
      }
      return;
    }
    const counter = peerSocket.msgMap.get('requestHash');
    peerSocket.msgMap.set('requestHash', counter + 1);
    setImmediate(() => handleRequestMessageHash(requestMessageHash, peerSocket));
    return;
  }
  if (!signer || !timestamp || !signature || !version || !data) {
    try {
      log.info(`Invalid received from ${peerSocket.direction} peer ${peerSocket.key}. Closing connection`);
      peerSocket.close(codes.invalidMsg, 'Message not valid, disconnect');
    } catch (e) {
      log.error(e);
    }
    return;
  }

  // Also what a NAK names further down, so it is computed for every message.
  const messageHash = hash(msgObj.data);
  if (msgObj.data.type === 'fluxipchanged' && moveStandsRefused(messageHash)) {
    fluxEventBus.count('gossip:refusedMoveCopy', messageHash, peerSocket.ip);
    return;
  }
  // THE FILTER IS FOR MESSAGES THAT REACH THIS NODE BY MORE THAN ONE ROUTE, WHICH IS WHAT
  // MAKES CONTENT THEIR IDENTITY. A relayed announcement arriving three ways is one fact and
  // acting once is the point. Everything else is point to point, so it reaches this node once
  // per peer that sends it, and two peers sending the same bytes are two peers rather than
  // one fact twice. Filtering those on content discards every sender after the first, which
  // for a message whose whole meaning is "ask me" discards the only thing it carries.
  //
  // The TYPE decides, never the message: one that chose for itself could opt out of the
  // filter by saying so, and a relayed type doing that is a flood every honest node joins in.
  //
  // CLAIMED BEFORE VERIFICATION, HELD ONLY BY A MESSAGE THAT EARNED IT. The filter runs first
  // because that is what bounds the cost of verifying a flood of copies. But a message that
  // does not go on to verify was never established as anything, and a hash it leaves behind
  // suppresses the genuine message that hashes the same. So the slot is released on every
  // path that does not reach a handler, and what remains is the window of one signature check
  // rather than the cache's whole ttl.
  //
  // A COPY THAT CANNOT SETTLE THE MESSAGE LEAVES NO MARK. An Arcane node takes an unpaid app
  // message only over an authenticated link (messageStore), so an app message from any other
  // link may be refused for its route alone, which says nothing of the message. Such a copy
  // is still dropped when the message is already marked, and copies like it are handled one
  // at a time, but it never marks the message, so the authenticated copy after it is handled.
  // A copy the harness withholds from this node is dropped as one that never arrived, before it
  // marks the message seen.
  if (APP_MESSAGE_TYPES.has(msgObj.data.type) && fluxEventBus.isMessageWithheld(msgObj.data.hash)) {
    fluxEventBus.count('gossip:withheld', msgObj.data.hash);
    return;
  }
  const claimedSlot = declaredIntent(msgObj.data.type) === INTENT.ANNOUNCE;
  const settles = !(isArcane && APP_MESSAGE_TYPES.has(msgObj.data.type) && !arrivedAuthenticated(msgObj));
  if (claimedSlot) {
    if (announcementSeen.has(messageHash)) {
      if (announcementFetch.copyWhileVerifying(messageHash, peerSocket.key)) {
        fluxEventBus.count('gossip:copyWhileVerifying', messageHash, peerSocket.ip);
      } else {
        fluxEventBus.count('gossip:seenCopy', messageHash, peerSocket.ip);
      }
      return;
    }
    if (settles) {
      announcementSeen.set(messageHash, true);
    } else {
      if (unsettledInHand.has(messageHash)) return;
      unsettledInHand.add(messageHash);
    }
  }
  const releaseSlot = () => {
    if (!claimedSlot) return;
    if (settles) announcementSeen.delete(messageHash);
    else unsettledInHand.delete(messageHash);
  };

  const currentTimeStamp = Date.now();
  const { VerifyResult } = fluxCommunicationUtils;
  if (claimedSlot) announcementFetch.verifyingCopy(messageHash);
  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.GOSSIP_BEFORE_VERIFY, messageHash);
  const verifyResult = await fluxCommunicationUtils.verifyFluxBroadcast(msgObj, undefined, currentTimeStamp);

  // A refusal that is the relay's fault: it passed on what no listed node signed, or what
  // no node could have sent.
  if (verifyResult !== VerifyResult.OK && chargeable(verifyResult, msgObj.version)) {
    releaseSlot();
    if (claimedSlot) announcementFetch.rejected(messageHash);
    noteBadMessage(peerSocket, verifyResult);
    return;
  }
  // A broadcast not shaped as its type says is acted on by nothing: every verdict's effects
  // (a handler, a refused move's hold) read what the shape guarantees. Its node may have
  // signed it, so the relay is not counted. Every copy is the same data, so its fetch ends
  // and a copy that settles the message keeps it seen: no further copy is verified.
  if (!wellFormed(msgObj.data)) {
    if (claimedSlot && !settles) unsettledInHand.delete(messageHash);
    if (claimedSlot) announcementFetch.settled(messageHash);
    log.warn(`Dropping a malformed ${msgObj.data.type} from ${peerSocket.direction} peer ${peerSocket.key}`);
    fluxEventBus.publish('peers:frameDropped', {
      ip: peerSocket.ip, port: peerSocket.port, type: msgObj.data.type, reason: 'malformed',
    });
    return;
  }

  if (verifyResult === VerifyResult.UNREADABLE) {
    // The slot stays claimed while the broadcast waits, so its copies are not
    // verified meanwhile; it is dispatched afresh while it is within its window.
    if (fluxCommunicationUtils.verifyTimestampInFluxBroadcast(msgObj, currentTimeStamp + BROADCAST_VERIFY_RETRY_MS)) {
      log.warn(`Deferring a ${msgObj.data?.type} from ${peerSocket.direction} peer ${peerSocket.key}: the database did not answer`);
      setTimeout(() => {
        releaseSlot();
        dispatchFluxMessage(msgObj, peerSocket).catch((error) => log.error(error));
      }, BROADCAST_VERIFY_RETRY_MS);
    } else {
      releaseSlot();
      if (claimedSlot) announcementFetch.rejected(messageHash);
      log.warn(`Dropping a ${msgObj.data?.type} from ${peerSocket.direction} peer ${peerSocket.key}: the database did not answer within its window`);
    }
  } else if (verifyResult === VerifyResult.OK) {
    const timestampOK = fluxCommunicationUtils.verifyTimestampInFluxBroadcast(msgObj, currentTimeStamp);
    if (timestampOK === true) {
      // A copy that cannot settle the message leaves the node still wanting it.
      if (claimedSlot) {
        if (settles) announcementFetch.delivered(messageHash, peerSocket.key);
        else announcementFetch.rejected(messageHash);
        noteNetworkPath(messageHash, msgObj);
      }
      const handler = handlerFor(msgObj.data.type);
      if (!handler) {
        log.warn(`Unrecognised message type of ${msgObj.data.type}`);
      } else if (isOrdered(msgObj.data.type)) {
        // It reached the wrong pipeline: the socket routes these to the per-peer queue
        // when they are wanted, so arriving here means nobody asked for it.
        log.warn(`Unsolicited ${msgObj.data.type} from ${peerSocket.direction} peer ${peerSocket.key}`);
      } else {
        setImmediate(() => {
          // A copy that cannot settle the message lets the next one in once it is handled.
          Promise.resolve()
            .then(() => handler(msgObj, peerSocket))
            // An error the database answered with (a write conflict, two upserts of one
            // row racing) is handled again at once, before the message is held.
            .catch((e) => (dbHelper.isAnsweredDatabaseError(e) ? handler(msgObj, peerSocket) : Promise.reject(e)))
            .catch((e) => {
              // The database did not write it: held, and handled again once it may.
              if (dbHelper.isDatabaseError(e)) heldAppMessages.hold(msgObj, messageHash, () => handler(msgObj, peerSocket));
              else log.error(e);
            })
            .finally(() => { if (claimedSlot && !settles) unsettledInHand.delete(messageHash); });
        });
      }
    } else {
      // Signed by a real node and outside the window, which is what a replay looks like.
      releaseSlot();
      if (claimedSlot) announcementFetch.rejected(messageHash);
      peerSocket.sendNak(messageHash, NAK_REASON.STALE);
    }
  } else if (verifyResult === VerifyResult.NODE_NOT_FOUND) {
    releaseSlot();
    if (claimedSlot) announcementFetch.rejected(messageHash);
    // Originator's node is not in the deterministic list — stale list or node went offline.
    // The relay peer is not at fault. Drop the message, don't punish the relay.
    log.warn(`Dropping message from ${peerSocket.direction} peer ${peerSocket.key}: originator ${signer} not found in node list`);
    fluxEventBus.publish('network:originatorNotListed', { type: msgObj.data?.type, signer, relay: peerSocket.key });
  } else if (verifyResult === VerifyResult.MOVE_REFUSED) {
    // Held before its slot is given back, so no copy is judged between.
    await holdRefusedMove(messageHash, msgObj);
    releaseSlot();
    if (claimedSlot) announcementFetch.settled(messageHash);
    log.warn(`Refusing a move from ${msgObj.data.oldIP} to ${msgObj.data.newIP}, signed by ${signer}, from ${peerSocket.direction} peer ${peerSocket.key}: the chain contradicts it`);
    fluxEventBus.publish('gossip:moveRefused', { oldIP: msgObj.data.oldIP, newIP: msgObj.data.newIP, signer, relay: peerSocket.key });
  } else if (verifyResult === VerifyResult.MISDATED) {
    releaseSlot();
    if (claimedSlot) announcementFetch.rejected(messageHash);
    // Its node dated it, and signed the date: the relay passed it on as sent.
    log.warn(`Dropping a misdated ${msgObj.data?.type} from ${peerSocket.direction} peer ${peerSocket.key}, signed by ${signer}`);
  } else if (verifyResult === VerifyResult.BAD_SIGNATURE) {
    releaseSlot();
    if (claimedSlot) announcementFetch.rejected(messageHash);
    // This node's fluxd is behind the chain, so its list may not show the key yet.
    log.warn(`Dropping a version 2 ${msgObj.data?.type} from ${peerSocket.direction} peer ${peerSocket.key}: its signature does not verify against this node's list, which is behind the chain`);
  } else if (verifyResult === VerifyResult.VERSION_NOT_IN_FORCE) {
    releaseSlot();
    if (claimedSlot) announcementFetch.rejected(messageHash);
    // Neither taken nor passed on; the relay may have taken it in good faith.
    log.warn(`Dropping a version 2 ${msgObj.data?.type} from ${peerSocket.direction} peer ${peerSocket.key}: version 2 is not in force yet`);
  }
}

const syncChunkQueues = new Map();

// Verified by dispatchSyncResponse before the chunk was queued, because whether
// a peer signed what it sent is a statement about the peer and the deadline
// waiting on it needs the answer at arrival, not at the back of a queue.
async function processSyncChunk(msgObj, peerSocket) {
  const handler = handlerFor(msgObj.data.type);
  if (!handler) {
    log.warn(`Unknown sync response type: ${msgObj.data.type}`);
    return;
  }
  // Each event in an answer is held to the limit a broadcast is held to. The
  // answer is filtered in place: it is the object its link marked authenticated.
  const { messages } = msgObj.data;
  if (Array.isArray(messages)) {
    const limit = config.fluxapps.gossipMessageMaxBytes;
    const within = messages.filter((m) => Buffer.byteLength(JSON.stringify(m) ?? '') <= limit);
    if (within.length !== messages.length) {
      log.warn(`Dropping ${messages.length - within.length} events over ${limit} bytes from a ${msgObj.data.type} from ${peerSocket.key}`);
      fluxEventBus.publish('sync:eventsDropped', { syncType: msgObj.data.type, peer: peerSocket.key, dropped: messages.length - within.length });
      msgObj.data.messages = within;
    }
  }
  await handler(msgObj, peerSocket);
}

/**
 * The envelope check, as a verdict that never rejects.
 *
 * A chunk's verdict is read twice - once by the arrival that queued it and once
 * by whichever arrival is draining - so a rejection would surface in two places
 * and one of them is holding a queue for a peer it does not own. A failure to
 * decide is not a pass: it answers null, which is not OK, and the stream ends
 * on it like any other envelope this node cannot stand behind.
 * @param {object} msgObj
 * @returns {Promise<string|null>}
 */
async function verifySyncEnvelope(msgObj) {
  try {
    return await fluxCommunicationUtils.verifyFluxBroadcast(msgObj);
  } catch (error) {
    log.error(error);
    return null;
  }
}

async function dispatchSyncResponse(msgObj, peerSocket) {
  try {
    const peerKey = peerSocket.key;
    if (!peerManager.isSyncArrivalWanted(peerSocket)) return;

    // THE QUEUE IS THE ORDER, so nothing that can reorder may sit in front of
    // it. Chunks carry meaning by position: the sender sorts by timestamp and
    // an eviction has none, so evictions land in the FIRST chunk and clear a
    // node's locations outright - a later chunk processed ahead of them has its
    // rows deleted by an eviction that came before them. `done` is positional
    // too, and a stream marked finished early loses whatever was still coming.
    //
    // So the chunk takes its place here, in the same synchronous step as its
    // arrival, and the envelope check is STARTED rather than waited for. Four
    // chunks arriving together are queued in arrival order and their checks
    // race each other with no say in it.
    if (!syncChunkQueues.has(peerKey)) {
      syncChunkQueues.set(peerKey, { queue: [], processing: false });
    }
    const state = syncChunkQueues.get(peerKey);
    const chunk = { msgObj, verdict: verifySyncEnvelope(msgObj) };
    state.queue.push(chunk);
    // Decided here for the same reason: read after an await, two arrivals both
    // find a queue nobody is draining and both start draining it.
    const drainer = !state.processing;
    if (drainer) state.processing = true;

    // WHOSE TIME IT IS. Whether a peer signed what it sent is about the PEER, and
    // the envelope is answered as soon as the check comes back, whatever the queue
    // is doing. Working through what it sent is about US: while its chunks are
    // here no clock runs against it, and its clock restarts when they are done.
    //
    // Unverifiable bytes are not the peer speaking, so they stop no clock, and a
    // peer streaming rubbish does not hold a slot it never answers.
    const verdict = await chunk.verdict;
    if (verdict === fluxCommunicationUtils.VerifyResult.OK && !msgObj?.data?.refused) {
      state.spoke = true;
      appSyncEvents.emit(state.processing ? SYNC_EVENTS.EPHEMERAL_SYNC_BUSY : SYNC_EVENTS.EPHEMERAL_SYNC_PROGRESS, peerKey);
    }

    if (!drainer) return;

    while (state.queue.length > 0) {
      const next = state.queue.shift();
      const nextVerdict = await next.verdict;
      // A HOLE IS NOT A SURVEY. Stepping over the chunk and carrying on left
      // this node counting a peer as having surveyed the network out of an
      // answer it knows part of is missing - and it cannot know which part,
      // because the chunk it could not attribute is the one it cannot read.
      // The stream ends the way every other failure in this design ends: the
      // request is over, and another peer is asked.
      if (nextVerdict !== fluxCommunicationUtils.VerifyResult.OK) {
        log.warn(`Sync response from ${peerKey} failed envelope verification: ${nextVerdict}, ending its request`);
        syncChunkQueues.delete(peerKey);
        // Only about the connection this drain serves. A backlog left by a
        // connection that has since been replaced still drains, and ending a
        // request on its behalf would close the one belonging to the peer that
        // dialled back in - which has answered nothing wrong.
        if (peerManager.isSyncResponseWanted(peerSocket)) {
          appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_UNVERIFIED, peerKey);
        }
        return;
      }
      await processSyncChunk(next.msgObj, peerSocket);
    }

    state.processing = false;
    syncChunkQueues.delete(peerKey);
    if (state.spoke) appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_PROGRESS, peerKey);
  } catch (error) {
    log.error(error);
    syncChunkQueues.delete(peerSocket.key);
    appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_PROGRESS, peerSocket.key);
  }
}

// Register message dispatchers on the peerManager singleton
// Every wire type this node answers.
// Everything a node tells the network about itself or about an app it saw. One fact
// reaching us by many routes is one fact, and a relayed type must be deduplicated.
register(['zelappregister', 'zelappupdate', 'fluxappregister', 'fluxappupdate'],
  (msg, peer) => handleAppMessages(msg, peer.ip, peer.port), ROUTE.GOSSIP, INTENT.ANNOUNCE);
register('fluxapprunning', (msg, peer) => handleAppRunningMessage(msg, peer.ip, peer.port), ROUTE.GOSSIP, INTENT.ANNOUNCE);
register('fluxipchanged', (msg, peer) => handleIPChangedMessage(msg, peer.ip, peer.port), ROUTE.GOSSIP, INTENT.ANNOUNCE);
register('fluxappremoved', (msg, peer) => handleAppRemovedMessage(msg, peer.ip, peer.port), ROUTE.GOSSIP, INTENT.ANNOUNCE);
register('fluxappinstalling', (msg, peer) => handleAppInstallingMessage(msg, peer.ip, peer.port), ROUTE.GOSSIP, INTENT.ANNOUNCE);
register('fluxappinstallingerror', (msg, peer) => handleAppInstallingErrorMessage(msg, peer.ip, peer.port), ROUTE.GOSSIP, INTENT.ANNOUNCE);
register('fluxnodesigterm', (msg, peer) => handleNodeSigtermMessage(msg, peer.ip, peer.port), ROUTE.GOSSIP, INTENT.ANNOUNCE);
register(sessionRevocations.GOSSIP_TYPE, (msg, peer) => handleSessionRevocation(msg, peer.ip, peer.port), ROUTE.GOSSIP, INTENT.ANNOUNCE);
register(appInstructions.GOSSIP_TYPE, (msg, peer) => handleAppInstruction(msg, peer.ip, peer.port), ROUTE.GOSSIP, INTENT.ANNOUNCE);
register(nodeOperators.TYPE, handleNodeOperatorMessage, ROUTE.GOSSIP, INTENT.ANNOUNCE, { relayCapability: nodeOperators.CAPABILITY });
// An ask delivered by broadcast. Delivery is not the classifier: it goes to every peer,
// and it is still a question from one node that each of them answers separately.
register('fluxapprequest', (msg, peer) => fluxCommunicationMessagesSender.respondWithAppMessage(msg, peer), ROUTE.GOSSIP, INTENT.ASK);
register('fluxpolicyrequest', (msg, peer) => fluxCommunicationMessagesSender.respondWithPolicy(msg, peer), ROUTE.GOSSIP, INTENT.ASK);
// The set sync's questions and answers (setSync.js), each between two peers and never relayed.
register(setSync.TYPE.INDEX_REQUEST, setSync.handleIndexRequest, ROUTE.GOSSIP, INTENT.ASK);
register(setSync.TYPE.REQUEST, setSync.handleRequest, ROUTE.GOSSIP, INTENT.ASK);
register(setSync.TYPE.CHANGED, setSync.handleChanged, ROUTE.GOSSIP, INTENT.ASK);
register(setSync.TYPE.INDEX, setSync.handleIndex, ROUTE.GOSSIP, INTENT.ANSWER);
register(setSync.TYPE.SYNC, setSync.handleSync, ROUTE.GOSSIP, INTENT.ANSWER);
// The one type sent both ways: news when a node announces what it adopted, an answer when
// it settles a peer's ask. Nothing relays it, which is what makes the marker safe to trust.
// A claim rather than an answer: a number cannot be checked, so it is a prompt to ask.
register('fluxpolicyseq', (msg, peer) => policyStore.notePeerSeq(
  msg.data.seq, peer.key, msg.data.correlationId,
), ROUTE.GOSSIP, INTENT.VARIES);
// Checked against the pinned keys before adoption, so an unsolicited bundle is no more
// dangerous than one this node asked for - and peers announce what they adopt.
register('fluxpolicy', (msg, peer) => policyStore.offerBundle(
  msg.data.bundle, peer.key, msg.data.correlationId,
), ROUTE.GOSSIP, INTENT.ANSWER);

// The Arcane link handshake: point to point, both directions, never relayed.
register(arcaneLink.NONCE_TYPE, (msg, peer) => arcaneLink.handleNonce(msg, peer).catch((error) => log.error(error)), ROUTE.HANDSHAKE, INTENT.VARIES);
register(arcaneLink.CONFIRM_TYPE, (msg, peer) => arcaneLink.handleConfirm(msg, peer), ROUTE.HANDSHAKE, INTENT.VARIES);
peerManager.handshakeFrameVerifier = verifyHandshakeFrame;
peerManager.handshakeFrameDispatcher = (msg, peer) => handlerFor(msg.data.type)(msg, peer);
// A connection between two Arcane nodes joins the peer set once this settles.
peerManager.linkHandshake = (peer) => arcaneLink.startLink(peer);

// Answers to a sync this node asked for, which is why they are ordered.
register('fluxapptempsync', handleTempSyncResponse, ROUTE.ORDERED, INTENT.ANSWER);
register('fluxapprunningsync', handleAppRunningSyncResponse, ROUTE.ORDERED, INTENT.ANSWER);
register('fluxappinstallingsync', handleAppInstallingSyncResponse, ROUTE.ORDERED, INTENT.ANSWER);
register('fluxappinstallingerrorssync', handleAppInstallingErrorsSyncResponse, ROUTE.ORDERED, INTENT.ANSWER);
register('fluxsessionrevocationssync', handleSessionRevocationsSyncResponse, ROUTE.ORDERED, INTENT.ANSWER);
register('fluxappinstructionssync', handleAppInstructionsSyncResponse, ROUTE.ORDERED, INTENT.ANSWER);

peerManager.messageDispatcher = dispatchFluxMessage;
// A link that joins authenticated is marked and told this node's authenticated
// links; a change to them is reported to every authenticated peer, and a lost one
// brings the next discovery pass forward while this node is short of the target.
function onAuthenticatedPeer(key) {
  const peer = peerManager.get(key);
  if (!peer?.link?.authenticated) return;
  networkStateService.markArcane(key, NetworkStateManager.SELF_REPORTED);
  // eslint-disable-next-line no-use-before-define
  reportArcanePeersTo(peer);
  // eslint-disable-next-line no-use-before-define
  scheduleArcaneReport();
}
peerManager.on('peerConnected', onAuthenticatedPeer);
peerManager.on('authenticatedLinkGained', onAuthenticatedPeer);
peerManager.on('authenticatedLinkLost', () => {
  // eslint-disable-next-line no-use-before-define
  scheduleArcaneReport();
  // eslint-disable-next-line no-use-before-define
  if (peerManager.acceptingConnections && linksShort()) scheduleDiscovery(linkRecoveryDelay());
});
peerManager.linkMessageDispatcher = dispatchLinkMessage;
announcementFetch.wire({
  request: (peerKey, messageHash) => peerManager.sendHashRequest(peerKey, messageHash),
  latencyOf: (peerKey) => peerManager.get(peerKey)?.latency ?? null,
  seen: (messageHash) => announcementSeen.has(messageHash) || moveStandsRefused(messageHash),
  onMiss: (peerKey) => {
    const peer = peerManager.get(peerKey);
    if (peer) noteFetchMiss(peer);
  },
  onServed: (peerKey) => {
    const peer = peerManager.get(peerKey);
    if (peer) fetchRecordOf(peer).served += 1;
  },
});
peerManager.on('peerDisconnected', (key) => announcementFetch.peerGone(key));
peerManager.syncResponseDispatcher = dispatchSyncResponse;
/**
 * Whether a peer's sync request is signed by a listed node. A version 2 request must
 * be for this node, by its collateral, and be signed by a runtime key the list's node
 * key for its sender certified; a version 1 request by a key the list carries.
 * @param {object} peer
 * @param {object} decoded From peerCodec.decodeSignedSyncRequest.
 * @returns {Promise<boolean>}
 */
async function verifySyncRequest(peer, decoded) {
  const { requestTimestamp, pubkey, signature, sinceTimestamp } = decoded;
  const now = Date.now();
  if (Math.abs(now - requestTimestamp) > 120_000) {
    log.warn(`Sync request from ${peer.key} rejected: timestamp too far (${now - requestTimestamp}ms)`);
    return false;
  }
  if (decoded.version === 2) {
    if (!ownCollateral.isFor(decoded.to)) {
      log.warn(`Sync request from ${peer.key} rejected: it is for ${decoded.to}, not this node`);
      return false;
    }
    const text = buildSyncSignatureMessageV2(decoded.type, sinceTimestamp, requestTimestamp, decoded.from, decoded.to);
    if (!await fluxCommunicationUtils.certifiedSigner(decoded, text)) {
      log.warn(`Sync request from ${peer.key} rejected: not signed under a certificate of ${decoded.from}'s listed node key`);
      return false;
    }
    return true;
  }
  const nodes = await networkStateService.getFluxnodesByPubkey(pubkey);
  if (!nodes) {
    log.warn(`Sync request from ${peer.key} rejected: pubkey not in node list`);
    return false;
  }
  const msg = buildSyncSignatureMessage(decoded.type, sinceTimestamp, requestTimestamp);
  const verified = verificationHelper.verifyMessage(msg, pubkey, signature);
  if (!verified) {
    log.warn(`Sync request from ${peer.key} rejected: bad signature`);
    return false;
  }
  return true;
}

peerManager.hashHandlers = {
  handleHashPresent: (peer, hexHash) => {
    const counter = peer.msgMap.get('newHash');
    peer.msgMap.set('newHash', counter + 1);
    setImmediate(() => handleCheckMessageHashPresent(hexHash, peer.ip, peer.port));
  },
  handleHashRequest: (peer, hexHash) => {
    const counter = peer.msgMap.get('requestHash');
    peer.msgMap.set('requestHash', counter + 1);
    setImmediate(() => handleRequestMessageHash(hexHash, peer));
  },
  handleTempMessagesRequest: (peer, decoded) => {
    const now = Date.now();
    const last = peer.lastTempSyncResponse || 0;
    if (now - last < (config.fluxapps.syncResponseThrottleMs ?? 300000)) return;
    peer.lastTempSyncResponse = now;
    setImmediate(async () => {
      if (!await verifySyncRequest(peer, decoded)) return;
      fluxCommunicationMessagesSender.respondWithTempMessages(peer, decoded.sinceTimestamp);
    });
  },
  handleAppRunningRequest: (peer, decoded) => {
    const now = Date.now();
    const last = peer.lastAppRunningSyncResponse || 0;
    if (now - last < (config.fluxapps.syncResponseThrottleMs ?? 300000)) return;
    peer.lastAppRunningSyncResponse = now;
    setImmediate(async () => {
      if (!await verifySyncRequest(peer, decoded)) return;
      fluxCommunicationMessagesSender.respondWithAppRunningMessages(peer, decoded.sinceTimestamp);
    });
  },
  handleAppInstallingRequest: (peer, decoded) => {
    const now = Date.now();
    const last = peer.lastAppInstallingSyncResponse || 0;
    if (now - last < (config.fluxapps.syncResponseThrottleMs ?? 300000)) return;
    peer.lastAppInstallingSyncResponse = now;
    setImmediate(async () => {
      if (!await verifySyncRequest(peer, decoded)) return;
      fluxCommunicationMessagesSender.respondWithAppInstallingMessages(peer, decoded.sinceTimestamp);
    });
  },
  handleAppInstallingErrorsRequest: (peer, decoded) => {
    const now = Date.now();
    const last = peer.lastAppInstallingErrorsSyncResponse || 0;
    if (now - last < (config.fluxapps.syncResponseThrottleMs ?? 300000)) return;
    peer.lastAppInstallingErrorsSyncResponse = now;
    setImmediate(async () => {
      if (!await verifySyncRequest(peer, decoded)) return;
      fluxCommunicationMessagesSender.respondWithAppInstallingErrorsMessages(peer, decoded.sinceTimestamp);
    });
  },
  handleSessionRevocationsRequest: (peer, decoded) => {
    const now = Date.now();
    const last = peer.lastSessionRevocationsSyncResponse || 0;
    if (now - last < (config.fluxapps.syncResponseThrottleMs ?? 300000)) return;
    peer.lastSessionRevocationsSyncResponse = now;
    setImmediate(async () => {
      if (!await verifySyncRequest(peer, decoded)) return;
      fluxCommunicationMessagesSender.respondWithSessionRevocations(peer, decoded.sinceTimestamp);
    });
  },
  handleAppInstructionsRequest: (peer, decoded) => {
    const now = Date.now();
    const last = peer.lastAppInstructionsSyncResponse || 0;
    if (now - last < (config.fluxapps.syncResponseThrottleMs ?? 300000)) return;
    peer.lastAppInstructionsSyncResponse = now;
    setImmediate(async () => {
      if (!await verifySyncRequest(peer, decoded)) return;
      fluxCommunicationMessagesSender.respondWithAppInstructions(peer, decoded.sinceTimestamp);
    });
  },
};

/**
 * To get IP addresses for all outgoing connected peers.
 * @param {object} req Request.
 * @param {object} res Response.
 */
/**
 * @deprecated Use getPeers with direction=outbound instead.
 */
function connectedPeers(req, res) {
  const connections = [];
  for (const peer of peerManager.outboundValues()) {
    connections.push(peer.ip);
  }
  const message = messageHelper.createDataMessage(connections);
  return res ? res.json(message) : message;
}

/**
 * @deprecated Use getPeers with direction=outbound instead.
 */
function connectedPeersInfo(req, res) {
  const connections = [...peerManager.outboundValues()].map((p) => p.toPeerInfo());
  const message = messageHelper.createDataMessage(connections);
  return res ? res.json(message) : message;
}

/**
 * How many peers answered our most recent ping, out of how many we hold.
 *
 * The freshest liveness signal this node has about the network, and the one that
 * tells it whether IT is the thing that has gone quiet. Peer COUNT alone cannot: a
 * socket survives wsMaxMissedPongs rounds before it is dropped, so a node that has
 * just been cut off keeps a full peer list for ~45s and reads as perfectly healthy
 * throughout - after the point a decision gated on two 30s monitor passes could
 * already have been made. missedPongs moves on the first missed round instead
 * (~15s), which lands before that.
 *
 * Reported as a ratio rather than a bare count because the useful question is
 * proportional: one silent peer among many is that peer's problem, while all of
 * them going quiet at once is this node's. An absolute floor would also be a fleet
 * size in disguise - a node configured with two peers can never reach a threshold
 * written for a node with twelve.
 *
 * @returns {{responding: number, total: number}} Peers with no missed pong, and all peers
 */
function peerResponsiveness() {
  let responding = 0;
  let total = 0;
  for (const peer of peerManager.allValues()) {
    total += 1;
    if (peer.missedPongs === 0) responding += 1;
  }
  return { responding, total };
}

/**
 * To keep connections alive by pinging all outgoing and incoming peers.
 */
function keepConnectionsAlive() {
  networkHealthMonitor.setPeerManager(peerManager);
  peerManager.networkHealthMonitor = networkHealthMonitor;
  setInterval(() => {
    peerManager.pingAll();
  }, config.peers.wsPingIntervalMs ?? 15000);
}

/**
 * To remove an outgoing peer by specifying the IP address. Only accessible by admins and Flux team members.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {Promise<void>}
 */
async function removePeer(req, res) {
  try {
    let { ip } = req.params;
    ip = ip || req.query.ip;

    const parsed = parseSocketAddress(ip);

    if (!parsed) {
      const unparsableError = messageHelper.createErrorMessage(
        'Unparsable `ip` parameter',
      );
      res.json(unparsableError);
      return;
    }

    const response = await fluxNetworkHelper.closeConnection(parsed.ip, parsed.port);

    res.json(response);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * To remove an incoming peer by specifying the IP address. Only accessible by admins and Flux team members.
 * @param {object} req Request.
 * @param {object} res Response.
 * @param {object} expressWS Express web socket.
 * @returns {Promise<void>}
 */
async function removeIncomingPeer(req, res) {
  try {
    let { ip } = req.params;
    ip = ip || req.query.ip;

    const parsed = parseSocketAddress(ip);

    if (!parsed) {
      const unparsableError = messageHelper.createErrorMessage(
        'Unparsable `ip` parameter',
      );
      res.json(unparsableError);
      return;
    }

    const response = await fluxNetworkHelper.closeIncomingConnection(parsed.ip, parsed.port);
    res.json(response);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * To initiate and handle a connection. Opens a web socket and handles various events during connection.
 * @param {string} connection IP address (and port if applicable).
 */
let myPort = null;
let discoveryRunning = false;

/** @type {WeakMap<WebSocket, {ip: string, port: string, source: string}>} */
const wsMetadata = new WeakMap();

function onOutboundError(error) {
  const meta = wsMetadata.get(this);
  if (!meta) return;
  const key = `${meta.ip}:${meta.port}`;
  peerManager.clearPending(key);
  log.error(`Outbound connection to ${key} failed: ${error.message}`);
}

function onOutboundOpen() {
  const meta = wsMetadata.get(this);
  if (!meta) return;
  const key = `${meta.ip}:${meta.port}`;
  const existing = peerManager.connectionTo(key);
  // A connection to this peer is already held: a live one in the same
  // direction stays, and when both ends dialed at once the pair keeps the
  // connection dialed by the lower address (peerManager.resolveCrossing), the
  // same choice the far end makes. Otherwise add() replaces the held one.
  const replaces = !existing || peerManager.resolveCrossing(existing, DIRECTION.OUTBOUND);
  if (!replaces) {
    peerManager.clearPending(key);
    try { this.close(CLOSE_CODES.DUPLICATE_PEER, 'Peer already connected'); } catch (_e) { /* noop */ }
    return;
  }
  peerManager.add(this, meta.ip, meta.port, {
    source: meta.source,
    remoteCapabilities: meta.remoteCapabilities,
    remoteClockOffsetMs: meta.remoteClockOffsetMs,
    remoteVersion: meta.remoteVersion,
    remoteFluxUptime: meta.remoteFluxUptime,
  });
}

function onOutboundUpgrade(response) {
  const meta = wsMetadata.get(this);
  if (!meta) return;
  if (response.headers['x-flux-capabilities']) {
    meta.remoteCapabilities = response.headers['x-flux-capabilities'].split(',').map((s) => s.trim()).filter(Boolean);
  }
  const clockHeader = response.headers['x-flux-clock-offset'];
  if (clockHeader !== undefined) {
    meta.remoteClockOffsetMs = Number(clockHeader);
  }
  if (response.headers['x-flux-version']) {
    meta.remoteVersion = response.headers['x-flux-version'];
  }
  if (response.headers['x-flux-uptime']) {
    meta.remoteFluxUptime = Number(response.headers['x-flux-uptime']);
  }
}

async function initiateAndHandleConnection(connection, source = PEER_SOURCE.RANDOM) {
  const ip = extractIp(connection);
  const port = extractPort(connection);
  try {
    const key = `${ip}:${port}`;
    if (peerManager.has(key) || peerManager.isPending(key)) return;
    peerManager.markPending(key);

    // This node's own address, asked of the peer manager rather than of
    // benchmark. That is where the fact lives - fluxNetworkHelper pushes every
    // refresh into it from the one place the node learns what it is - and the
    // peer manager already answers this exact question for the sync draw.
    // Asking benchmark is an uncached RPC (executeCall), and this runs on every
    // dial: discovery's deterministic loop, the reconnect queue, the random
    // draw, the manual add and /flux/addpeer. It also made all five hard
    // dependent on benchd answering, which only discovery already was.
    //
    // Fresh enough by construction: fluxDiscovery refreshes it once per cycle
    // before it dials anything, and so do the availability checker and the
    // address-change handler. That is a bound the form this replaces did not
    // have - it read the port once per process and never again, so after an
    // address change a node announced a stale one for as long as it ran.
    let localSocketAddr = peerManager.getOwnSocketAddress?.() || null;

    if (!localSocketAddr) {
      // Never been told, which a dial arriving before the first refresh
      // genuinely is. Ask once - the answer fills the peer manager's copy on its
      // way through, so this costs one call rather than one per dial.
      localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
    }

    if (!localSocketAddr) {
      peerManager.clearPending(key);
      return;
    }
    myPort = extractPort(localSocketAddr);

    // Never ourselves, and refused HERE rather than by each caller. fluxDiscovery
    // filters its own address before dialling, but it is one of four ways in -
    // manual, deterministic, reconnect and random all arrive through this
    // function, and the reconnect queue in particular re-dials whatever it holds
    // without asking whose address it is. A self-connection is not merely a
    // wasted socket: it occupies a peer slot, is offered back as a peer to
    // gossip and to sync from, and answers every question with what this node
    // already knows.
    if (socketAddressesMatch(key, localSocketAddr)) {
      log.warn(`initiateAndHandleConnection - refusing to connect to ourselves at ${key} (source ${source})`);
      peerManager.clearPending(key);
      return;
    }
    const options = {
      handshakeTimeout: config.fluxapps.wsHandshakeTimeoutMs ?? 10000,
      maxPayload: config.fluxapps.peerFrameMaxBytes,
      perMessageDeflate: {
        zlibDeflateOptions: {
        // See zlib defaults.
          chunkSize: 1024,
          // No-context-takeover resets the stream after every message, so the
          // window only ever matches within one. Gossip messages are a few KB
          // and compress to the same bytes on an 8KB window as on a 32KB one,
          // for a third of the memory - and a context is held per peer socket.
          memLevel: 8,
          level: 9,
        },
        zlibInflateOptions: {
          chunkSize: 10 * 1024,
        },
        // Other options settable:
        clientNoContextTakeover: true, // Defaults to negotiated value.
        serverNoContextTakeover: true, // Defaults to negotiated value.
        // This socket only ever talks to another node, so both directions size
        // down; a peer on an older build negotiates back up to 15.
        serverMaxWindowBits: 13,
        clientMaxWindowBits: 13,
        // Below options specified as default values.
        concurrencyLimit: 2, // Limits zlib concurrency for perf.
        threshold: 128, // Size (in bytes) below which messages
      // should not be compressed if context takeover is disabled.
      },
      headers: {
        'X-Flux-Capabilities': FLUX_CAPABILITIES.join(','),
        'X-Flux-Version': FLUX_VERSION,
        'X-Flux-Uptime': String(Math.floor(process.uptime())),
      },
    };
    const offsetMs = fluxNetworkHelper.getLocalClockOffsetMs();
    if (offsetMs !== null) {
      options.headers['X-Flux-Clock-Offset'] = String(offsetMs);
    }
    if (source === PEER_SOURCE.RECONNECT) {
      options.headers['X-Flux-Reconnect'] = 'true';
    }
    const wsuri = `ws://${ip}:${port}/ws/flux/${myPort}`;
    const websocket = new WebSocket(wsuri, options);
    wsMetadata.set(websocket, { ip, port, source });
    websocket.on('error', onOutboundError);
    websocket.on('upgrade', onOutboundUpgrade);
    websocket.onopen = onOutboundOpen;
  } catch (error) {
    const catchKey = `${ip}:${port}`;
    peerManager.clearPending(catchKey);
    log.error(error);
  }
}

/**
 * Open an ephemeral connection to a peer. Returns a promise that resolves
 * with the FluxPeerSocket once connected, or null on failure.
 *
 * It carries one question and never joins the peer set, at either end: it says
 * so in its upgrade, with this node's proof that it is a listed one
 * (ephemeralAdmission), and the node it reaches holds it apart from its peers or
 * refuses the upgrade. A node that cannot sign sends no proof, which only a
 * FluxOS that asks for none answers. It offers no link: an Arcane node holds
 * what arrives on a connection offering one until the link settles, and this
 * end never opens it.
 * @param {string} connection - IP or IP:port
 * @returns {Promise<FluxPeerSocket|null>}
 */
async function openEphemeralConnection(connection) {
  const ip = extractIp(connection);
  const port = extractPort(connection);
  const key = `${ip}:${port}`;
  if (peerManager.isPending(key)) {
    log.info(`Ephemeral connection to ${key} skipped: pending`);
    return null;
  }
  if (!myPort) {
    log.warn(`Ephemeral connection to ${key} skipped: myPort not set`);
    return null;
  }
  peerManager.markPending(key);
  try {
    const proof = await ephemeralAdmission.proofFor(key);
    const options = {
      handshakeTimeout: config.fluxapps.wsHandshakeTimeoutMs ?? 10000,
      maxPayload: config.fluxapps.peerFrameMaxBytes,
      headers: {
        'X-Flux-Capabilities': FLUX_CAPABILITIES.filter((capability) => capability !== arcaneLink.CAPABILITY).join(','),
        'X-Flux-Version': FLUX_VERSION,
        'X-Flux-Uptime': String(Math.floor(process.uptime())),
        [EPHEMERAL_HEADER]: '1',
        ...(proof && { [ephemeralAdmission.PROOF_HEADER]: proof }),
      },
    };
    const offsetMs = fluxNetworkHelper.getLocalClockOffsetMs();
    if (offsetMs !== null) {
      options.headers['X-Flux-Clock-Offset'] = String(offsetMs);
    }
    const websocket = new WebSocket(`ws://${ip}:${port}/ws/flux/${myPort}`, options);
    const meta = {};
    websocket.on('upgrade', (response) => {
      if (response.headers['x-flux-capabilities']) {
        meta.remoteCapabilities = response.headers['x-flux-capabilities'].split(',').map((s) => s.trim()).filter(Boolean);
      }
      const clockHeader = response.headers['x-flux-clock-offset'];
      if (clockHeader !== undefined) {
        meta.remoteClockOffsetMs = Number(clockHeader);
      }
    });
    return await new Promise((resolve, reject) => {
      websocket.on('error', reject);
      websocket.onopen = () => resolve(peerManager.addEphemeral(websocket, ip, port, meta));
    });
  } catch (error) {
    peerManager.clearPending(key);
    log.warn(`Ephemeral connection to ${key} failed: ${error.message}`);
    return null;
  }
}

/**
 * To add a peer by specifying the IP address. Only accessible by admins and Flux team members.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {Promise<void>}
 */
async function addPeer(req, res) {
  try {
    let { ip } = req.params;
    ip = ip || req.query.ip;

    const parsed = parseSocketAddress(ip);

    if (!parsed) {
      const unparsableError = messageHelper.createErrorMessage(
        'Unparsable `ip` parameter',
      );
      res.json(unparsableError);
      return;
    }

    const { ip: peerIp, port: peerPort } = parsed;

    if (peerManager.has(`${peerIp}:${peerPort}`)) {
      const errMessage = messageHelper.createErrorMessage(`Already connected to ${peerIp}:${peerPort}`);
      res.json(errMessage);
      return;
    }

    setImmediate(() => initiateAndHandleConnection(ip, PEER_SOURCE.MANUAL));

    const message = messageHelper.createSuccessMessage(
      `Outgoing connection to ${peerIp}:${peerPort} initiated`,
    );

    res.json(message);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * Function to be called by FluxNodes without the minimum Incoming connections.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function addOutgoingPeer(req, res) {
  try {
    if (!nodeConfirmationService.isConfirmed()) {
      const errMessage = messageHelper.createErrorMessage('Node is not confirmed.');
      return res.json(errMessage);
    }
    let { ip } = req.params;
    ip = ip || req.query.ip;
    if (ip === undefined || ip === null) {
      const errMessage = messageHelper.createErrorMessage('No IP address specified.');
      return res.json(errMessage);
    }
    const peerIp = extractIp(ip);
    const peerPort = extractPort(ip);

    const remoteIP = callerAddress(req);

    const remoteIP4 = remoteIP.replace('::ffff:', '');

    if (peerIp !== remoteIP4) {
      const errMessage = messageHelper.createErrorMessage(`Request ip ${remoteIP4} of ${remoteIP} doesn't match the ip: ${peerIp} to connect.`);
      return res.json(errMessage);
    }

    if (peerManager.has(`${peerIp}:${peerPort}`)) {
      const errMessage = messageHelper.createErrorMessage(`Already connected to ${peerIp}:${peerPort}`);
      return res.json(errMessage);
    }

    const nodeList = await fluxCommunicationUtils.deterministicFluxList();
    // A listed node that has moved asks from the address its move leads to, which
    // the list names only once the move is confirmed on chain.
    const fluxNode = nodeList.find((node) => socketAddressesMatch(node.ip, ip))
      ?? await registryManager.listedNodeMovedTo(ip, nodeList);
    if (!fluxNode) {
      const errMessage = messageHelper.createErrorMessage(`FluxNode ${peerIp}:${peerPort} is not confirmed on the network.`);
      return res.json(errMessage);
    }

    initiateAndHandleConnection(ip, PEER_SOURCE.DETERMINISTIC);
    const message = messageHelper.createSuccessMessage(`Outgoing connection to ${peerIp}:${peerPort} initiated`);
    return res.json(message);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    return res ? res.json(errorResponse) : errorResponse;
  }
}

// --- Holding authenticated links ---
//
// An Arcane node admits an unpaid app message only while it holds admissionQuorum
// authenticated links on distinct IPs, and takes one only over such a link, so it
// keeps admissionLinkTarget of them. Arcane nodes tell each other, over their
// authenticated links, which of their peers they have authenticated; each node
// marks those listed nodes as Arcane (networkStateManager). Short of the target,
// discovery dials marked nodes drawn at random from the whole node list, so the
// links stay as mixed as the rest of the peer set, and at most one per pass from
// any one reporter, so no peer decides where a node's links go. A dialled node
// whose link does not authenticate loses its mark and is closed.

const ARCANE_PEERS_TYPE = 'arcanepeers';
// The most addresses one report carries, and so the most nodes one peer marks.
const ARCANE_PEERS_MAX = 32;
// Changes to the authenticated links are reported together, at most this often.
const ARCANE_REPORT_DEBOUNCE_MS = 2000;
// The first wait before a pass a lost link or new marks bring forward; it doubles
// while passes end short of the target, up to discoveryRetryMs.
const LINK_RECOVERY_BASE_MS = 5000;
// Spread over this, so nodes that lose links together do not dial together.
const LINK_RECOVERY_JITTER_MS = 2000;

let arcaneReportTimer = null;
let linkShortfalls = 0;

function discoveryRetryMs() {
  linkShortfalls = 0;
  return config.fluxapps.discoveryRetryMs ?? 60000;
}

function linksShort() {
  return isArcane && peerManager.authenticatedIpCount() < config.fluxapps.admissionLinkTarget;
}

/**
 * How long until a pass that should hold more authenticated links.
 * @param {boolean} [afterShortPass] A pass just ended short of the target.
 * @returns {number}
 */
function linkRecoveryDelay(afterShortPass = false) {
  if (afterShortPass) linkShortfalls += 1;
  const retryMs = config.fluxapps.discoveryRetryMs ?? 60000;
  const wait = Math.min(retryMs, LINK_RECOVERY_BASE_MS * 2 ** linkShortfalls);
  return wait + Math.floor(Math.random() * LINK_RECOVERY_JITTER_MS);
}

/**
 * Tell an authenticated peer which other peers this node has authenticated.
 * @param {object} peer
 */
function reportArcanePeersTo(peer) {
  if (!peer?.link?.authenticated) return;
  const peers = peerManager.getAuthenticatedPeers()
    .filter((other) => other.key !== peer.key)
    .slice(0, ARCANE_PEERS_MAX)
    .map((other) => other.key);
  peer.send(JSON.stringify({ type: ARCANE_PEERS_TYPE, version: 1, peers }));
}

function scheduleArcaneReport() {
  if (arcaneReportTimer) return;
  arcaneReportTimer = setTimeout(() => {
    arcaneReportTimer = null;
    peerManager.getAuthenticatedPeers().forEach(reportArcanePeersTo);
  }, ARCANE_REPORT_DEBOUNCE_MS);
}

/**
 * An authenticated peer's report of its authenticated links: it replaces that
 * peer's earlier marks.
 * @param {object} msg
 * @param {object} peer
 */
function takeArcanePeers(msg, peer) {
  if (!isArcane || !Array.isArray(msg.peers)) return;
  const own = peerManager.getOwnSocketAddress();
  const reported = msg.peers.slice(0, ARCANE_PEERS_MAX)
    .filter((key) => isValidPeerKey(key) && key !== own);
  const marked = networkStateService.replaceArcaneReport(peer.key, reported);
  // eslint-disable-next-line no-use-before-define
  if (marked > 0 && linksShort()) scheduleDiscovery(linkRecoveryDelay());
}

/**
 * Dial a marked node for an authenticated link.
 * @param {string} socketAddress
 * @returns {Promise<boolean>} Whether the link authenticated.
 */
function dialForLink(socketAddress) {
  const key = `${extractIp(socketAddress)}:${extractPort(socketAddress)}`;
  const timeoutMs = (config.fluxapps.wsHandshakeTimeoutMs ?? 10000) + config.fluxapps.linkHandshakeDeadlineMs + 5000;
  return new Promise((resolve) => {
    let timer = null;
    let joined = null;
    let left = null;
    const done = (authenticated) => {
      clearTimeout(timer);
      peerManager.off('peerConnected', joined);
      peerManager.off('peerDisconnected', left);
      resolve(authenticated);
    };
    joined = (joinedKey) => {
      if (joinedKey !== key) return;
      const peer = peerManager.get(key);
      if (peer?.link?.authenticated) {
        done(true);
        return;
      }
      if (peer?.source === PEER_SOURCE.ARCANE) peer.close(CLOSE_CODES.NOT_ARCANE_LINK, 'not an Arcane link');
      done(false);
    };
    left = (leftKey) => { if (leftKey === key) done(false); };
    peerManager.on('peerConnected', joined);
    peerManager.on('peerDisconnected', left);
    timer = setTimeout(() => done(false), timeoutMs);
    // eslint-disable-next-line no-use-before-define
    initiateAndHandleConnection(socketAddress, PEER_SOURCE.ARCANE).catch(() => done(false));
  });
}

/**
 * Dial marked nodes until this node holds admissionLinkTarget authenticated
 * links on distinct IPs, or a pass has made its attempts.
 * @param {string} localSocketAddr
 * @param {string} myIpGroup
 * @param {function(string): Promise<boolean>} [dial] Dials a node for a link.
 * @returns {Promise<boolean>} Whether the target is held.
 */
async function holdAuthenticatedLinks(localSocketAddr, myIpGroup, dial = dialForLink) {
  const attempts = config.fluxapps.admissionLinkTarget * 2;
  const reporters = new Set();
  const ipGroups = new Set();
  for (let attempt = 0; attempt < attempts && linksShort(); attempt += 1) {
    const linkedIps = new Set(peerManager.getAuthenticatedPeers().map((peer) => peer.ip));
    // eslint-disable-next-line no-await-in-loop
    const candidate = await networkStateService.getRandomArcaneSocketAddress(localSocketAddr, (socketAddress, reporter) => {
      const ip = extractIp(socketAddress);
      const port = extractPort(socketAddress);
      return linkedIps.has(ip)
        || ipGroups.has(FluxPeerManager.getIpGroup(ip))
        || (reporter !== NetworkStateManager.SELF_REPORTED && reporters.has(reporter))
        || peerManager.isPending(`${ip}:${port}`)
        || !peerManager.canAcceptPeer(ip, port, DIRECTION.OUTBOUND, myIpGroup);
    });
    if (!candidate) break;
    reporters.add(candidate.reporter);
    ipGroups.add(FluxPeerManager.getIpGroup(extractIp(candidate.socketAddress)));
    log.info(`Dialling ${candidate.socketAddress} for an authenticated link`);
    // eslint-disable-next-line no-await-in-loop
    if (!await dial(candidate.socketAddress)) networkStateService.unmarkArcane(candidate.socketAddress);
  }
  return !linksShort();
}

// --- The discovery schedule ---
//
// One pass at a time and one timer: an earlier request replaces a later one, and
// a request made during a pass runs once the pass ends.

let discoveryTimer = null;
let discoveryDueAt = Infinity;
let discoveryInPass = false;
let discoveryRequestedMs = null;
// Moves on at each stopDiscovery: a pass, or a start waiting on the node list,
// begun before a stop schedules nothing after it.
let discoveryEpoch = 0;

/**
 * Run a discovery pass in `ms`, unless one is already due sooner.
 * @param {number} ms
 */
function scheduleDiscovery(ms) {
  if (discoveryInPass) {
    discoveryRequestedMs = discoveryRequestedMs === null ? ms : Math.min(discoveryRequestedMs, ms);
    return;
  }
  const dueAt = Date.now() + ms;
  if (discoveryTimer && discoveryDueAt <= dueAt) return;
  clearTimeout(discoveryTimer);
  discoveryDueAt = dueAt;
  // eslint-disable-next-line no-use-before-define
  discoveryTimer = setTimeout(runDiscoveryPass, ms);
}

async function runDiscoveryPass() {
  fluxEventBus.count('discovery:pass');
  discoveryTimer = null;
  discoveryDueAt = Infinity;
  discoveryInPass = true;
  const epoch = discoveryEpoch;
  let nextMs = config.fluxapps.discoveryFailRetryMs ?? 120000;
  try {
    nextMs = await fluxDiscovery();
  } finally {
    discoveryInPass = false;
    const requested = discoveryRequestedMs;
    discoveryRequestedMs = null;
    if (epoch === discoveryEpoch) {
      scheduleDiscovery(requested === null ? nextMs : Math.min(nextMs, requested));
    } else if (requested !== null) {
      scheduleDiscovery(requested);
    }
  }
}

function startDiscovery() {
  if (discoveryRunning) return;
  discoveryRunning = true;
  fluxEventBus.publish('discovery:started', {});
  // Driven by the node list arriving rather than by a retry that happens to
  // land after it. A peer holds one socket in either direction, so peers that
  // dial us while we are waiting take the very sockets we would have dialled
  // them on, and a late first pass then has nothing left to connect to.
  const epoch = discoveryEpoch;
  networkStateService.onReady(() => {
    if (epoch === discoveryEpoch) scheduleDiscovery(0);
  });
}

/**
 * Stop discovery: cancel the pass due and the report of this node's
 * authenticated links due to its peers. A pass in flight finishes without
 * scheduling another, and a start still waiting on the node list never
 * schedules its first. Discovery runs again from the next scheduleDiscovery or
 * startDiscovery.
 */
function stopDiscovery() {
  discoveryEpoch += 1;
  discoveryRunning = false;
  clearTimeout(discoveryTimer);
  discoveryTimer = null;
  discoveryDueAt = Infinity;
  discoveryRequestedMs = null;
  clearTimeout(arcaneReportTimer);
  arcaneReportTimer = null;
}

// Whether this node looks for peers - harness-only, see fluxEventBus.js.
fluxEventBus.snapshot('discovery', () => ({ running: discoveryRunning }));

async function startDiscoveryApi(req, res) {
  try {
    startDiscovery();
    return res.json(messageHelper.createSuccessMessage('Discovery started'));
  } catch (error) {
    log.error(error);
    return res.json(messageHelper.createErrorMessage(error.message || error));
  }
}

/**
 * To discover and connect to other randomly selected FluxNodes. Maintains connections with 1-2% of nodes on the Flux network. Ensures that FluxNode connections are not duplicated.
 * @returns {Promise<number>} How long to wait before the next pass.
 */
async function fluxDiscovery() {
  try {
    const syncStatus = daemonServiceMiscRpcs.isDaemonSynced();
    if (!syncStatus.data.synced) {
      throw new Error('Daemon not yet synced. Flux discovery is awaiting.');
    }

    if (!nodeConfirmationService.isConfirmed()) {
      throw new Error('Node not confirmed. Flux discovery is awaiting.');
    }

    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();

    if (!localSocketAddr) {
      throw new Error('Flux IP not detected. Flux discovery is awaiting.');
    }

    // An unknown node list and an empty one are the same value below, and acting
    // on the second when it is really the first sizes both deterministic loops
    // to zero - the node then connects to nobody and reports no error.
    if (!networkStateService.isReady()) {
      throw new Error('Network state not yet known. Flux discovery is awaiting.');
    }

    const sortedNodeList = await fluxCommunicationUtils.deterministicFluxList({
      sort: true,
      addressOnly: true,
    });

    peerManager.numberOfFluxNodes = sortedNodeList.length;

    log.info('Searching for my node on sortedNodeList');
    const fluxNodeIndex = sortedNodeList.findIndex((addr) => socketAddressesMatch(addr, localSocketAddr));
    log.info(`My node was found on index: ${fluxNodeIndex} of ${sortedNodeList.length} nodes`);
    const minDeterministicOutPeers = Math.min(sortedNodeList.length, config.fluxapps.minOutgoing);
    // const minIncomingPeers = Math.min(sortedNodeList.length, 1.5 * config.fluxapps.minIncoming);
    log.info(`Current number of outgoing connections:${peerManager.outboundCount}`);
    log.info(`Current number of incoming connections:${peerManager.inboundCount}`);
    // always try to connect to deterministic nodes
    // established deterministic outgoing connections
    let deterministicPeerConnections = false;
    const myIpGroup = FluxPeerManager.getIpGroup(extractIp(localSocketAddr));

    // established deterministic 8 outgoing connections
    for (let i = 1; i <= minDeterministicOutPeers; i += 1) {
      const fixedIndex = fluxNodeIndex + i < sortedNodeList.length ? fluxNodeIndex + i : fluxNodeIndex + i - sortedNodeList.length;
      const addr = sortedNodeList[fixedIndex];
      const ipInc = extractIp(addr);
      if (!ipInc || ipInc === extractIp(localSocketAddr)) {
        // eslint-disable-next-line no-continue
        continue;
      }
      const portInc = extractPort(addr);
      if (peerManager.shouldAttemptConnection(ipInc, portInc)) {
        deterministicPeerConnections = true;
        initiateAndHandleConnection(addr, PEER_SOURCE.DETERMINISTIC);
        // eslint-disable-next-line no-await-in-loop
        await serviceHelper.delay(DISCOVERY.connectionDelayMs);
      }
    }
    // established deterministic 8 incoming connections
    for (let i = 1; i <= minDeterministicOutPeers; i += 1) {
      const fixedIndex = fluxNodeIndex - i >= 0 ? fluxNodeIndex - i : sortedNodeList.length + fluxNodeIndex - i;
      const addr = sortedNodeList[fixedIndex];
      const ipInc = extractIp(addr);
      if (!ipInc || ipInc === extractIp(localSocketAddr)) {
        // eslint-disable-next-line no-continue
        continue;
      }
      const portInc = extractPort(addr);
      if (peerManager.shouldAttemptConnection(ipInc, portInc)) {
        // eslint-disable-next-line no-await-in-loop
        const result = await serviceHelper.axiosGet(
          `http://${ipInc}:${portInc}/flux/addoutgoingpeer/${localSocketAddr}`,
          { timeout: 5_000 },
        ).catch((error) => {
          peerManager.recordFailedConnection(ipInc, portInc);
          if (error.code !== 'ECONNREFUSED') log.error(error);
          return null;
        });

        if (result) deterministicPeerConnections = true;
      }
    }
    if (deterministicPeerConnections) {
      log.info('Connections to deterministic peers established');
    }

    await serviceHelper.delay(DISCOVERY.connectionDelayMs);

    // Process reconnect queue — retry recently disconnected outbound peers
    const reconnectCandidates = peerManager.getReconnectCandidates();
    for (const candidate of reconnectCandidates) {
      log.info(`Reconnecting to queued peer: ${candidate.key} (attempt ${candidate.attempts})`);
      initiateAndHandleConnection(`${candidate.ip}:${candidate.port}`, PEER_SOURCE.RECONNECT);
      // eslint-disable-next-line no-await-in-loop
      await serviceHelper.delay(DISCOVERY.connectionDelayMs);
    }

    // Prune expired unstable node entries periodically
    peerManager.pruneUnstableList();

    const triedIps = new Set();
    const triedIpGroups = new Set();

    // Random outbound connections
    const outThresholds = { maxCount: DISCOVERY.maxOutbound, minUniqueIps: DISCOVERY.minUniqueOutboundIps };
    let index = 0;
    while (peerManager.needsMorePeers(DIRECTION.OUTBOUND, outThresholds) && index < DISCOVERY.maxIterations) {
      index += 1;
      // eslint-disable-next-line no-await-in-loop
      const connection = await networkStateService.getRandomSocketAddress(localSocketAddr);
      if (connection) {
        const ipInc = extractIp(connection);
        const portInc = extractPort(connection);
        if (!peerManager.canAcceptPeer(ipInc, portInc, DIRECTION.OUTBOUND, myIpGroup)) {
          // eslint-disable-next-line no-continue
          continue;
        }
        const ipGroup = FluxPeerManager.getIpGroup(ipInc);
        if (triedIpGroups.has(ipGroup) || triedIps.has(ipInc)) {
          // eslint-disable-next-line no-continue
          continue;
        }
        log.info(`Adding random Flux peer: ${connection}`);
        triedIps.add(ipInc);
        triedIpGroups.add(ipGroup);
        initiateAndHandleConnection(connection);
      }
      // eslint-disable-next-line no-await-in-loop
      await serviceHelper.delay(DISCOVERY.connectionDelayMs);
    }

    // Random inbound connections
    const inThresholds = { maxCount: DISCOVERY.maxInbound, minUniqueIps: DISCOVERY.minUniqueInboundIps };
    index = 0;
    while (peerManager.needsMorePeers(DIRECTION.INBOUND, inThresholds) && index < DISCOVERY.maxIterations) {
      index += 1;
      // eslint-disable-next-line no-await-in-loop
      const connection = await networkStateService.getRandomSocketAddress(localSocketAddr);
      if (connection) {
        const ipInc = extractIp(connection);
        const portInc = extractPort(connection);
        if (!peerManager.canAcceptPeer(ipInc, portInc, DIRECTION.INBOUND, myIpGroup)) {
          // eslint-disable-next-line no-continue
          continue;
        }
        const ipGroup = FluxPeerManager.getIpGroup(ipInc);
        if (triedIpGroups.has(ipGroup) || triedIps.has(ipInc)) {
          // eslint-disable-next-line no-continue
          continue;
        }
        log.info(`Asking random Flux ${connection} to add us as a peer`);
        triedIps.add(ipInc);
        triedIpGroups.add(ipGroup);
        // eslint-disable-next-line no-await-in-loop
        await serviceHelper.axiosGet(
          `http://${ipInc}:${portInc}/flux/addoutgoingpeer/${localSocketAddr}`,
          { timeout: 5_000 },
        ).catch((error) => log.error(error));
      }
      // eslint-disable-next-line no-await-in-loop
      await serviceHelper.delay(DISCOVERY.connectionDelayMs);
    }

    // eslint-disable-next-line no-use-before-define
    const linksHeld = await holdAuthenticatedLinks(localSocketAddr, myIpGroup);
    // eslint-disable-next-line no-use-before-define
    return linksHeld ? discoveryRetryMs() : linkRecoveryDelay(true);
  } catch (error) {
    log.warn(error.message || error);
    return config.fluxapps.discoveryFailRetryMs ?? 120000;
  }
}

function initializeDiscovery() {
  const open = () => {
    // Confirmed is not the same as ready to peer. Every message an inbound peer
    // sends is checked against the node list, so a peer that arrives before the
    // list does is refused however legitimate it is - there is nothing to
    // validate it against. The two facts come from different calls to the same
    // daemon, one carrying a single record and one carrying every node, so the
    // list lands well after the confirmation and that gap is the whole of the
    // window peers were being turned away in.
    //
    // Only the first open waits: once the list is here isReady() is true and
    // this runs inline, so regaining confirmation reconnects immediately.
    networkStateService.onReady(() => {
      // The wait is not instant, and confirmation can be lost inside it. Without
      // this the callback would re-open the door straight after disconnectAll().
      // A node that cannot name itself cannot tell a request for it from one for another.
      if (!nodeConfirmationService.isConfirmed() || !ownCollateral.get()) return;

      peerManager.allowConnections();
    });
  };
  nodeConfirmationService.confirmed.onChange((confirmed) => {
    if (!confirmed) {
      log.info('fluxDiscovery - Confirmation lost, disconnecting all peers');
      peerManager.disconnectAll();
      return;
    }
    open();
  });
  // Every peer joined this node under its old collateral.
  ownCollateral.onChange(() => {
    log.info('fluxDiscovery - This node\'s collateral changed, disconnecting all peers');
    peerManager.disconnectAll();
    open();
  });
}

/**
 * Get detailed peer info for a single peer.
 * @param {FluxPeerSocket} peer
 * @returns {object}
 */
function peerToDetailedInfo(peer) {
  return {
    ip: peer.ip,
    port: peer.port,
    direction: peer.direction,
    latency: peer.latency,
    missedPongs: peer.missedPongs,
    lastPingTime: peer.lastPingTime,
    lastPongTime: peer.lastPongTime,
    connectedAt: peer.connectedAt,
    uptime: Date.now() - peer.connectedAt,
    source: peer.source,
    isAlive: peer.isAlive,
    badMessages: peer.badMessageTimestamps.length,
    capabilities: [...peer.remoteCapabilities],
    remoteClockOffsetMs: peer.remoteClockOffsetMs,
    lastTransmissionDelay: peer.lastTransmissionDelay,
    messagesReceived: peer.messagesReceived,
    messagesSent: peer.messagesSent,
    bytesReceived: peer.bytesReceived,
    bytesSent: peer.bytesSent,
    remoteVersion: peer.remoteVersion,
    reconnects: peer.reconnects,
    // Whether the link is an authenticated Arcane link (arcaneLink.js), and why
    // not when its handshake failed; null while it is running or never ran.
    authenticated: Boolean(peer.link?.authenticated),
    linkFailed: peer.link?.failed ?? null,
  };
}

/**
 * Get peers, optionally filtered by direction or specific key.
 * GET /flux/peers — all peers
 * GET /flux/peers/outbound — outbound only
 * GET /flux/peers/inbound — inbound only
 * GET /flux/peers/:ip:port — specific peer detail
 * @param {object} req Request.
 * @param {object} res Response.
 */
function getPeers(req, res) {
  const { filter } = req.params;

  if (filter === 'outbound') {
    const peers = [...peerManager.outboundValues()].map(peerToDetailedInfo);
    return res.json(messageHelper.createDataMessage(peers));
  }

  if (filter === 'inbound') {
    const peers = [...peerManager.inboundValues()].map(peerToDetailedInfo);
    return res.json(messageHelper.createDataMessage(peers));
  }

  if (filter && filter.includes('.')) {
    // Specific peer lookup by ip:port
    const peer = peerManager.get(filter);
    if (!peer) {
      return res.json(messageHelper.createErrorMessage(`Peer ${filter} not found`));
    }
    return res.json(messageHelper.createDataMessage(peerToDetailedInfo(peer)));
  }

  // All peers
  const peers = [...peerManager.allValues()].map(peerToDetailedInfo);
  return res.json(messageHelper.createDataMessage(peers));
}

/**
 * Get list of nodes flagged as unstable (5+ disconnects in 2 hours).
 * GET /flux/unstablenodes
 * @param {object} req Request.
 * @param {object} res Response.
 */
function getUnstableNodes(req, res) {
  const unstable = [];
  for (const [key, entry] of peerManager.unstableEntries()) {
    if (entry.disconnects >= 5) {
      unstable.push({
        ip: extractIp(key),
        port: String(extractPort(key)),
        disconnects: entry.disconnects,
        firstDisconnect: entry.firstDisconnect,
      });
    }
  }
  return res.json(messageHelper.createDataMessage(unstable));
}

/**
 * Get peer connection history from the ring buffer.
 * GET /flux/peerhistory — all events
 * GET /flux/peerhistory?ip=75.6.52 — filter by IP prefix
 * GET /flux/peerhistory?code=4004 — filter by close code
 * GET /flux/peerhistory?event=disconnected — filter by event type
 * GET /flux/peerhistory?limit=50 — limit results (most recent)
 * GET /flux/peerhistory?since=1773520000000 — events after timestamp
 * @param {object} req Request.
 * @param {object} res Response.
 */
async function getPeerHistory(req, res) {
  const { ip, code, event, limit, since } = req.query;
  const filters = {};
  if (since) filters.since = Number(since);
  if (ip) filters.ip = ip;
  if (code) filters.code = Number(code);
  if (event) filters.event = event;
  if (limit) filters.limit = Number(limit);
  const events = peerManager.getFilteredHistory(filters);
  return res.json(messageHelper.createDataMessage(events));
}

/**
 * Get peer exchange topology — what peers our peers have reported.
 * GET /flux/topology
 * @param {object} req Request.
 * @param {object} res Response.
 */
function getTopology(req, res) {
  const topology = {};
  for (const [reporter, entry] of peerManager.topologyEntries()) {
    topology[reporter] = {
      outbound: [...entry.outbound],
      inbound: [...entry.inbound],
    };
  }
  const data = {
    reporters: peerManager.peerTopologySize,
    knownPeers: peerManager.knownPeers.size,
    topology,
  };
  return res.json(messageHelper.createDataMessage(data));
}

/**
 * Get network health status and diagnosis history.
 * GET /flux/networkhealth
 * @param {object} req Request.
 * @param {object} res Response.
 */
function getNetworkHealth(req, res) {
  const data = {
    status: networkHealthMonitor.getStatus(),
    inSteadyState: networkHealthMonitor.isInSteadyState(),
    history: networkHealthMonitor.getDiagnosisHistory(),
  };
  return res.json(messageHelper.createDataMessage(data));
}

function logSockets() {
  const inboundMessages = { requestHash: 0, newHash: 0 };
  const outboundMessages = { requestHash: 0, newHash: 0 };

  for (const peer of peerManager.inboundValues()) {
    inboundMessages.requestHash += peer.msgMap.get('requestHash');
    inboundMessages.newHash += peer.msgMap.get('newHash');
    peer.msgMap = new Map([['requestHash', 0], ['newHash', 0]]);
  }
  for (const peer of peerManager.outboundValues()) {
    outboundMessages.requestHash += peer.msgMap.get('requestHash');
    outboundMessages.newHash += peer.msgMap.get('newHash');
    peer.msgMap = new Map([['requestHash', 0], ['newHash', 0]]);
  }

  const { requestHash: inboundRequest, newHash: inboundNew } = inboundMessages;
  const { requestHash: outboundRequest, newHash: outboundNew } = outboundMessages;

  log.info('Inbound socket info. Hash Requests: '
    + `${inboundRequest}, New Hashes: ${inboundNew}`);

  log.info('Outbound socket info. Hash Requests: '
    + `${outboundRequest}, New Hashes: ${outboundNew}`);
}

function logSocketsEvery(intervalMs) {
  // do this properly
  setInterval(logSockets, intervalMs);
}

module.exports = {
  handleAppProposal,
  verifySyncRequest,
  noteFetchMiss,
  getNetworkPaths,
  dispatchLinkMessage,
  connectedPeers,
  removePeer,
  removeIncomingPeer,
  connectedPeersInfo,
  peerResponsiveness,
  keepConnectionsAlive,
  fluxDiscovery,
  scheduleDiscovery,
  holdAuthenticatedLinks,
  dialForLink,
  linkRecoveryDelay,
  discoveryRetryMs,
  takeArcanePeers,
  startDiscovery,
  stopDiscovery,
  initializeDiscovery,
  startDiscoveryApi,
  handleAppMessages,
  addPeer,
  logSocketsEvery,
  handleAppRunningMessage,
  handleAppInstallingMessage,
  handleAppInstallingErrorMessage,
  handleTempSyncResponse,
  settleHeldAppMessage,
  handleAppRunningSyncResponse,
  handleAppInstallingSyncResponse,
  handleAppInstallingErrorsSyncResponse,
  handleIPChangedMessage,
  recordOwnAddressMove,
  recordOwnAddressMoveAtSwitch,
  announceOwnAddressMove,
  handleOwnAddressMove,
  announceRecordedOwnMovesWhenConnected,
  handleAppRemovedMessage,
  handleNodeSigtermMessage,
  handleSessionRevocation,
  handleAppInstruction,
  handleSessionRevocationsSyncResponse,
  handleAppInstructionsSyncResponse,
  initiateAndHandleConnection,
  addOutgoingPeer,
  getPeers,
  getUnstableNodes,
  getPeerHistory,
  getTopology,
  getNetworkHealth,
  openEphemeralConnection,
};
