const log = require('../../lib/log');
const fluxEventBus = require('./fluxEventBus');

/**
 * The edges a gate reports to its subscribers, and publishes as `<name>:<edge>`.
 */
const Edge = Object.freeze({
  // It opened.
  BACK: 'back',
  // It closed.
  LOST: 'lost',
  // It has been closed for its grace, every gate its grace runs while open.
  LOSS_CONFIRMED: 'lossConfirmed',
  // A gate its grace runs while closed, ending a grace running or run out.
  LOSS_FORGOTTEN: 'lossForgotten',
});

/**
 * A condition FluxOS waits on and reacts to: open or closed, with the reason of
 * its last change.
 *
 * A change is an edge: opening when open, or closing when closed, changes nothing
 * and reports nothing. A gate built unknown is neither until first set, and that
 * first open or close is an edge. Each edge is reported to every subscriber (onEdge), and a
 * named gate publishes it as `<name>:<edge>` with its reason.
 *
 * A gate stacked on others (`below`) is open only while every gate below it is
 * open: one of them closing closes it, and it opens again only on its own open()
 * once all of them are open. Its own condition is earned again after each closing
 * below it; an open() while one is closed is refused.
 *
 * A grace (setGrace) confirms a loss: closed for its time, while every gate it
 * runs `whileOpen` is open, the gate reports LOSS_CONFIRMED once. The close edge
 * starts it, or one of its `whileOpen` gates opening while the gate is closed;
 * the gate opening ends it, and one of its `whileOpen` gates closing forgets it
 * (LOSS_FORGOTTEN), confirmed or not.
 */
class AsyncGate {
  #name;

  #below;

  #open = false;

  #known = true;

  #reason = null;

  #waiters = [];

  #closedWaiters = [];

  #subscribers = new Set();

  #graceMs = null;

  #graceWhile = [];

  #graceTimer = null;

  #lossConfirmed = false;

  /**
   * @param {string|null} [name] Published as `<name>:<edge>`; unnamed, nothing is published.
   * @param {{below?: AsyncGate[], open?: boolean, unknown?: boolean}} [options]
   *   `open`: open from the start, a condition that holds until something ends it;
   *   `unknown`: neither open nor closed until first set. A gate stacked on others
   *   starts closed.
   */
  constructor(name = null, { below = [], open = false, unknown = false } = {}) {
    this.#name = name;
    this.#below = below;
    this.#open = open && !below.length;
    this.#known = !unknown;
    below.forEach((gate) => gate.onEdge((edge, reason) => {
      if (edge === Edge.LOST) this.#set(false, `${gate.name ?? 'a gate below'} lost${reason ? `: ${reason}` : ''}`);
    }));
  }

  get name() { return this.#name; }

  get ready() { return this.#open; }

  /** False only for a gate built unknown and never set since. */
  get known() { return this.#known; }

  get reason() { return this.#reason; }

  /** Whether it has been closed for its grace, the gates its grace runs while open throughout. */
  get lossConfirmed() { return this.#lossConfirmed; }

  /**
   * @param {string} [reason]
   * @returns {boolean} Whether it is open now.
   */
  open(reason = null) {
    const closedBelow = this.#below.find((gate) => !gate.ready);
    if (closedBelow) {
      log.warn(`${this.#name ?? 'gate'} not opened${reason ? ` (${reason})` : ''}: ${closedBelow.name ?? 'a gate below'} is closed`);
      return false;
    }
    this.#set(true, reason);
    return true;
  }

  /** @param {string} [reason] */
  close(reason = null) {
    this.#set(false, reason);
  }

  /** @returns {Promise<void>} Resolves once it is open; at once if it is. */
  wait() {
    if (this.#open) return Promise.resolve();
    return new Promise((resolve) => { this.#waiters.push(resolve); });
  }

  /** @returns {Promise<void>} Resolves once it is known closed; at once if it is. */
  waitClosed() {
    if (this.#known && !this.#open) return Promise.resolve();
    return new Promise((resolve) => { this.#closedWaiters.push(resolve); });
  }

  /**
   * @param {function(string, string|null): void} subscriber Called with (edge, reason) on each edge.
   * @returns {function(): void} Unsubscribes it.
   */
  onEdge(subscriber) {
    this.#subscribers.add(subscriber);
    return () => { this.#subscribers.delete(subscriber); };
  }

  /**
   * @param {function(boolean, string|null): void} subscriber Called with (open, reason) on each open and close edge.
   * @returns {function(): void} Unsubscribes it.
   */
  onChange(subscriber) {
    return this.onEdge((edge, reason) => {
      if (edge === Edge.BACK) subscriber(true, reason);
      else if (edge === Edge.LOST) subscriber(false, reason);
    });
  }

  /**
   * Gives the gate its grace: closed for `ms` while every gate in `whileOpen` is
   * open, it reports LOSS_CONFIRMED.
   * @param {number} ms
   * @param {{whileOpen?: AsyncGate[]}} [options]
   */
  setGrace(ms, { whileOpen = [] } = {}) {
    this.#graceMs = ms;
    this.#graceWhile = whileOpen;
    whileOpen.forEach((gate) => gate.onChange((open) => {
      if (open) this.#startGrace();
      else this.#forgetLoss(`${gate.name ?? 'a gate'} lost`);
    }));
    this.#startGrace();
  }

  #set(open, reason) {
    if (this.#known && open === this.#open) return;
    this.#known = true;
    this.#open = open;
    this.#reason = reason;
    const waiters = open ? this.#waiters : this.#closedWaiters;
    if (open) {
      this.#waiters = [];
      this.#stopGrace();
      this.#lossConfirmed = false;
    } else {
      this.#closedWaiters = [];
    }
    waiters.forEach((resolve) => resolve());
    this.#report(open ? Edge.BACK : Edge.LOST, reason);
    if (!open) this.#startGrace();
  }

  #startGrace() {
    if (this.#graceMs === null || this.#open || this.#graceTimer || this.#lossConfirmed) return;
    if (this.#graceWhile.some((gate) => !gate.ready)) return;
    const timer = setTimeout(async () => {
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.GATE_BEFORE_LOSS_CONFIRMED, this.#name);
      // Opened, forgotten or started again while it was held: this grace has ended.
      if (this.#graceTimer !== timer) return;
      this.#graceTimer = null;
      this.#lossConfirmed = true;
      this.#report(Edge.LOSS_CONFIRMED, this.#reason);
    }, this.#graceMs);
    this.#graceTimer = timer;
  }

  #stopGrace() {
    clearTimeout(this.#graceTimer);
    this.#graceTimer = null;
  }

  #forgetLoss(reason) {
    const held = this.#lossConfirmed || this.#graceTimer !== null;
    this.#stopGrace();
    this.#lossConfirmed = false;
    if (held) this.#report(Edge.LOSS_FORGOTTEN, reason);
  }

  #report(edge, reason) {
    if (this.#name) fluxEventBus.publish(`${this.#name}:${edge}`, { reason });
    this.#subscribers.forEach((subscriber) => {
      try { subscriber(edge, reason); } catch (error) { log.error(error); }
    });
  }
}

module.exports = { AsyncGate, Edge };
