/**
 * A container's log as one numbered sequence, read by position.
 *
 * Docker's log API has no position: a read is resumed only by timestamp, and its
 * timestamps are neither unique nor in order across stdout and stderr. A `follow`
 * stream is the one read docker delivers whole and in file order, every entry
 * once. So each container a reader polls is followed, its lines are numbered here
 * as they end, and a reader's position is a number in that sequence: the next
 * read hands over every line after it, exactly.
 *
 * A docker record is named by its stream and its body as docker sent it, which
 * begins with docker's nanosecond stamp. That name is what joins one docker read
 * to another:
 *
 * - A follow stream sends what the log holds, then what is written after, with
 *   nothing between to say where one ends. Docker fixes a follow stream's place
 *   in the log when it is asked for (moby `LogFile.ReadLogs`), so the record a
 *   later read names as the log's last is in the stream: once the stream has
 *   delivered it, the feed holds every line written before it was opened.
 * - A follow stream ends when its container stops. A feed follows the container
 *   across its runs: once it has run again, a new stream opens on the log's last
 *   HELD_RECORDS records, and those the feed holds are dropped by name. A
 *   position stays good across any number of runs.
 *
 * A feed is named by an id of its own. A position in it stays good until the feed
 * has gone FEED_IDLE_MS without being read or followed: that is the retention the
 * node keeps, whatever a reader's own pace. A position in a feed that is gone (its
 * retention passed, the stream failed, or FluxOS restarted) names nothing, and its
 * reader is told (`skipped`).
 */
const crypto = require('node:crypto');
const config = require('config');
const LogFrameDecoder = require('./logFrameDecoder');
const log = require('../../lib/log');

/** The entries of docker's log a feed opens with, so a first read has context. */
const OPEN_ENTRIES = 5000;

/** The most lines a feed keeps, and the most characters across them. */
const KEPT_LINES = 5000;
const KEPT_CHARACTERS = 8 * 1024 * 1024;

/**
 * The names of the last records a feed has taken, in docker's order: the last
 * records of the log when its stream ended. A stream opened on the log's last
 * this many records repeats them ahead of any new one.
 */
const HELD_RECORDS = 5000;

/** How long docker has to deliver the log a feed is opened on, as for any docker request. */
const REQUEST_TIMEOUT_MS = config.fluxapps.dockerRequestTimeoutMs;

/**
 * How long docker has to answer an inspect, or a follow request: it answers a
 * follow request before it reads the log.
 */
const PROBE_TIMEOUT_MS = config.fluxapps.dockerProbeTimeoutMs;

/** How long a feed outlives its last use: a read, or a follower letting it go. */
const FEED_IDLE_MS = 5 * 60 * 1000;

/** @type {Map<string, object>} By container id. */
const feeds = new Map();

function closeFeed(containerId, feed) {
  if (feed.closed) return;
  feed.closed = true;
  clearTimeout(feed.idle);
  if (feed.stream) feed.stream.destroy();
  if (feeds.get(containerId) === feed) feeds.delete(containerId);
}

/**
 * A feed nobody follows is closed FEED_IDLE_MS after its last use.
 * @param {string} containerId
 * @param {object} feed
 */
function closeWhenIdle(containerId, feed) {
  clearTimeout(feed.idle);
  if (feed.closed || feed.followers.size) return;
  const left = (feed.readAt ?? -Infinity) + FEED_IDLE_MS - Date.now();
  if (left <= 0) {
    closeFeed(containerId, feed);
    return;
  }
  feed.idle = setTimeout(() => closeWhenIdle(containerId, feed), left);
  feed.idle.unref?.();
}

/**
 * Tells each follower, without one follower's failure reaching the stream or another.
 * @param {object} feed
 * @param {string} event
 * @param {...*} args
 */
function tell(feed, event, ...args) {
  feed.followers.forEach((follower) => {
    try {
      follower[event]?.(...args);
    } catch (error) {
      log.error(`logFeed: a follower's ${event}: ${error.message}`);
    }
  });
}

/**
 * Lines that have ended, numbered on from the feed's last, and what was cut from
 * lines it holds.
 * @param {object} feed
 * @param {string[]} lines
 * @param {number} truncated The characters cut, in all.
 * @param {{seq: number, characters: number}[]} cuts The same, by line.
 */
function keep(feed, lines, truncated, cuts) {
  cuts.forEach(({ seq, characters }) => feed.cuts.set(seq, (feed.cuts.get(seq) ?? 0) + characters));
  for (let i = 0; i < lines.length; i += 1) {
    feed.lines.push(lines[i]);
    feed.characters += lines[i].length;
  }
  feed.next += lines.length;
  let drop = 0;
  while (feed.lines.length - drop > KEPT_LINES || (feed.characters > KEPT_CHARACTERS && feed.lines.length - drop > 1)) {
    feed.characters -= feed.lines[drop].length;
    drop += 1;
  }
  if (drop) {
    feed.lines = feed.lines.slice(drop);
    feed.first += drop;
    feed.cuts.forEach((_characters, seq) => { if (seq < feed.first) feed.cuts.delete(seq); });
  }
  if (lines.length || truncated) tell(feed, 'onLines', lines, feed.next - 1, truncated);
}

/**
 * A record's name: its stream and its body as docker sent it, stamp included.
 * @param {number} streamId
 * @param {string} body
 * @returns {string}
 */
function nameOf(streamId, body) {
  return crypto.createHash('sha256').update(`${streamId} ${body}`).digest('base64');
}

/**
 * The container's current run: when it started.
 * @param {object} container A dockerode container.
 * @returns {Promise<string|null>} docker's State.StartedAt
 */
function runOf(container) {
  return container.inspect({ abortSignal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
    .then((info) => info?.State?.StartedAt ?? null, () => null);
}

/**
 * The name of the last record docker's log holds now, or null when it holds none.
 * @param {object} container A dockerode container.
 * @returns {Promise<string|null>}
 */
async function lastRecord(container) {
  const payload = await container.logs({
    follow: false, stdout: true, stderr: true, timestamps: true, tail: 1, abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload ?? '');
  let last = null;
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset + 4);
    if (offset + 8 + length > bytes.length) break;
    last = nameOf(bytes[offset], bytes.toString('utf8', offset + 8, offset + 8 + length));
    offset += 8 + length;
  }
  return last;
}

/**
 * Follow the container's log from `from` into the feed. Resolves once the feed
 * holds every record the log held when this was called, or the stream has ended.
 *
 * @param {string} containerId
 * @param {object} container A dockerode container.
 * @param {object} feed
 * @param {{tail: number, repeats?: Set<string>}} from Docker's window, and for a
 *   feed going on into a new run, the names of the records it holds.
 * @returns {Promise<void>}
 */
async function attachStream(containerId, container, feed, from) {
  const { repeats, ...window } = from;
  // Cancels the request only until docker answers it: the stream it answers
  // with runs as long as it is followed.
  const deadline = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const answer = new AbortController();
  const unanswered = () => answer.abort(new Error(`docker did not answer for the log of ${containerId} within ${PROBE_TIMEOUT_MS} ms`));
  deadline.addEventListener('abort', unanswered, { once: true });
  let stream;
  try {
    stream = await container.logs({
      follow: true, stdout: true, stderr: true, timestamps: true, ...window, abortSignal: answer.signal,
    });
  } finally {
    deadline.removeEventListener('abort', unanswered);
  }
  if (feed.closed) {
    stream.destroy();
    return;
  }
  feed.stream = stream;
  feed.ended = false;
  let caughtUp;
  let failed;
  const held = new Promise((resolve, reject) => {
    caughtUp = resolve;
    failed = reject;
  });
  // What arrives before the log's last record is named, held in order.
  let early = [];
  let hold = (...event) => early.push(event);
  ['data', 'end', 'error', 'close'].forEach((event) => stream.on(event, (...args) => hold(event, ...args)));
  let awaited;
  try {
    awaited = await lastRecord(container);
  } catch (error) {
    closeFeed(containerId, feed);
    throw error;
  }
  if (!awaited) caughtUp();

  // A stream going on into a new run repeats records the feed holds, ahead of
  // any it does not. The first record it does not hold is the first new one; if
  // the first record it sends is one the feed does not hold, more were written
  // than the window reaches, and those before it were not read.
  let repeating = Boolean(repeats);
  let first = true;
  let opening = 0;
  const decoder = new LogFrameDecoder({
    maxLineLength: LogFrameDecoder.MAX_LINE_LENGTH,
    timestamped: true,
    // `tail` opens the stream at an entry, which may be part-way through a line;
    // a new run's records follow the stopped run's whole lines.
    joinMidStream: !repeats,
    onFrame: (streamId, body) => {
      const name = nameOf(streamId, body);
      if (awaited) {
        opening += 1;
        if (name === awaited) {
          awaited = null;
          if (!repeats && opening >= window.tail) feed.cut = true;
          caughtUp();
        }
      }
      let take = true;
      if (repeating && repeats.has(name)) {
        take = false;
      } else {
        if (repeating && first) {
          feed.lostAfter = feed.next - 1;
          decoder.joinMidStream = true;
        }
        repeating = false;
        feed.held.push(name);
        if (feed.held.length > HELD_RECORDS) feed.held.shift();
      }
      first = false;
      return take;
    },
  });
  // Only the feed's own stream, until it ends: a stopped run's stream can still
  // report an error after it has ended, or after the next run's has replaced it.
  let done = false;
  const own = (handle) => (...args) => {
    if (done || feed.closed || feed.stream !== stream) return;
    handle(...args);
  };
  // The number this stream's first line takes, which numbers the lines the
  // decoder says were cut.
  const base = feed.next;
  const settle = (lines) => keep(
    feed,
    lines,
    decoder.takeTruncated(),
    decoder.takeCuts().map(({ line, characters }) => ({ seq: base + line, characters })),
  );
  const on = {
    data: (chunk) => {
      try {
        settle(decoder.push(chunk));
      } catch (error) {
        log.error(`logFeed: ${containerId}: ${error.message}`);
      }
    },
    end: () => {
      done = true;
      settle(decoder.flush());
      feed.ended = true;
      stream.destroy();
      caughtUp();
      tell(feed, 'onEnd');
    },
    error: (error) => {
      done = true;
      log.error(`logFeed: ${containerId}: ${error.message}`);
      failed(error);
      closeFeed(containerId, feed);
      tell(feed, 'onError', error);
    },
  };
  // Closed without ending: the stream failed, whatever it delivered.
  const closed = () => {
    const error = new Error(`docker closed the log of ${containerId} without ending it`);
    failed(error);
    own(on.error)(error);
  };
  // A stream that has not delivered the log by docker's deadline is not one to
  // answer from.
  const late = setTimeout(() => {
    const error = new Error(`docker did not deliver the log of ${containerId} within ${REQUEST_TIMEOUT_MS} ms`);
    failed(error);
    if (!done && feed.stream === stream) own(on.error)(error);
  }, REQUEST_TIMEOUT_MS);
  late.unref?.();
  held.then(() => clearTimeout(late), () => clearTimeout(late));
  const arrived = early;
  early = null;
  const handle = (event, ...args) => (event === 'close' ? closed() : own(on[event])(...args));
  arrived.forEach(([event, ...args]) => handle(event, ...args));
  hold = handle;
  await held;
}

/**
 * Follow a container's log. Filed before anything is awaited, so readers arriving
 * together share one stream.
 * @param {string} containerId
 * @param {object} container A dockerode container.
 * @returns {object} the feed
 */
function openFeed(containerId, container) {
  const feed = {
    id: crypto.randomBytes(8).toString('hex'),
    stream: null,
    lines: [],
    characters: 0,
    // The number of the first line kept, and of the next line to arrive.
    first: 1,
    next: 1,
    followers: new Set(),
    // When a reader last read it or a follower let it go, in ms.
    readAt: null,
    closed: false,
    ended: false,
    idle: null,
    // The container run the feed last followed, and the stream following it.
    run: null,
    following: null,
    // The names of the last records taken, in docker's order.
    held: [],
    // The number of the last line before records docker discarded unread; -1
    // while none were.
    lostAfter: -1,
    // Whether the log held more than the feed opened with.
    cut: false,
    // The characters cut from each line held that was cut, by its number.
    cuts: new Map(),
  };
  feeds.set(containerId, feed);
  feed.following = runOf(container).then((run) => {
    feed.run = run;
    return attachStream(containerId, container, feed, { tail: OPEN_ENTRIES });
  }).catch((error) => {
    closeFeed(containerId, feed);
    throw error;
  });
  return feed;
}

/**
 * The feed, holding every line the container's log holds now: a feed whose
 * container stopped and has since run again follows it into the run.
 * @param {string} containerId
 * @param {object} container A dockerode container.
 * @param {object} feed
 * @returns {Promise<void>}
 */
async function current(containerId, container, feed) {
  await feed.following;
  if (feed.ended && !feed.closed && !feed.checking) {
    feed.checking = runOf(container).then((run) => {
      if (!run || run === feed.run || feed.closed) return undefined;
      feed.run = run;
      const from = feed.held.length
        ? { tail: HELD_RECORDS, repeats: new Set(feed.held) }
        : { tail: OPEN_ENTRIES };
      feed.following = attachStream(containerId, container, feed, from).catch((error) => {
        closeFeed(containerId, feed);
        throw error;
      });
      return feed.following;
    }).finally(() => {
      feed.checking = null;
    });
  }
  await feed.checking;
  // A stream another reader started meanwhile.
  await feed.following;
}

/**
 * The lines a reader has not seen, and the position it has reached.
 *
 * @param {string} containerId
 * @param {object} container A dockerode container.
 * @param {{position: {feed: string, seq: number}|null, lineCount: number, maxLines: number}} read
 *   Without a position, the last `lineCount` lines.
 * @returns {Promise<{lines: string[], position: {feed: string, seq: number}, skipped: boolean, truncated: boolean}>}
 */
async function read(containerId, container, { position, lineCount, maxLines }) {
  const feed = feeds.get(containerId) ?? openFeed(containerId, container);
  feed.readAt = Date.now();
  closeWhenIdle(containerId, feed);
  await current(containerId, container, feed);

  const ours = position && position.feed === feed.id;
  let from;
  let skipped = false;
  if (!ours) {
    // A first read, or a position in a feed that has closed: what the reader
    // holds cannot be placed in this one, so it is handed the end of it.
    from = Math.max(feed.first, feed.next - (position ? maxLines : lineCount));
    skipped = Boolean(position);
  } else if (position.seq + 1 < feed.first) {
    from = Math.max(feed.first, feed.next - maxLines);
    skipped = true;
  } else {
    from = Math.min(position.seq + 1, feed.next);
    if (feed.next - from > maxLines) {
      from = feed.next - maxLines;
      skipped = true;
    }
    if (position.seq <= feed.lostAfter && feed.lostAfter < feed.next - 1) skipped = true;
  }
  const lines = feed.lines.slice(from - feed.first);
  return {
    lines,
    position: { feed: feed.id, seq: feed.next - 1 },
    skipped,
    // The log holds more than was handed over.
    truncated: !position && (feed.cut || feed.first > 1 || feed.next - feed.first > lines.length),
  };
}

/**
 * Follow a container's feed: `onLines(lines, seq, truncated)` with each batch of
 * lines as they end, the number of the last of them and the characters cut from
 * them; `onEnd()` once the container has stopped; `onError(error)` if the stream
 * fails. A feed with a follower is not closed for being idle.
 *
 * `unfollow` is handed back at once, so a follower can let go while the feed is
 * still opening.
 *
 * @param {string} containerId
 * @param {object} container A dockerode container.
 * @param {{last: number, onLines: Function, onEnd: Function, onError: Function}} follower
 * @returns {{ready: Promise<{feed: string, lines: string[], seq: number, truncated: number, ended: boolean}>, unfollow: function(): void}}
 *   `ready` once the feed holds the log: its last `last` lines, the number of the
 *   last of them, after which `onLines` carries on, and the characters cut from
 *   them; `ended` when the container has stopped, and nothing follows.
 */
function follow(containerId, container, follower) {
  const following = feeds.get(containerId) ?? openFeed(containerId, container);
  clearTimeout(following.idle);
  // Counted at once, so the feed is not closed for being idle while it opens.
  const opening = {};
  following.followers.add(opening);
  let gone = false;
  const unfollow = () => {
    gone = true;
    const held = following.followers.delete(follower);
    following.followers.delete(opening);
    if (held) following.readAt = Date.now();
    closeWhenIdle(containerId, following);
  };
  const ready = current(containerId, container, following).then(() => {
    if (gone) throw new Error('No longer following');
    // The lines kept so far and the follower's place among the followers are
    // taken together, so no line is in both and none in neither.
    following.followers.delete(opening);
    following.followers.add(follower);
    const lines = follower.last > 0 ? following.lines.slice(-follower.last) : [];
    let truncated = 0;
    following.cuts.forEach((characters, seq) => { if (seq >= following.next - lines.length) truncated += characters; });
    return {
      feed: following.id,
      lines,
      seq: following.next - 1,
      truncated,
      ended: following.ended || following.closed,
    };
  }, (error) => {
    unfollow();
    throw error;
  });
  return { ready, unfollow };
}

module.exports = {
  read,
  follow,
  feeds,
  OPEN_ENTRIES,
  KEPT_LINES,
  KEPT_CHARACTERS,
  HELD_RECORDS,
  FEED_IDLE_MS,
};
