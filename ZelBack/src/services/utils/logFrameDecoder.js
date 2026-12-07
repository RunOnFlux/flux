/**
 * Docker's log framing, decoded as it arrives rather than all at once.
 *
 * A poll gets one complete payload and can walk it in a loop. A follow stream
 * does not: docker writes when the container writes, and a chunk boundary falls
 * wherever TCP put it - through a header, through a body, between the two. So
 * the frame walk has to survive being interrupted, which means holding what is
 * left over until the rest of it arrives.
 *
 * Two different partials, and both are real. A frame can arrive in pieces, so
 * the byte buffer keeps what is not yet a whole frame. A LINE can also arrive in
 * pieces - docker splits a message longer than 16KB across several frames - so
 * the text buffer keeps what is not yet a whole line. Splitting on '\n' per
 * frame instead would cut those messages into fragments and call each one a log
 * line.
 *
 * A line is assembled per STREAM. Docker copies stdout and stderr separately, so
 * a stderr line can arrive between the frames of a long stdout line; joined into
 * one text, its newline would end the stdout line part-way and splice the stderr
 * line into it. Each stream id in the header has its own line, cut and stamp.
 *
 * Lines are handed over in the order they STARTED, which is the order of
 * docker's log: a line that finishes first waits for one on another stream that
 * started before it. Two reads of the same stretch of log therefore hand back the
 * same sequence, which is what the positioned poll's count relies on
 * (dockerService.dockerContainerLogsPolling).
 *
 * Every app container is created with Tty false (appDockerCreate), so every
 * write is framed with an 8-byte header carrying the stream id and length. A
 * Tty container writes raw and would need a different reader; none of ours do.
 */
/**
 * The most of one line a bounded decoder will hold and hand over.
 *
 * A line is held until its newline arrives and nothing obliges a container to
 * send one, so an unbounded decoder lets a process writing a large blob to
 * stdout decide how much of the node's memory a viewer costs - and then how much
 * of it crosses the socket, because a line that finally completes is delivered
 * whole. A megabyte is far past anything a log pane renders and far past what
 * any reader of this is looking for; docker's own framing splits a message at
 * 16KB, so this is sixty-four of those.
 */
const MAX_LINE_LENGTH = 1024 * 1024;

class LogFrameDecoder {
  /**
   * @param {{maxLineLength?: number, timestamped?: boolean, joinMidStream?: boolean}} options
   *   `maxLineLength` truncates a line longer than it and discards the rest of
   *   that line. Unbounded by default: a read that returns one payload is
   *   already bounded by the payload, and it is the FOLLOW stream - which lives
   *   for as long as a viewer watches - that has nothing else to bound it.
   *
   *   `timestamped` says the caller asked docker for timestamps, which is what
   *   makes every frame body begin with one. Declared rather than detected: what
   *   a body holds is the caller's request to docker, not something to infer
   *   from the bytes.
   *
   *   `joinMidStream` says the read attached to a stream already in progress
   *   (see #newLine).
   *
   *   `streams` keeps the stream of each line handed over (streams()).
   *
   *   `ordered` hands lines over in the order they started, so a line still
   *   being written holds back every line that started after it (the default).
   *   Without it each line is handed over as it ends, and nothing waits on a
   *   line that never does.
   */
  constructor(options = {}) {
    /** Bytes that are not yet a complete frame */
    this.bytes = Buffer.alloc(0);
    /** Characters discarded from lines that have ENDED, since last taken */
    this.truncated = 0;
    this.maxLineLength = options.maxLineLength ?? Infinity;
    this.timestamped = options.timestamped ?? false;
    this.joinMidStream = options.joinMidStream ?? false;
    /** The line being assembled on each stream, by the stream id in the header */
    this.lines = new Map();
    /** Every line started and not yet handed over, in the order it started, from `head`: {text}, null until it ends */
    this.order = [];
    this.head = 0;
    /** How many of docker's entries have been read */
    this.entries = 0;
    this.tracking = options.streams ?? false;
    this.ordered = options.ordered ?? true;
    /** The stream of each non-blank line handed over */
    this.released = [];
  }

  /**
   * A stream's line state, made the first time a frame names the stream.
   *
   * @param {number} streamId
   * @returns {object}
   */
  #lineOf(streamId) {
    let line = this.lines.get(streamId);
    if (!line) {
      line = { ...this.#newLine(), stream: streamId };
      this.lines.set(streamId, line);
    }
    return line;
  }

  #newLine() {
    return {
      // Text that is not yet a complete line, as the pieces it arrived in, and
      // their length. Joined once, when the line ends: a line spanning many
      // frames is read once, not again with every frame that adds to it.
      partial: [],
      partialLength: 0,
      // Whether the last frame on this stream ended mid-line, which is what makes
      // the next one a continuation rather than the start of another.
      open: false,
      // The tail of a line already handed over truncated. Everything up to its
      // newline is counted and dropped, so one absurd line costs the cap once
      // rather than arriving as a run of invented lines.
      discarding: false,
      // What has been cut from the line still arriving. Held rather than
      // reported, because how much was cut from a line is not known until the
      // line ends: a reader told what had been discarded so far would be told
      // again on every batch until the newline came, for one cut line.
      discarded: 0,
      // The stamp docker put on the frame that began the line. A message longer
      // than 16KB is split into 16KB chunks and EVERY chunk is given the
      // message's stamp - measured on a live daemon: three chunks of
      // `len=16415`, which is 16384 and a 31-character stamp, all three carrying
      // the stamp of the first. Joined as they arrive, a line over 16KB would
      // come back with docker's timestamps spliced through its body.
      stamp: null,
      // WHETHER THE FIRST LINE MAY BE A FRAGMENT, because this decoder attached
      // to a stream already in progress.
      //
      // A follow stream opens with docker's `tail`, which counts ENTRIES - its
      // own 16KB frames - not lines. A container writing short lines gives one
      // line per entry, so the stream does begin at a line boundary; one writing
      // lines longer than a frame does not, and the first thing to arrive is the
      // end of a line this decoder never saw the start of.
      //
      // It cannot tell which it got, and does not need to: what it must not do
      // is say how much was CUT from that line. It never saw how much there was,
      // so the figure would be true of what arrived and false of the line. So
      // the line is handed over either way, and only the claim about it is
      // withheld, until the first newline proves the next line was seen from the
      // start. Dropping the fragment instead would cost every ordinary container
      // a real line of backfill.
      joining: this.joinMidStream,
      // This line's place in the order lines are handed over in, from its first
      // character until it ends.
      slot: null,
    };
  }

  /**
   * Gives the line its place in the order, where it has none yet.
   * @param {object} line
   * @returns {void}
   */
  #begin(line) {
    if (line.slot) return;
    line.slot = { text: null, stream: line.stream };
    this.order.push(line.slot);
  }

  /**
   * The line has ended as `text`.
   * @param {object} line
   * @param {string} text
   * @returns {void}
   */
  #end(line, text) {
    this.#begin(line);
    line.slot.text = text;
    line.slot = null;
  }

  /**
   * Every line ended that no line started before it waits on, in the order they
   * started.
   * @returns {string[]}
   */
  #release() {
    const released = [];
    while (this.head < this.order.length && this.order[this.head].text !== null) {
      const { text, stream } = this.order[this.head];
      this.head += 1;
      if (text.trim()) {
        released.push(text);
        if (this.tracking) this.released.push(stream);
      }
    }
    if (this.head === this.order.length) {
      this.order = [];
      this.head = 0;
    } else if (this.head > 1024 && this.head * 2 > this.order.length) {
      this.order = this.order.slice(this.head);
      this.head = 0;
    }
    return released;
  }

  /**
   * The stream of each line handed over so far, in the order they were handed
   * over. Kept only for a decoder made with `streams`.
   * @returns {number[]}
   */
  streams() {
    return this.released;
  }

  /**
   * The stamp each line still being written began with, one per stream that has
   * one. Read only from a decoder made with `timestamped`.
   * @returns {string[]}
   */
  openStamps() {
    return [...this.lines.values()].filter((line) => line.partial.length && line.stamp).map((line) => line.stamp);
  }

  /**
   * The line is over, so what was cut from it is now the whole of what was cut.
   * A line this decoder joined part-way through cannot be spoken for, so what
   * was cut from it is dropped rather than reported.
   *
   * @param {object} line
   * @returns {void}
   */
  #settle(line) {
    if (line.joining) {
      line.joining = false;
      line.discarded = 0;
      return;
    }
    this.truncated += line.discarded;
    line.discarded = 0;
  }

  /**
   * How much has been discarded since this was last asked, and zero afterwards.
   *
   * Drained rather than read, so a caller reports each discard once however
   * often it asks.
   *
   * @returns {number} characters
   */
  takeTruncated() {
    const held = this.truncated;
    this.truncated = 0;
    return held;
  }

  /**
   * The complete lines this chunk lets go, in the order they started.
   *
   * @param {Buffer} chunk
   * @returns {string[]}
   */
  push(chunk) {
    this.bytes = this.bytes.length ? Buffer.concat([this.bytes, chunk]) : chunk;

    let offset = 0;
    while (offset + 8 <= this.bytes.length) {
      const length = this.bytes.readUInt32BE(offset + 4);
      // The body has not all arrived: leave the header with it, so the next
      // chunk resumes at a frame boundary rather than mid-body.
      if (offset + 8 + length > this.bytes.length) break;
      const line = this.#lineOf(this.bytes[offset]);
      let body = this.bytes.toString('utf8', offset + 8, offset + 8 + length);
      if (this.timestamped) body = this.#ownStamp(line, body);
      line.open = !body.endsWith('\n');
      this.#take(line, body);
      this.entries += 1;
      offset += 8 + length;
    }
    this.bytes = offset ? this.bytes.subarray(offset) : this.bytes;

    return this.#release();
  }

  /**
   * One frame's text, added to its stream's line; every line it finishes ends.
   *
   * @param {object} line
   * @param {string} text
   * @returns {void}
   */
  #take(line, text) {
    let rest = text;
    if (line.discarding) {
      const ends = rest.indexOf('\n');
      if (ends === -1) {
        line.discarded += rest.length;
        return;
      }
      line.discarded += ends;
      line.discarding = false;
      this.#settle(line);
      rest = rest.slice(ends + 1);
      if (!rest) return;
    }

    const parts = rest.split('\n');
    // The last element is whatever followed the final newline - empty when the
    // text ended on one, and the start of the next line when it did not.
    const tail = parts.pop();
    for (let i = 0; i < parts.length; i += 1) {
      const text = i === 0 && line.partial.length ? line.partial.join('') + parts[0] : parts[i];
      this.#end(line, this.#cut(line, text));
      this.#settle(line);
    }
    if (parts.length) {
      line.partial = [];
      line.partialLength = 0;
    }
    if (tail) {
      if (this.ordered) this.#begin(line);
      line.partial.push(tail);
      line.partialLength += tail.length;
    }

    // The tail has no newline yet and may never get one, so it is handed over
    // now and the REST of that line dropped - rather than held for a newline
    // that is not coming, or split into a run of lines the container never
    // wrote.
    if (line.partialLength > this.maxLineLength) {
      this.#end(line, this.#cut(line, line.partial.join('')));
      line.partial = [];
      line.partialLength = 0;
      line.discarding = true;
    }
  }

  /**
   * The body with only the stamp that belongs to it.
   *
   * The one that begins a line is the line's own and is kept. The one on a
   * continuation is docker's copy of it, and is dropped - but only when it is
   * byte-identical to the stamp this line began with. Compared rather than
   * matched by shape: content that merely looks like a timestamp is not this
   * line's, and if docker ever stops repeating the stamp the comparison fails
   * and the body is passed through exactly as it arrived.
   *
   * The first frame of a stream joined part-way through is read as a line's
   * start: there is no stamp remembered to strip against, and the one it carries
   * is the message's own.
   *
   * @param {object} line
   * @param {string} body
   * @returns {string}
   */
  #ownStamp(line, body) {
    if (!line.open) {
      const ends = body.indexOf(' ');
      line.stamp = ends === -1 ? null : body.slice(0, ends);
      return body;
    }
    if (line.stamp && body.startsWith(`${line.stamp} `)) {
      return body.slice(line.stamp.length + 1);
    }
    return body;
  }

  /**
   * A line no longer than this decoder holds, and what it cost counted.
   *
   * @param {object} line
   * @param {string} text
   * @returns {string}
   */
  #cut(line, text) {
    if (text.length <= this.maxLineLength) return text;
    line.discarded += text.length - this.maxLineLength;
    return text.slice(0, this.maxLineLength);
  }

  /**
   * The lines held back because no newline ever followed them, released because
   * the stream ended and none ever will.
   *
   * @returns {string[]}
   */
  flush() {
    this.lines.forEach((line) => {
      if (line.slot || line.partial.length) this.#end(line, line.partial.join(''));
      Object.assign(line, {
        partial: [], partialLength: 0, open: false, discarding: false,
      });
      // The stream ended mid-discard, so the newline that would have settled
      // what was cut is not coming.
      this.#settle(line);
    });
    return this.#release();
  }
}

module.exports = LogFrameDecoder;
module.exports.MAX_LINE_LENGTH = MAX_LINE_LENGTH;
