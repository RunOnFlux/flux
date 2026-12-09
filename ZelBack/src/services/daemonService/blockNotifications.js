'use strict';

const log = require('../../lib/log');
const daemonServiceMiscRpcs = require('./daemonServiceMiscRpcs');
const daemonSubscriptionService = require('./daemonSubscriptionService');
const fluxEventBus = require('../utils/fluxEventBus');

const { TOPICS } = daemonSubscriptionService;

// The topics that announce a block, the one fluxd publishes first taken.
const BLOCK_TOPICS = [TOPICS.hashBlockHeight, TOPICS.hashBlock];

let topic = null;

/**
 * Reads fluxd's height as soon as fluxd announces a block, so every node reads a
 * block when it connects rather than at its own next poll. The read goes to the
 * height listeners, which the explorer's block processor is one of. A fluxd that
 * announces no block leaves the height to its poll.
 * @returns {string|null} The topic followed, or null when fluxd announces no block.
 */
function start() {
  if (topic) return topic;

  topic = BLOCK_TOPICS.find(daemonSubscriptionService.isTopicAvailable) ?? null;
  fluxEventBus.publish('daemon:blockNotifications', { topic });
  if (!topic) {
    log.info('blockNotifications - fluxd announces no block, its height is polled');
    return null;
  }

  daemonSubscriptionService.subscribe(topic, {
    onMessage: () => daemonServiceMiscRpcs.refreshDaemonHeight(),
    onResync: () => daemonServiceMiscRpcs.refreshDaemonHeight(),
  });
  log.info(`blockNotifications - fluxd's height is read on each ${topic}`);
  return topic;
}

module.exports = {
  start,
};
