// This node's table of the holders of the apps it holds: each holder's latest signed entry, and
// when this node first saw that holder in its present state for its present operation.
//
// An entry is about one holder and signed by it; a holder changes only its own. The newer of two
// entries about a holder is the one signed later. The time a state was first seen is this node's
// own clock, never the entry's, so no holder can place its own window in the past or the future;
// an entry that repeats a state and operation leaves that time where it was.

const STATES = Object.freeze(['up', 'announced', 'down']);
const OPS = Object.freeze(['short', 'shrink']);

/**
 * Whether an entry's fields are ones a holder may send.
 * @param {object} entry
 * @returns {boolean}
 */
function isEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (!STATES.includes(entry.state)) return false;
  if (entry.state === 'up') return entry.op === null && entry.operation === null;
  if (!OPS.includes(entry.op)) return false;
  if (entry.state === 'announced' && entry.op !== 'shrink') return false;
  return typeof entry.operation === 'string' && entry.operation.length > 0 && entry.operation.length <= 128;
}

class HolderTable {
  constructor() {
    // appName -> holder -> { signedAt, state, op, operation, since, frame }
    this.apps = new Map();
  }

  /**
   * Takes an entry about a holder of an app if it is newer than the one held.
   * @param {string} appName
   * @param {string} holder The holder's collateral, as its signature proved it.
   * @param {{state: string, op: (string|null), operation: (string|null)}} entry
   * @param {number} signedAt The entry's signed time, ms.
   * @param {number} now This node's clock, ms.
   * @param {object} [frame] The signed frame it came in, kept to pass on.
   * @returns {boolean} Whether it was newer, and taken.
   */
  take(appName, holder, entry, signedAt, now, frame = null) {
    if (!isEntry(entry)) return false;
    let holders = this.apps.get(appName);
    if (!holders) {
      holders = new Map();
      this.apps.set(appName, holders);
    }
    const held = holders.get(holder);
    if (held && held.signedAt >= signedAt) return false;
    const same = held && held.state === entry.state && held.op === entry.op && held.operation === entry.operation;
    holders.set(holder, {
      signedAt,
      state: entry.state,
      op: entry.op,
      operation: entry.operation,
      since: same ? held.since : now,
      frame,
    });
    return true;
  }

  /**
   * The entries held about an app's holders.
   * @param {string} appName
   * @returns {Array<{holder: string, state: string, op: (string|null), operation: (string|null), since: number, signedAt: number}>}
   */
  entriesOf(appName) {
    return [...(this.apps.get(appName) ?? new Map())].map(([holder, {
      signedAt, state, op, operation, since,
    }]) => ({
      holder, signedAt, state, op, operation, since,
    }));
  }

  /**
   * The signed frames held about an app's holders.
   * @param {string} appName
   * @returns {object[]}
   */
  framesOf(appName) {
    return [...(this.apps.get(appName) ?? new Map()).values()].map((held) => held.frame).filter(Boolean);
  }

  /**
   * Forgets an app: this node no longer holds it.
   * @param {string} appName
   */
  forget(appName) {
    this.apps.delete(appName);
  }

  /**
   * Forgets the entries about holders of an app that are not among `keep`.
   * @param {string} appName
   * @param {Set<string>} keep
   */
  keepOnly(appName, keep) {
    const holders = this.apps.get(appName);
    if (!holders) return;
    [...holders.keys()].forEach((holder) => {
      if (!keep.has(holder)) holders.delete(holder);
    });
  }
}

module.exports = {
  HolderTable,
  isEntry,
  STATES,
  OPS,
};
