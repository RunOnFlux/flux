'use strict';

const config = require('config');

const log = require('../../lib/log');
const daemonServiceUtils = require('./daemonServiceUtils');
const fluxEventBus = require('../utils/fluxEventBus');
const { createFluxdSubscriber } = require('../utils/fluxdSubscriber');
const { subscriberAddress } = require('../utils/zmqAddress');

const TOPICS = {
  hashBlockHeight: 'hashblockheight',
  hashBlock: 'hashblock',
};

// Why a consumer is asked to rebuild. Stable tokens rather than prose: a consumer
// logs this, and the harness compares it.
const RESYNC_REASONS = {
  messageGap: 'message_gap',
  reconnected: 'reconnected',
};

/**
 * The subscriptions to fluxd's ZMQ publisher, and the router in front of them.
 *
 * Availability is decided per topic, from where fluxd says it publishes it: flux.conf
 * on a fluxd that is read from its config file, getzmqnotifications on one that
 * reports itself. A consumer whose topic fluxd does not publish keeps its own polling.
 * Topics published on one address share one socket.
 */

const handlers = new Map();
const subscribers = [];
// The addresses and topics the open sockets were opened for.
let openedFor = null;

/**
 * The address FluxOS connects to for a topic.
 * @param {string} topic Topic name, without the `zmqpub` prefix.
 * @returns {string|null} Null where fluxd publishes it nowhere.
 */
function topicEndpoint(topic) {
  return subscriberAddress(daemonServiceUtils.getConfigValue(`zmqpub${topic}`), config.daemon.host);
}

/**
 * Whether fluxd publishes a topic, at an address it can be published on.
 * @param {string} topic Topic name, without the `zmqpub` prefix.
 * @returns {boolean}
 */
function isTopicAvailable(topic) {
  if (topicEndpoint(topic)) return true;
  const published = daemonServiceUtils.getConfigValue(`zmqpub${topic}`);
  if (published) log.warn(`daemonSubscriptions - fluxd cannot publish ${topic} on ${published}`);
  return false;
}

/**
 * Registers a consumer of a topic, before start().
 *
 * `onResync` fires when messages were missed - a sequence gap, or a reconnection
 * across which the publisher sent nothing to this node - and the consumer reads
 * what it follows again from RPC. `onDisconnect` fires when the connection to the
 * publisher drops.
 * @param {string} topic Topic name.
 * @param {{onMessage: function, onResync?: function, onDisconnect?: function}} handler Consumer callbacks.
 * @returns {void}
 */
function subscribe(topic, handler) {
  if (!Object.values(TOPICS).includes(topic)) throw new Error(`Unknown topic ${topic}`);
  if (typeof handler?.onMessage !== 'function') throw new Error(`Topic ${topic} needs an onMessage handler`);

  if (!handlers.has(topic)) handlers.set(topic, []);
  handlers.get(topic).push(handler);
}

function dispatch(topic, decoded, seq) {
  (handlers.get(topic) ?? []).forEach((handler) => handler.onMessage(decoded, seq));
}

function requestResync(topics, reason) {
  topics.forEach((topic) => {
    fluxEventBus.publish('daemon:resync', { topic, reason });
    (handlers.get(topic) ?? []).forEach((handler) => handler.onResync?.(reason));
  });
}

function tellDisconnected(topics) {
  topics.forEach((topic) => {
    (handlers.get(topic) ?? []).forEach((handler) => handler.onDisconnect?.());
  });
}

/**
 * Opens one socket per address for the topics consumers asked for, where fluxd
 * publishes them now. Called again, it opens them again only where that changed. An
 * address the socket refuses leaves its topics unsubscribed: a node starts whatever
 * its flux.conf names.
 * @returns {string[]} The topics subscribed.
 */
function start() {
  const settings = config.daemon.subscriptions;
  const byEndpoint = new Map();
  [...handlers.keys()].forEach((topic) => {
    const endpoint = topicEndpoint(topic);
    if (!endpoint) return;
    if (!byEndpoint.has(endpoint)) byEndpoint.set(endpoint, []);
    byEndpoint.get(endpoint).push(topic);
  });

  const wanted = JSON.stringify([...byEndpoint]);
  if (wanted === openedFor) return subscribers.flatMap((subscriber) => subscriber.subscribedTopics());
  // eslint-disable-next-line no-use-before-define
  stop();
  openedFor = wanted;

  byEndpoint.forEach((topics, endpoint) => {
    const subscriber = createFluxdSubscriber({
      endpoint,
      topics,
      receiveHighWaterMark: settings.receiveHighWaterMark,
      reconnectIntervalMs: settings.reconnectIntervalMs,
      reconnectMaxIntervalMs: settings.reconnectMaxIntervalMs,
      heartbeatIntervalMs: settings.heartbeatIntervalMs,
      heartbeatTimeoutMs: settings.heartbeatTimeoutMs,
      connectTimeoutMs: settings.connectTimeoutMs,
      onMessage: dispatch,
      onGap: (topic) => requestResync([topic], RESYNC_REASONS.messageGap),
      // Nothing is kept for a subscriber across an outage, so a reconnection means
      // an unknown number of missed messages.
      onConnect: ({ reconnected }) => {
        if (reconnected) requestResync(topics, RESYNC_REASONS.reconnected);
      },
      onDisconnect: () => tellDisconnected(topics),
    });
    try {
      subscriber.start();
    } catch (error) {
      log.error(`daemonSubscriptions - ${topics.join(', ')} not followed, ${endpoint} refused: ${error.message}`);
      subscriber.stop();
      return;
    }
    subscribers.push(subscriber);
    log.info(`daemonSubscriptions - ${topics.join(', ')} on ${endpoint}`);
  });

  const subscribed = subscribers.flatMap((subscriber) => subscriber.subscribedTopics());
  fluxEventBus.publish('daemon:subscriptionsStarted', { topics: subscribed });
  return subscribed;
}

/**
 * Closes every socket. Consumers stay registered for the next start().
 * @returns {void}
 */
function stop() {
  openedFor = null;
  subscribers.splice(0).forEach((subscriber) => subscriber.stop());
}

module.exports = {
  RESYNC_REASONS,
  TOPICS,
  isTopicAvailable,
  start,
  stop,
  subscribe,
};
