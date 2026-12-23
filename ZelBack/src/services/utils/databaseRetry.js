// Work the local database did not complete, run again once it may: when the database next
// answers after not answering, or RETRY_MS after the failure while it went on answering,
// whichever comes first. An error the database answered with marks no moment of its own.

const globalState = require('./globalState');

const RETRY_MS = 60000;

class DatabaseRetry {
  // name -> { timer, unsubscribe }
  #pending = new Map();

  /**
   * Runs `work` again once the database may complete it, unless `name` already waits.
   * @param {string} name
   * @param {function(): void} work
   * @returns {void}
   */
  schedule(name, work) {
    if (this.#pending.has(name)) return;
    const fire = () => {
      this.cancel(name);
      work();
    };
    this.#pending.set(name, {
      timer: setTimeout(() => {
        if (globalState.localDatabase.ready) fire();
      }, RETRY_MS),
      unsubscribe: globalState.localDatabase.onChange((open) => {
        if (open) fire();
      }),
    });
  }

  /**
   * @param {string} name
   * @returns {boolean} Whether `name` waits to run again.
   */
  has(name) {
    return this.#pending.has(name);
  }

  /**
   * Stops `name` waiting to run again.
   * @param {string} name
   * @returns {void}
   */
  cancel(name) {
    const pending = this.#pending.get(name);
    if (!pending) return;
    this.#pending.delete(name);
    clearTimeout(pending.timer);
    pending.unsubscribe();
  }

  /**
   * Stops everything waiting to run again.
   * @returns {void}
   */
  cancelAll() {
    [...this.#pending.keys()].forEach((name) => this.cancel(name));
  }
}

module.exports = { DatabaseRetry, RETRY_MS };
