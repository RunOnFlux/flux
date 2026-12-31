'use strict';

const config = require('config');

const log = require('../../lib/log');
const daemonServiceMiscRpcs = require('./daemonServiceMiscRpcs');
const daemonServiceUtils = require('./daemonServiceUtils');
const daemonSubscriptionService = require('./daemonSubscriptionService');
const fluxEventBus = require('../utils/fluxEventBus');

const { RESYNC_REASONS, TOPICS } = daemonSubscriptionService;

/**
 * When FluxOS reads fluxd's height. Everything that follows the chain follows the
 * reads (daemonServiceMiscRpcs.onDaemonHeight) and knows nothing of the mode.
 *
 * polling    the height is read every daemonInfoIntervalMs. Every node starts here,
 *            and stays where fluxd announces no block: one that is first syncing,
 *            that does not publish the topic, or whose address cannot be reached.
 * announced  the height is read when fluxd announces a block. Entered at the first
 *            announcement, never on the strength of what fluxd is set to publish.
 *            Left when nothing has been announced for silenceThresholdMs, when the
 *            connection to fluxd's publisher drops, and when fluxd does not answer.
 */
const Mode = Object.freeze({ polling: 'polling', announced: 'announced' });

// What a read is made for.
const Cause = Object.freeze({
  started: 'started',
  announcement: 'block announced',
  timer: 'nothing announced',
  disconnected: 'publisher disconnected',
  reconnected: 'publisher reconnected',
});

// The topics that announce a block, the one fluxd publishes first taken.
const BLOCK_TOPICS = [TOPICS.hashBlockHeight, TOPICS.hashBlock];

let mode = Mode.polling;
let topic = null;
// The read that comes when nothing causes one sooner.
let nextRead = null;
// The run of reads under way, and the cause of the one to make after the current.
let reads = null;
let pendingCause = null;

function nextReadMs() {
  return mode === Mode.announced
    ? config.daemon.subscriptions.silenceThresholdMs
    : config.fluxapps.daemonInfoIntervalMs;
}

function enter(next, reason) {
  if (next === mode) return;
  mode = next;
  log.info(`daemonHeightSource - ${mode}: ${reason}`);
  fluxEventBus.publish('daemon:heightMode', { mode, reason });
}

async function runReads() {
  while (pendingCause) {
    const cause = pendingCause;
    pendingCause = null;
    // eslint-disable-next-line no-await-in-loop
    const answered = await daemonServiceMiscRpcs.refreshDaemonHeight();
    if (!answered) enter(Mode.polling, 'fluxd did not answer');
    else enter(cause === Cause.announcement ? Mode.announced : Mode.polling, cause);
  }
  reads = null;
  // eslint-disable-next-line no-use-before-define
  nextRead = setTimeout(readHeight, nextReadMs(), Cause.timer);
}

/**
 * Reads the height now. Reads do not overlap: those asked for during one are made
 * as a single read after it, for the latest cause.
 * @param {string} cause One of Cause.
 * @returns {Promise<void>} Resolves once the height has been read.
 */
function readHeight(cause) {
  pendingCause = cause;
  if (!reads) {
    clearTimeout(nextRead);
    reads = runReads();
  }
  return reads;
}

/**
 * Follows the block topic fluxd publishes, once there is one: the first that
 * appears, at boot or later. Reads nothing.
 * @returns {void}
 */
function followAnnouncements() {
  if (topic) return;

  topic = BLOCK_TOPICS.find(daemonSubscriptionService.isTopicAvailable) ?? null;
  fluxEventBus.publish('daemon:blockNotifications', { topic });
  if (!topic) {
    log.info('daemonHeightSource - fluxd announces no block this node can follow');
    return;
  }

  log.info(`daemonHeightSource - following ${topic}`);
  daemonSubscriptionService.subscribe(topic, {
    onMessage: () => {
      daemonServiceUtils.chainTipMoved();
      return readHeight(Cause.announcement);
    },
    // A gap is seen by the announcement after it.
    onResync: (reason) => {
      daemonServiceUtils.chainTipMoved();
      return readHeight(reason === RESYNC_REASONS.messageGap ? Cause.announcement : Cause.reconnected);
    },
    onDisconnect: () => readHeight(Cause.disconnected),
  });
}

/**
 * Starts reading fluxd's height, for the life of the process. Called after
 * waitForFluxd, which learns where fluxd publishes each topic, and before
 * daemonSubscriptionService.start, which opens the connection. Called again, it is
 * one more read.
 * @returns {Promise<void>} Resolves once the height has been read.
 */
function start() {
  followAnnouncements();
  return readHeight(Cause.started);
}

/**
 * @returns {string} One of Mode.
 */
function currentMode() {
  return mode;
}

module.exports = {
  Mode,
  currentMode,
  followAnnouncements,
  start,
};
