/**
 * A container's log as one numbered sequence, read by position.
 *
 * Docker's log API has no position: a read is resumed only by timestamp, and its
 * timestamps are neither unique nor in order across stdout and stderr. A `follow`
 * stream is the one read docker delivers whole and in file order, every entry
 * once. So each container a reader polls is followed by one stream, its lines are
 * numbered here as they end, and a reader's position is a number in that sequence:
 * the next read hands over every line after it, exactly.
 *
 * A feed is named by an id of its own. A position in it stays good until the feed
 * has gone FEED_IDLE_MS without being read or followed: that is the retention the
 * node keeps, whatever a reader's own pace.
 *
 * A container's log runs on across its restarts, as docker keeps it. A feed whose
 * container stopped is read to its end, and replaced once the container runs again
 * by a feed of the new run alone (docker's `since` the container's start), which
 * goes on from it: a reader at any place in the stopped run's feed is handed the
 * rest of it and then the new run's lines, none twice and none missed. A position
 * in a feed that is gone otherwise (its retention passed, the stream failed, FluxOS
 * restarted, or it was replaced twice since) names nothing, and its reader is told
 * (`skipped`).
 */
const crypto = require('node:crypto');
const LogFrameDecoder = require('./logFrameDecoder');
const log = require('../../lib/log');

/** The entries of docker's log a feed opens with, so a first read has context. */
const OPEN_ENTRIES = 5000;

/** The most lines a feed keeps, and the most characters across them. */
const KEPT_LINES = 5000;
const KEPT_CHARACTERS = 8 * 1024 * 1024;

/** How long a feed outlives its last use: a read, or a follower letting it go. */
const FEED_IDLE_MS = 5 * 60 * 1000;

/** How long a read of a feed just opened waits for docker's first lines. */
const FIRST_LINES_WAIT_MS = 1000;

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

function keep(feed, lines, truncated) {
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
  }
  feed.arrived.forEach((resolve) => resolve());
  feed.arrived.clear();
  if (lines.length || truncated) tell(feed, 'onLines', lines, feed.next - 1, truncated);
}

/**
 * Docker's `since` for a container's start: Unix seconds and nanoseconds.
 * @param {string} startedAt RFC3339Nano, as docker's State.StartedAt.
 * @returns {string}
 */
function sinceOf(startedAt) {
  const [, seconds, fraction = ''] = /^(.*T\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(startedAt);
  return `${Date.parse(`${seconds}Z`) / 1000}.${fraction.padEnd(9, '0')}`;
}

/**
 * Whether the container runs now.
 * @param {object} container A dockerode container.
 * @returns {Promise<{running: boolean, startedAt: string|null}>}
 */
function runState(container) {
  return container.inspect().then(
    (info) => ({ running: info?.State?.Running === true, startedAt: info?.State?.StartedAt ?? null }),
    () => ({ running: false, startedAt: null }),
  );
}

/**
 * Follow a container's log. Filed before anything is awaited, so readers arriving
 * together share one stream. A feed that goes on from a stopped run's (`previous`)
 * holds the run that started since: docker's lines from the container's start.
 * @param {string} containerId
 * @param {object} container A dockerode container.
 * @param {object|null} [previous] The stopped run's feed.
 * @returns {object} the feed
 */
function openFeed(containerId, container, previous = null) {
  const feed = {
    id: crypto.randomBytes(8).toString('hex'),
    stream: null,
    lines: [],
    characters: 0,
    // The number of the first line kept, and of the next line to arrive.
    first: 1,
    next: 1,
    arrived: new Set(),
    followers: new Set(),
    // When a reader last read it or a follower let it go, in ms.
    readAt: null,
    closed: false,
    ended: false,
    idle: null,
    opened: null,
    previous,
  };
  feeds.set(containerId, feed);
  const decoder = new LogFrameDecoder({
    maxLineLength: LogFrameDecoder.MAX_LINE_LENGTH,
    timestamped: true,
    // `tail` opens the stream at an entry, which may be part-way through a line.
    joinMidStream: true,
  });
  const window = previous
    ? runState(container).then(({ startedAt }) => ({ since: sinceOf(startedAt) }))
    : Promise.resolve({ tail: OPEN_ENTRIES });
  feed.opened = window.then((from) => container.logs({
    follow: true, stdout: true, stderr: true, timestamps: true, ...from,
  })).then((stream) => {
    if (feed.closed) {
      stream.destroy();
      return;
    }
    feed.stream = stream;
    stream.on('data', (chunk) => {
      try {
        keep(feed, decoder.push(chunk), decoder.takeTruncated());
      } catch (error) {
        log.error(`logFeed: ${containerId}: ${error.message}`);
      }
    });
    stream.on('end', () => {
      keep(feed, decoder.flush(), decoder.takeTruncated());
      feed.ended = true;
      stream.destroy();
      tell(feed, 'onEnd');
    });
    stream.on('error', (error) => {
      log.error(`logFeed: ${containerId}: ${error.message}`);
      closeFeed(containerId, feed);
      tell(feed, 'onError', error);
    });
  }, (error) => {
    closeFeed(containerId, feed);
    throw error;
  });
  return feed;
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
  let feed = feeds.get(containerId);
  let opening = !feed;
  // A reader with nothing left to read of a stopped container's feed is answered
  // from it until the container runs again, and then from a feed of the new run.
  if (feed?.ended && !(position?.feed === feed.id && position.seq + 1 < feed.next)) {
    const { running } = await runState(container);
    if (running && feeds.get(containerId) === feed) {
      feed = replace(containerId, container, feed);
      opening = true;
    } else {
      feed = feeds.get(containerId);
      opening = !feed;
    }
  }
  if (!feed) feed = openFeed(containerId, container);
  feed.readAt = Date.now();
  closeWhenIdle(containerId, feed);
  await feed.opened;
  if (opening && feed.next === 1 && !feed.ended) {
    await new Promise((resolve) => {
      const waited = setTimeout(resolve, FIRST_LINES_WAIT_MS);
      feed.arrived.add(() => {
        clearTimeout(waited);
        resolve();
      });
    });
  }

  // A position in the stopped run's feed this one goes on from: the rest of that
  // run, then this one's lines.
  const { previous } = feed;
  if (previous && position?.feed === previous.id && position.seq + 1 >= previous.first && feed.first === 1) {
    let lines = previous.lines.slice(Math.max(0, position.seq + 1 - previous.first)).concat(feed.lines);
    const skipped = lines.length > maxLines;
    if (skipped) lines = lines.slice(-maxLines);
    return {
      lines, position: { feed: feed.id, seq: feed.next - 1 }, skipped, truncated: false,
    };
  }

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
  }
  const lines = feed.lines.slice(from - feed.first);
  return {
    lines,
    position: { feed: feed.id, seq: feed.next - 1 },
    skipped,
    truncated: !position && lines.length >= lineCount,
  };
}

/**
 * The feed of a stopped container's new run, going on from its last feed.
 * @param {string} containerId
 * @param {object} container A dockerode container.
 * @param {object} stopped The stopped run's feed.
 * @returns {object} the new feed
 */
function replace(containerId, container, stopped) {
  stopped.previous = null;
  closeFeed(containerId, stopped);
  return openFeed(containerId, container, stopped);
}

/**
 * Follow a container's feed: `onLines(lines, seq, truncated)` with each batch of
 * lines as they end, the number of the last of them and the characters cut from
 * them; `onEnd()` once the container has stopped; `onError(error)` if the stream
 * fails. A stopped container's feed is followed until the container runs again,
 * and then a feed of its new run. A feed with a follower is
 * not closed for being idle.
 *
 * `unfollow` is handed back at once, so a follower can let go while the feed is
 * still opening.
 *
 * @param {string} containerId
 * @param {object} container A dockerode container.
 * @param {{last: number, onLines: Function, onEnd: Function, onError: Function}} follower
 * @returns {{ready: Promise<{feed: string, lines: string[], seq: number, ended: boolean}>, unfollow: function(): void}}
 *   `ready` once the feed is open: its last `last` lines and the number of the
 *   last of them, after which `onLines` carries on.
 */
function follow(containerId, container, follower) {
  const feed = feeds.get(containerId);
  if (!feed?.ended) return attach(containerId, feed ?? openFeed(containerId, container), follower);
  // The container stopped: followed from a feed of its new run once it runs again,
  // and from the stopped run's feed, which says it has ended, until then.
  let attached = null;
  let gone = false;
  const ready = runState(container).then(({ running }) => {
    if (gone) throw new Error('No longer following');
    let current = feeds.get(containerId);
    if (current === feed && running) current = replace(containerId, container, feed);
    attached = attach(containerId, current ?? openFeed(containerId, container), follower);
    return attached.ready;
  });
  return {
    ready,
    unfollow: () => {
      gone = true;
      attached?.unfollow();
    },
  };
}

/**
 * A follower of this feed, counted from now.
 * @param {string} containerId
 * @param {object} following The feed.
 * @param {object} follower
 * @returns {{ready: Promise<object>, unfollow: function(): void}}
 */
function attach(containerId, following, follower) {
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
  const ready = following.opened.then(() => {
    if (gone) throw new Error('No longer following');
    // The lines kept so far and the follower's place among the followers are
    // taken together, so no line is in both and none in neither.
    following.followers.delete(opening);
    following.followers.add(follower);
    return {
      feed: following.id,
      lines: follower.last > 0 ? following.lines.slice(-follower.last) : [],
      seq: following.next - 1,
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
  FEED_IDLE_MS,
  FIRST_LINES_WAIT_MS,
};
