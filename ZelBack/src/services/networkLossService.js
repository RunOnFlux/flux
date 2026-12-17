/**
 * Holds the node out of service while it has no network.
 *
 * NetworkHealthMonitor decides when the network is lost and when it is back; this
 * only holds and releases. Held, the node stops confirming and falls off fluxd's
 * list, and off the list it gets no peers, so it could never show the network back.
 * So fluxd reporting the node expired releases the hold too and the monitor forgets
 * the loss: the operator's start is a new node, judged afresh.
 */

const log = require('../lib/log');
const nodeDosState = require('./nodeDosState');
const fluxEventBus = require('./utils/fluxEventBus');

const DOS_MESSAGE_PREFIX = 'Network lost';
const OWNER = nodeDosState.StickyDosOwner.NETWORK_LOSS;

let started = false;
let stops = [];
let forgetLoss = () => {};

function hold() {
  if (nodeDosState.isStickyDosHeldBy(OWNER)) return;
  nodeDosState.setStickyDos(OWNER, `${DOS_MESSAGE_PREFIX}: no peer has connected since this node lost every peer. Check this node's network connection.`);
  fluxEventBus.publish('networkLoss:held', {});
}

/**
 * @param {string} reason Logged and published.
 * @returns {void}
 */
function release(reason) {
  if (!nodeDosState.isStickyDosHeldBy(OWNER)) return;
  log.info(`networkLoss - clearing sticky DOS (${reason})`);
  nodeDosState.clearStickyDos(OWNER);
  fluxEventBus.publish('networkLoss:released', { reason });
}

function noteExpired() {
  if (!started) return;
  forgetLoss();
  release('fluxd reports this node expired');
}

/**
 * @param {object} injected
 * @param {function(function(): void): function(): void} injected.onNetworkLost
 * @param {function(function(): void): function(): void} injected.onNetworkBack
 * @param {function(function(): void): void} injected.onNodeExpired
 * @param {function(): void} injected.forgetLoss The monitor forgets a loss.
 * @returns {void}
 */
function start(injected) {
  if (started) return;
  started = true;
  ({ forgetLoss } = injected);
  stops = [
    injected.onNetworkLost(hold),
    injected.onNetworkBack(() => release('a peer connected')),
  ];
  injected.onNodeExpired(noteExpired);
}

/**
 * Stops listening. A hold it set stays: a node going down does not get its
 * network back by doing so.
 * @returns {void}
 */
function stop() {
  started = false;
  stops.forEach((off) => off());
  stops = [];
  forgetLoss = () => {};
}

module.exports = {
  start,
  stop,
  DOS_MESSAGE_PREFIX,
};
