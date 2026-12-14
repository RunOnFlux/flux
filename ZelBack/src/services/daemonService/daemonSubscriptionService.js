'use strict';

const config = require('config');

const log = require('../../lib/log');
const daemonServiceUtils = require('./daemonServiceUtils');
const fluxEventBus = require('../utils/fluxEventBus');
const { createFluxdSubscriber } = require('../utils/fluxdSubscriber');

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

/**
 * The address fluxd publishes a topic on.
 * @param {string} topic Topic name, without the `zmqpub` prefix.
 * @returns {string|null}
 */
function topicEndpoint(topic) {
  return daemonServiceUtils.getConfigValue(`zmqpub${topic}`) || null;
}

/**
 * Whether fluxd publishes a topic.
 * @param {string} topic Topic name, without the `zmqpub` prefix.
 * @returns {boolean}
 */
function isTopicAvailable(topic) {
  return topicEndpoint(topic) !== null;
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
 * Opens one socket per address for the topics consumers asked for.
 * @returns {string[]} The topics subscribed.
 */
function start() {
  if (subscribers.length) return subscribers.flatMap((subscriber) => subscriber.subscribedTopics());

  const settings = config.daemon.subscriptions;
  const byEndpoint = new Map();
  [...handlers.keys()].forEach((topic) => {
    const endpoint = topicEndpoint(topic);
    if (!endpoint) return;
    if (!byEndpoint.has(endpoint)) byEndpoint.set(endpoint, []);
    byEndpoint.get(endpoint).push(topic);
  });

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
    subscriber.start();
    subscribers.push(subscriber);
    log.info(`daemonSubscriptions - ${topics.join(', ')} on ${endpoint}`);
  });

  const subscribed = [...byEndpoint.values()].flat();
  fluxEventBus.publish('daemon:subscriptionsStarted', { topics: subscribed });
  return subscribed;
}

/**
 * Closes every socket. Consumers stay registered for the next start().
 * @returns {void}
 */
function stop() {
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
