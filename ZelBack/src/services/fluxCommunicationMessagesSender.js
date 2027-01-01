/* eslint-disable no-underscore-dangle */
const config = require('config');
const hash = require('object-hash');
const log = require('../lib/log');
const serviceHelper = require('./serviceHelper');
const messageHelper = require('./messageHelper');
const dbHelper = require('./dbHelper');
const { peerManager } = require('./utils/peerState');
const cacheManager = require('./utils/cacheManager').default;
const { serialiseAndSignFluxBroadcast, getFluxMessageSignature } = require('./utils/fluxBroadcastHelper');
const fluxEventBus = require('./utils/fluxEventBus');
const globalState = require('./utils/globalState');
const appInstructionStore = require('./appInstructions/appInstructionStore');
const { declaredIntent } = require('./utils/messageRoutes');
const { INTENT } = require('./utils/messageIntent');

const myMessageCache = cacheManager.tempMessageCache;

/**
 * Sign and send a message to a peer.
 * @param {object} message Message to sign and send.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer Peer to send to.
 * @param {object} [options]
 * @param {boolean} [options.awaitDrain] Resolve once the socket has taken the frame.
 * @param {function(object): Buffer} [options.encode] Puts the signed broadcast into a binary frame.
 */
async function sendSignedMessage(message, peer, options = {}) {
  try {
    const signed = await serialiseAndSignFluxBroadcast(message);
    if (!signed) return;
    const messageSigned = options.encode ? options.encode(JSON.parse(signed)) : signed;
    if (options.awaitDrain) {
      await peer.sendAsync(messageSigned);
    } else {
      peer.send(messageSigned);
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * To respond with app message.
 * @param {object} msgObj Message object with data.type and hashes.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer Peer that requested the message.
 * @returns {void}
 */
async function respondWithAppMessage(msgObj, peer) {
  try {
    // check if we have it database of permanent appMessages
    // eslint-disable-next-line global-require
    const messageVerifier = require('./appMessaging/messageVerifier');
    const appsMessages = [];
    if (!msgObj.data) {
      throw new Error('Invalid Flux App Request message');
    }

    const message = msgObj.data;

    if (message.version !== 1 && message.version !== 2) {
      throw new Error(`Invalid Flux App Request message, version ${message.version} not supported`);
    }

    if (message.version === 1) {
      if (typeof message.hash !== 'string') {
        throw new Error('Invalid Flux App Request message, hash propery is mandatory on version 1');
      }
      appsMessages.push(message.hash);
    }

    if (message.version === 2) {
      if (!message.hashes || !Array.isArray(message.hashes) || message.hashes.length > 500) {
        throw new Error('Invalid Flux App Request v2 message');
      }
      for (let i = 0; i < message.hashes.length; i += 1) {
        if (typeof message.hashes[i] !== 'string') {
          throw new Error('Invalid Flux App Request v2 message');
        }
        appsMessages.push(message.hashes[i]);
      }
    }

    fluxEventBus.publish('hashRequest:received', { peer: peer.key, count: appsMessages.length });
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.HASH_REQUEST_BEFORE_ANSWER, peer.ip);

    let found = 0;
    // eslint-disable-next-line no-restricted-syntax
    for (const hash of appsMessages) {
      if (myMessageCache.has(hash)) {
        const tempMesResponse = myMessageCache.get(hash);
        if (tempMesResponse) {
          sendSignedMessage(tempMesResponse, peer);
          found += 1;
          // eslint-disable-next-line no-continue
          continue;
        }
      }
      let temporaryAppMessage = null;
      // eslint-disable-next-line no-await-in-loop
      const appMessage = await messageVerifier.checkAppMessageExistence(hash) || await messageVerifier.checkAppTemporaryMessageExistence(hash);
      if (appMessage) {
        temporaryAppMessage = { // specification of temp message
          type: appMessage.type,
          version: appMessage.version,
          appSpecifications: appMessage.appSpecifications,
          hash: appMessage.hash,
          timestamp: appMessage.timestamp,
          signature: appMessage.signature,
          // Part of what an unpaid message's admitting node signed, where it set one.
          arcaneSender: appMessage.arcaneSender,
          // An unpaid message's client tag, the cap a submitter range granted its
          // client, and the signature of the node that admitted it over the
          // message. A permanent message has none of them.
          ...(appMessage.origin && {
            clientTag: appMessage.clientTag,
            clientTagHeight: appMessage.clientTagHeight,
            ...(Number.isInteger(appMessage.clientTagCap) && { clientTagCap: appMessage.clientTagCap }),
            origin: appMessage.origin,
          }),
        };
        sendSignedMessage(temporaryAppMessage, peer);
        found += 1;
      }
      myMessageCache.set(hash, temporaryAppMessage);
      // eslint-disable-next-line no-await-in-loop
      await serviceHelper.delay(150);
    }

    fluxEventBus.publish('hashRequest:responded', { peer: peer.key, requested: appsMessages.length, found });
    // else do nothing. We do not have this message. And this Flux would be requesting it from other peers soon too.
  } catch (error) {
    log.error(error);
  }
}

/**
 * Answer a peer asking for network policy newer than the sequence it holds.
 *
 * EVERY ask is answered, in one of three ways, because a peer that says nothing is
 * indistinguishable from a peer that is not there:
 *
 *   the bundle    this node holds something strictly newer
 *   seq: <mine>   it holds policy and is not ahead of the asker
 *   seq: null     it holds no policy at all
 *
 * Only the first is checkable. The other two are claims the asker cannot verify, and it
 * acts on them anyway - see policyStore.notePeerSeq for exactly what that buys and what it
 * costs. Silence was the older answer here, on the grounds that an unverifiable claim is
 * worth nothing; the reason it was wrong is that it leaves the asker unable to tell "my
 * peers agree I am current" from "my peers are asleep", and a node that cannot tell those
 * apart has no way to know whether the policy it restored from disk is still the
 * network's. A malformed or wrong-version ask is still answered with silence.
 *
 * The bundle is served as the bytes this node verified, not a re-serialisation: the signature
 * covers those bytes and nothing else.
 * @param {object} msgObj The request.
 * @param {object} peer Peer socket to answer on.
 */
async function respondWithPolicy(msgObj, peer) {
  try {
    // eslint-disable-next-line global-require
    const policyStore = require('./policyStore');
    const message = msgObj.data;
    if (!message || message.version !== 1) return;
    const askerSeq = Number.isInteger(message.seq) ? message.seq : 0;
    // Echoed so the asker can tell which of its asks this settles. A peer that does not
    // send one gets undefined back, and the asker falls back to identifying it by socket.
    const { correlationId } = message;

    // A node with no bundle answers `seq: null` - it says so, rather than saying nothing.
    //
    // It must not answer 0: to an asker at 5 that reads as "you are not behind me", which
    // is true and useless, and the asker would take an empty peer for agreement. But
    // silence is no better, and for the same reason the branch below exists - a peer that
    // says nothing is indistinguishable from a peer that is not there. Three different
    // states, three different answers:
    //
    //   seq >= mine   this peer has policy, and I am not ahead of it
    //   seq null      this peer is alive and has no policy at all
    //   no reply      this peer is not answering
    //
    // The third is the only one that means "ask someone else". The second is what tells a
    // node the NETWORK is empty rather than unreachable, which is the cold-start case.
    const raw = await policyStore.getRawBundle();
    if (!raw) {
      await sendSignedMessage({
        type: 'fluxpolicyseq', version: 1, seq: null, correlationId,
      }, peer);
      return;
    }

    if (policyStore.getSeq() <= askerSeq) {
      // Nothing newer to give - but say so, rather than saying nothing.
      //
      // "I have nothing newer" is a claim the asker cannot check, and it grants nothing:
      // what comes back is a sequence. What it gives the asker is the difference between
      // "my peers agree I am current" and "my peers are asleep", which silence cannot
      // express - and a node that cannot tell those apart has no way to know whether the
      // policy it restored from disk is still the network's.
      //
      // A PEER THAT LIES LOW IS ACTED ON: policyStore.notePeerSeq takes a sequence at or
      // below its own as confirmation, and that opens the acquisition gate. It is safe
      // for a reason that has nothing to do with trusting the claim - a peer that is
      // genuinely ahead does not send one. It sends the BUNDLE, on the line below, which
      // is signed and checked. Being ahead is proven; only being level is asserted.
      //
      // So a liar can bring confirmation forward by however long the real bundle takes to
      // arrive, and nothing else: the ask goes to every peer, and any peer that is ahead
      // answers with the thing that overrules the lie. For the lie to stand, every peer
      // would have to be at or below this node - which is the network being level, and
      // confirmation being correct. A peer that lies high costs one request and a
      // refused bundle.
      await sendSignedMessage({
        type: 'fluxpolicyseq', version: 1, seq: policyStore.getSeq(), correlationId,
      }, peer);
      return;
    }

    await sendSignedMessage({
      type: 'fluxpolicy', version: 1, bundle: raw, correlationId,
    }, peer);
  } catch (error) {
    log.error(error);
  }
}

/**
 * Ask ONE peer, which is the only way this node puts the question: policyStore asks each
 * capable peer as it arrives rather than broadcasting.
 *
 * respondWithPolicy answers a targeted request exactly as it answers a broadcast one, so
 * this needs nothing on the far side.
 * @param {object} peer The peer socket to ask.
 * @param {number} seq What this node holds.
 */
async function requestPolicyFromPeer(peer, seq, correlationId) {
  await sendSignedMessage({
    type: 'fluxpolicyrequest', version: 1, seq, correlationId,
  }, peer);
}

/**
 * Tell direct peers this node has adopted a sequence.
 *
 * Sent ON ADOPTION, never on a timer. That is what keeps it affordable: the traffic is
 * bounded by how often policy changes -- weekly at most -- rather than by how often nodes
 * check, and a periodic announcement would be the same volume forever. Each node that adopts
 * announces to its own peers, so a change spreads outwards in seconds instead of waiting out
 * a refresh interval on every node independently.
 *
 * It carries the sequence only. A peer cannot check a claim about a number, so it is a prompt
 * to ask rather than something to believe -- and what comes back is a signed bundle, which it
 * can check. A peer claiming a sequence it cannot produce costs one request and nothing else.
 * @param {number} seq The sequence just adopted.
 */
async function announcePolicySeq(seq) {
  // To the peers that speak this, rather than to all of them. A peer without the
  // capability has no handler for the type, so the announcement reaches it as an
  // unrecognised-type warning in its log and nothing else - once per adoption, per
  // node, across the fleet.
  //
  // Signed once and sent to each, which is what a broadcast does anyway.
  const peers = peerManager.getPolicyCapablePeers();
  if (!peers.length) return;
  const signed = await serialiseAndSignFluxBroadcast({ type: 'fluxpolicyseq', version: 1, seq });
  if (!signed) return;
  peers.forEach((peer) => peer.send(signed));
}

/**
 * Send a broadcast this node created to the peers that claim a capability, signed once.
 * A peer without the capability has no handler for the type.
 * @param {object} dataToBroadcast
 * @param {string} capability
 * @returns {Promise<object|null>} The signed broadcast, parsed; null when this node cannot sign.
 */
async function announceToCapablePeers(dataToBroadcast, capability) {
  const serialised = await serialiseAndSignFluxBroadcast(dataToBroadcast);
  if (!serialised) return null;
  // eslint-disable-next-line no-use-before-define
  const message = keepOwnBroadcast(serialised);
  peerManager.getCapablePeers(capability).forEach((peer) => peer.send(serialised));
  return message;
}

/**
 * Keep a message this node created, for a peer that received it to ask for it
 * again: a copy that arrives while another is verified is dropped, and its sender
 * is asked if that copy fails.
 * @param {string} serialised The signed broadcast.
 * @returns {object} The signed broadcast, parsed.
 */
function keepOwnBroadcast(serialised) {
  const message = JSON.parse(serialised);
  if (declaredIntent(message.data.type) === INTENT.ANNOUNCE) {
    cacheManager.announcementStore.set(hash(message.data), message);
  }
  return message;
}

/**
 * Relay a message to all connected peers (both directions), excluding the sender.
 * @param {string} data Serialised message data.
 * @param {string} [excludeKey] Peer key (ip:port) to exclude (the sender).
 */
async function relay(data, excludeKey) {
  await peerManager.broadcast(data, { exclude: excludeKey });
}

/**
 * Sign a message this node sends, and keep it for a peer that asks for it again.
 * A caller that records the message signs it, records it, then sends it
 * (sendToAll), so a peer that links while it is being sent finds it in the state
 * sync its link starts.
 * @param {object} dataToBroadcast Data to broadcast.
 * @returns {Promise<{serialised: string, message: object}|null>} null when this
 *   node cannot sign as itself
 */
async function signBroadcast(dataToBroadcast) {
  const serialised = await serialiseAndSignFluxBroadcast(dataToBroadcast);
  if (!serialised) return null;
  return { serialised, message: keepOwnBroadcast(serialised) };
}

/**
 * Send a message signBroadcast signed to all connected peers (both directions).
 * @param {string} serialised The signed broadcast.
 * @returns {Promise<void>}
 */
async function sendToAll(serialised) {
  await relay(serialised);
}

/**
 * Sign once, send to all connected peers (both directions).
 * @param {object} dataToBroadcast Data to broadcast.
 * @returns {Promise<object|null>} The signed broadcast, null when this node cannot sign
 */
async function broadcastMessageToAll(dataToBroadcast) {
  const signed = await signBroadcast(dataToBroadcast);
  if (!signed) return null;
  await sendToAll(signed.serialised);
  return signed.message;
}

/**
 * Sign and send to a random outbound peer.
 * @param {object} dataToBroadcast Data to broadcast.
 */
async function broadcastMessageToRandomOutgoing(dataToBroadcast) {
  const serialisedData = await serialiseAndSignFluxBroadcast(dataToBroadcast);
  if (!serialisedData) return;
  keepOwnBroadcast(serialisedData);
  const peer = peerManager.getRandomPeer('outbound');
  if (peer) peer.send(serialisedData);
}

/**
 * Sign and send to a random inbound peer.
 * @param {object} dataToBroadcast Data to broadcast.
 */
async function broadcastMessageToRandomIncoming(dataToBroadcast) {
  const serialisedData = await serialiseAndSignFluxBroadcast(dataToBroadcast);
  if (!serialisedData) return;
  keepOwnBroadcast(serialisedData);
  const peer = peerManager.getRandomPeer('inbound');
  if (peer) peer.send(serialisedData);
}

/**
 * @deprecated Use broadcastMessageFromUser instead. Sends to all peers.
 */
async function broadcastMessageToOutgoingFromUser(req, res) {
  log.warn('broadcastMessageToOutgoingFromUser is deprecated, use broadcastMessageFromUser');
  return broadcastMessageFromUser(req, res);
}

/**
 * @deprecated Use broadcastMessageFromUserPost instead. Sends to all peers.
 */
async function broadcastMessageToOutgoingFromUserPost(req, res) {
  log.warn('broadcastMessageToOutgoingFromUserPost is deprecated, use broadcastMessageFromUserPost');
  return broadcastMessageFromUserPost(req, res);
}

/**
 * @deprecated Use broadcastMessageFromUser instead. Sends to all peers.
 */
async function broadcastMessageToIncomingFromUser(req, res) {
  log.warn('broadcastMessageToIncomingFromUser is deprecated, use broadcastMessageFromUser');
  return broadcastMessageFromUser(req, res);
}

/**
 * @deprecated Use broadcastMessageFromUserPost instead. Sends to all peers.
 */
async function broadcastMessageToIncomingFromUserPost(req, res) {
  log.warn('broadcastMessageToIncomingFromUserPost is deprecated, use broadcastMessageFromUserPost');
  return broadcastMessageFromUserPost(req, res);
}

/**
 * To broadcast message from user. Handles messages to outgoing and incoming peers. Only accessible by admins and Flux team members.
 * @param {object} req Request.
 * @param {object} res Response.
 */
async function broadcastMessageFromUser(req, res) {
  try {
    let { data } = req?.params || {};
    data = data || req?.query?.data;
    if (data === undefined || data === null) {
      throw new Error('No message to broadcast attached.');
    }
    let message;

    await broadcastMessageToAll(data);
    message = messageHelper.createSuccessMessage('Message successfully broadcasted to Flux network');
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
 * To broadcast message from user after data is processed. Handles messages to outgoing and incoming peers. Only accessible by admins and Flux team members.
 * @param {object} req Request.
 * @param {object} res Response.
 */
async function broadcastMessageFromUserPost(req, res) {
  try {
    if (!req.bodyBytes) {
      throw new Error('No message to broadcast attached.');
    }
    const processedBody = req.body;
    let message;

    await broadcastMessageToAll(processedBody);
    message = messageHelper.createSuccessMessage('Message successfully broadcasted to Flux network');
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
 * Sends a sync answer as it is read: messages of at most syncAnswerBatchSize
 * events and syncAnswerBatchBytes bytes of events, the last marked done. An event
 * over gossipMessageMaxBytes is not sent: no node takes one.
 * @param {object} peer
 * @param {function(Array, boolean): Promise<void>} send Sends one message.
 * @param {string} label For the log.
 * @returns {{add: function(object): Promise<void>, finish: function(): Promise<void>}}
 */
function syncAnswerBatches(peer, send, label) {
  const maxCount = config.fluxapps.syncAnswerBatchSize;
  const maxBytes = config.fluxapps.syncAnswerBatchBytes;
  const maxEventBytes = config.fluxapps.gossipMessageMaxBytes;
  let batch = [];
  let bytes = 0;
  let total = 0;
  const flush = async (done) => {
    log.info(`${label} - Sending ${done ? 'final' : 'chunk of'} ${batch.length} to ${peer.key}${done ? ` (total: ${total + batch.length})` : ''}`);
    await send(batch, done);
    total += batch.length;
    batch = [];
    bytes = 0;
  };
  return {
    async add(event) {
      const eventBytes = Buffer.byteLength(JSON.stringify(event));
      if (eventBytes > maxEventBytes) {
        log.warn(`${label} - Not sending a ${eventBytes} byte event to ${peer.key}: over ${maxEventBytes} bytes`);
        return;
      }
      if (batch.length && bytes + eventBytes > maxBytes) await flush(false);
      batch.push(event);
      bytes += eventBytes;
      if (batch.length >= maxCount) await flush(false);
    },
    finish: () => flush(true),
  };
}

async function respondWithTempMessages(peer, sinceTimestamp = 0) {
  try {
    // A node still catching up holds SOME of the network's pending
    // registrations and cannot say which ones it is missing; the asker cannot
    // tell a short set from the whole one, so this node refuses until it holds
    // the whole stream.
    if (!globalState.syncStream('apptemp').ready) {
      log.info(`respondWithTempMessages - Refusing ${peer.key}: this node does not hold every pending message (${globalState.syncStream('apptemp').reason ?? 'not yet synced'})`);
      await sendSignedMessage({ type: 'fluxapptempsync', version: 1, messages: [], done: true, refused: true }, peer, { awaitDrain: true });
      fluxEventBus.publish('sync:refused', { syncType: 'fluxapptempsync', peer: peer.key });
      return;
    }

    const globalAppsTempMessages = config.database.appsglobal.collections.appsTemporaryMessages;
    const db = dbHelper.databaseConnection();
    const database = db.db(config.database.appsglobal.database);
    const query = sinceTimestamp > 0 ? { receivedAt: { $gt: new Date(sinceTimestamp) } } : {};
    const cursor = database.collection(globalAppsTempMessages)
      .find(query, { projection: { _id: 0, receivedAt: 0, expireAt: 0 } })
      .sort({ receivedAt: 1 });

    const answer = syncAnswerBatches(
      peer,
      (messages, done) => sendSignedMessage({
        type: 'fluxapptempsync', version: 1, messages, done,
      }, peer, { awaitDrain: true }),
      'respondWithTempMessages',
    );
    for await (const msg of cursor) {
      await answer.add({
        type: msg.type,
        version: msg.version,
        appSpecifications: msg.appSpecifications,
        hash: msg.hash,
        timestamp: msg.timestamp,
        signature: msg.signature,
        arcaneSender: msg.arcaneSender,
        ...(msg.origin && {
          clientTag: msg.clientTag,
          clientTagHeight: msg.clientTagHeight,
          ...(Number.isInteger(msg.clientTagCap) && { clientTagCap: msg.clientTagCap }),
          origin: msg.origin,
        }),
      });
    }
    await answer.finish();
  } catch (error) {
    log.error(error);
  }
}

async function streamBatchedSync(peer, {
  stream, sinceTimestamp, collectionName, validityMs, query, projection, sort = { broadcastedAt: 1 }, messageType, label,
}) {
  try {
    // A NODE THAT DOES NOT HOLD THE STREAM YET SAYS SO, rather than sending what
    // it happens to hold. An empty response and a complete one are the same
    // three fields on the wire, so three booting nodes answering with what they
    // have could tell the asker the network was empty without one of them
    // saying anything false. Decided per stream, at the moment of asking.
    if (!globalState.syncStream(stream).ready) {
      log.info(`${label} - Refusing ${peer.key}: this node does not hold all of ${stream} (${globalState.syncStream(stream).reason ?? 'not yet synced'})`);
      await sendSignedMessage({ type: messageType, messages: [], done: true, refused: true }, peer, { awaitDrain: true });
      fluxEventBus.publish('sync:refused', { syncType: messageType, peer: peer.key });
      return;
    }

    const db = dbHelper.databaseConnection();
    const database = db.db(config.database.appsglobal.database);

    const adjustedTimestamp = sinceTimestamp > 0
      ? new Date(sinceTimestamp - (peer.remoteClockOffsetMs || 0))
      : new Date(0);
    const validAfter = new Date(Date.now() - validityMs);
    const minTimestamp = adjustedTimestamp > validAfter ? adjustedTimestamp : validAfter;

    const finalQuery = query ? query(minTimestamp) : { broadcastedAt: { $gt: minTimestamp } };
    const finalProjection = projection ?? { _id: 0, expireAt: 0 };
    const cursor = database.collection(collectionName)
      .find(finalQuery, { projection: finalProjection })
      .sort(sort);

    const answer = syncAnswerBatches(
      peer,
      (messages, done) => sendSignedMessage({ type: messageType, messages, done }, peer, { awaitDrain: true }),
      label,
    );
    for await (const doc of cursor) {
      await answer.add(doc);
    }
    await answer.finish();
  } catch (error) {
    log.error(error);
  }
}

async function respondWithAppRunningMessages(peer, sinceTimestamp = 0) {
  return streamBatchedSync(peer, {
    stream: 'apprunning',
    sinceTimestamp,
    collectionName: config.database.appsglobal.collections.appStateEvents,
    validityMs: 125 * 60 * 1000,
    query: (min) => ({ $or: [{ broadcastedAt: { $gt: min } }, { createdAt: { $gt: min } }] }),
    projection: { _id: 0, expireAt: 0 },
    messageType: 'fluxapprunningsync',
    label: 'respondWithAppRunningMessages',
  });
}

async function respondWithAppInstallingMessages(peer, sinceTimestamp = 0) {
  return streamBatchedSync(peer, {
    stream: 'appinstalling',
    sinceTimestamp,
    collectionName: config.database.appsglobal.collections.appsInstallingBroadcasts,
    validityMs: 15 * 60 * 1000,
    messageType: 'fluxappinstallingsync',
    label: 'respondWithAppInstallingMessages',
  });
}

async function respondWithAppInstallingErrorsMessages(peer, sinceTimestamp = 0) {
  return streamBatchedSync(peer, {
    stream: 'apperrors',
    sinceTimestamp,
    collectionName: config.database.appsglobal.collections.appsInstallingErrorsBroadcasts,
    validityMs: 24 * 60 * 60 * 1000,
    projection: { _id: 0 },
    messageType: 'fluxappinstallingerrorssync',
    label: 'respondWithAppInstallingErrorsMessages',
  });
}

// A revocation is held until what it refuses can no longer be presented: a day for
// a grant cutoff, a delegation's lifetime (at most 30 days) for a delegation.
const SESSION_REVOCATION_VALIDITY_MS = 31 * 24 * 60 * 60 * 1000;

/**
 * Every session revocation this node holds that it received after the asked time,
 * as the signed lines a peer verifies itself.
 * @param {object} peer
 * @param {number} [sinceTimestamp]
 * @returns {Promise<void>}
 */
async function respondWithSessionRevocations(peer, sinceTimestamp = 0) {
  return streamBatchedSync(peer, {
    stream: 'sessionrevocations',
    sinceTimestamp,
    collectionName: config.database.appsglobal.collections.sessionRevocations,
    validityMs: SESSION_REVOCATION_VALIDITY_MS,
    query: (min) => ({ receivedAt: { $gt: min } }),
    projection: { _id: 0, line: 1, sig: 1 },
    sort: { receivedAt: 1 },
    messageType: 'fluxsessionrevocationssync',
    label: 'respondWithSessionRevocations',
  });
}

/**
 * Every app instruction this node holds whose app's record changed after the asked
 * time, as the signed instructions a peer verifies itself. An instruction lasts as
 * long as its app, so none is left out for its age.
 * @param {object} peer
 * @param {number} [sinceTimestamp]
 * @returns {Promise<void>}
 */
async function respondWithAppInstructions(peer, sinceTimestamp = 0) {
  try {
    if (!globalState.syncStream('appinstructions').ready) {
      log.info(`respondWithAppInstructions - Refusing ${peer.key}: this node does not hold all of appinstructions (${globalState.syncStream('appinstructions').reason ?? 'not yet synced'})`);
      await sendSignedMessage({ type: 'fluxappinstructionssync', messages: [], done: true, refused: true }, peer, { awaitDrain: true });
      fluxEventBus.publish('sync:refused', { syncType: 'fluxappinstructionssync', peer: peer.key });
      return;
    }
    const database = dbHelper.databaseConnection().db(config.database.appsglobal.database);
    const adjusted = sinceTimestamp > 0 ? new Date(sinceTimestamp - (peer.remoteClockOffsetMs || 0)) : new Date(0);
    const cursor = database.collection(config.database.appsglobal.collections.appInstructions)
      .find({ receivedAt: { $gt: adjusted } }, { projection: { _id: 0, app: 1, components: 1 } })
      .sort({ receivedAt: 1 });
    const answer = syncAnswerBatches(
      peer,
      (messages, done) => sendSignedMessage({ type: 'fluxappinstructionssync', messages, done }, peer, { awaitDrain: true }),
      'respondWithAppInstructions',
    );
    for await (const record of cursor) {
      // eslint-disable-next-line no-restricted-syntax
      for (const signed of appInstructionStore.signedInstructions(record)) await answer.add(signed);
    }
    await answer.finish();
  } catch (error) {
    log.error(error);
  }
}

module.exports = {
  relay,
  announceToCapablePeers,
  syncAnswerBatches,
  announcePolicySeq,
  requestPolicyFromPeer,
  respondWithPolicy,
  sendSignedMessage,
  respondWithAppMessage,
  respondWithTempMessages,
  respondWithAppRunningMessages,
  respondWithAppInstallingMessages,
  respondWithAppInstallingErrorsMessages,
  respondWithSessionRevocations,
  respondWithAppInstructions,
  serialiseAndSignFluxBroadcast,
  getFluxMessageSignature,
  broadcastMessageToOutgoingFromUser,
  broadcastMessageToOutgoingFromUserPost,
  broadcastMessageToIncomingFromUser,
  broadcastMessageToIncomingFromUserPost,
  broadcastMessageToAll,
  signBroadcast,
  sendToAll,
  broadcastMessageFromUser,
  broadcastMessageFromUserPost,
  broadcastMessageToRandomOutgoing,
  broadcastMessageToRandomIncoming,
};
