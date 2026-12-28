// One turn at a time on each app volume. Mounting, checking, repairing, resizing, creating and
// deleting a volume each take its turn first, so none of them meets another half way: a filesystem
// written by e2fsck or resize2fs and by a mount at once is destroyed, and Linux allows it for tools
// that work on the image's file (volumeService.onLoopDevice is what makes Linux refuse it).
//
// A turn is taken in the same step that finds it free, with nothing awaited between, and is given
// back by its holder alone. Each caller that asks for a mount meanwhile gets an answer at once or
// with the holder's own; what must have the volume waits for the turn.

const turns = new Map(); // docker app id -> the turn held on its volume

class VolumeTurn {
  #abort = new AbortController();

  #answer = Promise.withResolvers();

  #busied = Promise.withResolvers();

  #end = Promise.withResolvers();

  /** @param {string|null} busy As markBusy takes it. */
  constructor(busy) {
    this.busy = null;
    if (busy) this.markBusy(busy);
  }

  /** Aborts when what holds the turn is to stop: its volume is being deleted. */
  get signal() {
    return this.#abort.signal;
  }

  /** What a caller that wants the volume mounted is told: resolves once there is an answer. */
  get answer() {
    return this.#answer.promise;
  }

  /** Resolves, with what callers are then told, once the volume is busy: never if it is not. */
  get busied() {
    return this.#busied.promise;
  }

  /** Resolves once the turn is given back. */
  get ended() {
    return this.#end.promise;
  }

  /**
   * Answers every caller that wants the volume mounted, from now on: it is not, for this reason.
   * @param {string} reason A reason of ensureAppVolumeMounted.
   */
  markBusy(reason) {
    this.busy = reason;
    this.#answer.resolve({ mounted: false, reason });
    this.#busied.resolve({ mounted: false, reason });
  }

  /**
   * Answers the callers waiting for this turn's mount with what came of it. The one that mounted
   * is the only one to say so: an image found elsewhere is recorded once.
   * @param {{mounted: boolean, reason?: string}} result
   */
  tell(result) {
    this.#answer.resolve(result.mounted ? { mounted: true, alreadyMounted: true } : result);
  }

  stop() {
    this.#abort.abort(new Error('the volume is being deleted'));
  }

  end() {
    // A turn that ended without an answer failed: the caller asks again.
    this.#answer.resolve({ mounted: false, reason: 'volume_checking' });
    this.#end.resolve();
  }
}

/**
 * @param {string} appId
 * @returns {VolumeTurn|undefined} The turn held on the volume.
 */
function heldOn(appId) {
  return turns.get(appId);
}

/**
 * Resolves once the turn is given back. Rejects with the signal's reason when that aborts first.
 */
async function endOf(turn, signal) {
  if (!signal) {
    await turn.ended;
    return;
  }
  signal.throwIfAborted();
  const aborted = Promise.withResolvers();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await Promise.race([turn.ended, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Runs `work` holding a volume's turn, once whatever holds it has given it back.
 * @param {string} appId
 * @param {string|null} busy What a caller that wants the volume mounted is told meanwhile; null
 *   when this mounts it, and tells them itself (VolumeTurn.tell).
 * @param {function(VolumeTurn): Promise<*>} work
 * @param {object} [options]
 * @param {AbortSignal|null} [options.signal] Ends the wait for the turn.
 * @param {boolean} [options.stopHolder] Asks what holds the turn to stop, for a deletion.
 * @returns {Promise<*>} What `work` returns.
 */
async function hold(appId, busy, work, { signal = null, stopHolder = false } = {}) {
  while (turns.has(appId)) {
    const held = turns.get(appId);
    if (stopHolder) held.stop();
    // eslint-disable-next-line no-await-in-loop
    await endOf(held, signal);
  }
  const turn = new VolumeTurn(busy);
  turns.set(appId, turn);
  try {
    return await work(turn);
  } finally {
    turns.delete(appId);
    turn.end();
  }
}

module.exports = { heldOn, hold };
