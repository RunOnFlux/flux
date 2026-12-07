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
 * A feed is named by an id of its own. One whose container stopped is read to its
 * end, and replaced once the container runs again. One closed (the stream failed,
 * nobody read it for FEED_IDLE_MS, FluxOS restarted) is gone. A position in either
 * names nothing in the feed that replaces it.
 */
const crypto = require('node:crypto');
const LogFrameDecoder = require('./logFrameDecoder');
const log = require('../../lib/log');

/** The entries of docker's log a feed opens with, so a first read has context. */
const OPEN_ENTRIES = 5000;

/** The most lines a feed keeps, and the most characters across them. */
const KEPT_LINES = 5000;
const KEPT_CHARACTERS = 8 * 1024 * 1024;

/** A feed nobody has read for this long is closed. */
const FEED_IDLE_MS = 60 * 1000;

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

function keep(feed, lines) {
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
    arrived: new Set(),
    closed: false,
    ended: false,
    idle: null,
    opened: null,
  };
  feeds.set(containerId, feed);
  const decoder = new LogFrameDecoder({
    maxLineLength: LogFrameDecoder.MAX_LINE_LENGTH,
    timestamped: true,
    // `tail` opens the stream at an entry, which may be part-way through a line.
    joinMidStream: true,
  });
  feed.opened = container.logs({
    follow: true, stdout: true, stderr: true, timestamps: true, tail: OPEN_ENTRIES,
  }).then((stream) => {
    if (feed.closed) {
      stream.destroy();
      return;
    }
    feed.stream = stream;
    stream.on('data', (chunk) => {
      try {
        keep(feed, decoder.push(chunk));
      } catch (error) {
        log.error(`logFeed: ${containerId}: ${error.message}`);
      }
    });
    stream.on('end', () => {
      keep(feed, decoder.flush());
      feed.ended = true;
      stream.destroy();
    });
    stream.on('error', (error) => {
      log.error(`logFeed: ${containerId}: ${error.message}`);
      closeFeed(containerId, feed);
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
  // A reader with nothing left to read of a stopped container's feed is answered
  // from it until the container runs again, and then from a feed of the new run.
  if (feed?.ended && !(position?.feed === feed.id && position.seq + 1 < feed.next)) {
    const running = await container.inspect().then((info) => info?.State?.Running === true, () => false);
    if (running && feeds.get(containerId) === feed) {
      closeFeed(containerId, feed);
      feed = null;
    } else {
      feed = feeds.get(containerId);
    }
  }
  const opening = !feed;
  if (opening) feed = openFeed(containerId, container);
  clearTimeout(feed.idle);
  feed.idle = setTimeout(() => closeFeed(containerId, feed), FEED_IDLE_MS);
  feed.idle.unref?.();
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

module.exports = {
  read,
  feeds,
  OPEN_ENTRIES,
  KEPT_LINES,
  KEPT_CHARACTERS,
  FEED_IDLE_MS,
  FIRST_LINES_WAIT_MS,
};
