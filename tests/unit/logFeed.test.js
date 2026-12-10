process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const { PassThrough } = require('stream');
const proxyquire = require('proxyquire').noCallThru();

describe('logFeed', () => {
  const STAMP = '2027-01-15T08:00:01.000000000Z';
  let logFeed;
  let streams;
  let container;

  const frame = (stream, text) => {
    const body = Buffer.from(text, 'utf8');
    const header = Buffer.alloc(8);
    header.writeUInt8(stream, 0);
    header.writeUInt32BE(body.length, 4);
    return Buffer.concat([header, body]);
  };
  const stamped = (stamp) => (stream, text) => frame(stream, `${stamp} ${text}\n`);
  const line = stamped(STAMP);
  const NEXT_RUN = stamped('2027-01-15T08:00:20Z')(1, 'again');
  const textOf = (l) => l.slice(l.indexOf(' ') + 1);
  const turn = () => new Promise((resolve) => { setImmediate(resolve); });
  const follows = () => container.logs.getCalls().filter((call) => call.args[0].follow);
  async function opened(index) {
    while (!streams[index]) await turn(); // eslint-disable-line no-await-in-loop
  }

  beforeEach(() => {
    logFeed = proxyquire('../../ZelBack/src/services/utils/logFeed', {
      '../../lib/log': { error: sinon.stub() },
    });
    streams = [];
    container = {
      // What docker's log holds last, and when the container's current run started.
      last: Buffer.alloc(0),
      run: '2027-01-15T08:00:01.5Z',
      logs: sinon.stub().callsFake(async (options) => {
        if (!options.follow) return container.last;
        const stream = new PassThrough();
        streams.push(stream);
        return stream;
      }),
      inspect: sinon.stub().callsFake(async () => ({ State: { StartedAt: container.run } })),
    };
  });

  afterEach(() => {
    logFeed.feeds.forEach((feed) => { clearTimeout(feed.idle); if (feed.stream) feed.stream.destroy(); });
    logFeed.feeds.clear();
    sinon.restore();
  });

  // A first read of a log holding `held`, which docker's stream then sends.
  async function firstRead(held, lineCount = 100) {
    container.last = held.length ? held[held.length - 1] : Buffer.alloc(0);
    const reading = logFeed.read('c1', container, { position: null, lineCount, maxLines: 5000 });
    await opened(0);
    streams[0].write(Buffer.concat(held));
    return reading;
  }

  // The container stops, and its stream ends.
  async function stops(index) {
    streams[index].end();
    await turn();
  }

  it('follows the container once, with the last entries for context, and hands a first reader the last lines', async () => {
    const first = await firstRead([line(1, 'a'), line(2, 'b'), line(1, 'c')], 2);
    expect(follows()[0].args[0]).to.deep.include({
      follow: true, stdout: true, stderr: true, timestamps: true, tail: logFeed.OPEN_ENTRIES,
    });
    expect(first.lines.map(textOf)).to.deep.equal(['b', 'c']);
    expect(first.truncated).to.equal(true);
    expect(first.position.seq).to.equal(3);
    await logFeed.read('c1', container, { position: first.position, lineCount: 100, maxLines: 5000 });
    expect(follows(), 'a second read shares the stream').to.have.lengthOf(1);
  });

  it('answers a first read once the stream has sent the record the log held last, however it arrives', async () => {
    const held = Array.from({ length: 300 }, (_v, i) => line(1, `L${i + 1}`));
    container.last = held[299];
    let answer = null;
    logFeed.read('c1', container, { position: null, lineCount: 100, maxLines: 5000 }).then((read) => { answer = read; });
    await opened(0);
    streams[0].write(Buffer.concat(held.slice(0, 70)));
    await turn();
    await turn();
    expect(answer, 'answered with part of the log').to.equal(null);
    streams[0].write(Buffer.concat(held.slice(70)));
    await turn();
    await turn();
    expect(answer.lines.map(textOf)).to.deep.equal(Array.from({ length: 100 }, (_v, i) => `L${i + 201}`));
  });

  it('answers a first read of an empty log at once', async () => {
    const first = await firstRead([]);
    expect(first.lines).to.deep.equal([]);
    expect(first.truncated).to.equal(false);
  });

  it('hands a reader whose first read was empty the lines written since, and says nothing was skipped', async () => {
    const first = await firstRead([]);
    streams[0].write(Buffer.concat([line(1, 'a'), line(2, 'b')]));
    await turn();
    const next = await logFeed.read('c1', container, { position: first.position, lineCount: 100, maxLines: 5000 });
    expect(next.lines.map(textOf)).to.deep.equal(['a', 'b']);
    expect(next.skipped).to.equal(false);
  });

  it('says a first read was cut when the log held more than the feed opened with, and not when it held less', async () => {
    const full = await firstRead(Array.from({ length: logFeed.OPEN_ENTRIES }, (_v, i) => line(1, `L${i}`)), 6000);
    expect(full.lines).to.have.lengthOf(logFeed.OPEN_ENTRIES);
    expect(full.truncated).to.equal(true);
    logFeed.feeds.forEach((feed) => { clearTimeout(feed.idle); feed.stream.destroy(); });
    logFeed.feeds.clear();
    streams = [];
    const short = await firstRead([line(1, 'a'), line(1, 'b')], 6000);
    expect(short.truncated).to.equal(false);
  });

  describe('a stream that does not deliver the log', () => {
    // A read that has not had the log docker held is refused, not answered with part of it.
    async function refusal(reading) {
      return reading.then(() => null, (error) => error);
    }

    it('refuses a read once docker\'s deadline passes, and lets the feed go', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        container.last = line(1, 'never sent');
        const refused = refusal(logFeed.read('c1', container, { position: null, lineCount: 100, maxLines: 5000 }));
        await opened(0);
        streams[0].write(line(1, 'a'));
        await turn();
        clock.tick(119999);
        await turn();
        expect(logFeed.feeds.has('c1'), 'let go before docker\'s deadline').to.equal(true);
        clock.tick(1);
        expect((await refused)?.message).to.match(/did not deliver/);
        expect(logFeed.feeds.has('c1')).to.equal(false);
      } finally {
        clock.restore();
      }
    });

    it('refuses a read whose stream closes without ending, and lets the feed go', async () => {
      container.last = line(1, 'never sent');
      const refused = refusal(logFeed.read('c1', container, { position: null, lineCount: 100, maxLines: 5000 }));
      await opened(0);
      streams[0].write(line(1, 'a'));
      await turn();
      streams[0].destroy();
      expect((await refused)?.message).to.match(/without ending/);
      expect(logFeed.feeds.has('c1')).to.equal(false);
    });

    it('refuses a read whose stream fails', async () => {
      container.last = line(1, 'never sent');
      const refused = refusal(logFeed.read('c1', container, { position: null, lineCount: 100, maxLines: 5000 }));
      await opened(0);
      streams[0].destroy(new Error('daemon went away'));
      expect((await refused)?.message).to.equal('daemon went away');
      expect(logFeed.feeds.has('c1')).to.equal(false);
    });

    it('tells a follower a stream that closes without ending once it has the log', async () => {
      const got = [];
      await firstRead([line(1, 'a')]);
      const following = logFeed.follow('c1', container, { last: 1, onLines: () => {}, onError: (error) => got.push(error.message) });
      await following.ready;
      streams[0].destroy();
      await turn();
      expect(got).to.have.lengthOf(1);
      expect(logFeed.feeds.has('c1')).to.equal(false);
    });
  });

  describe('docker not answering', () => {
    const PROBE_MS = 50;
    // A request docker never answers: it fails only when it is cancelled.
    const unanswered = (options) => new Promise((_resolve, reject) => {
      options?.abortSignal?.addEventListener('abort', () => reject(options.abortSignal.reason));
    });
    const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

    beforeEach(() => {
      logFeed = proxyquire('../../ZelBack/src/services/utils/logFeed', {
        '../../lib/log': { error: sinon.stub() },
        config: { fluxapps: { dockerProbeTimeoutMs: PROBE_MS, dockerRequestTimeoutMs: 120000 } },
      });
    });

    it('opens the feed once docker has not said which run the container is on within its deadline', async () => {
      container.inspect = sinon.stub().callsFake(unanswered);
      const reading = firstRead([line(1, 'a')]);
      const first = await reading;
      expect(first.lines.map(textOf)).to.deep.equal(['a']);
    });

    it('refuses a read once docker has not answered the follow request within its deadline, and the next read opens afresh', async () => {
      const answering = container.logs;
      container.logs = sinon.stub().callsFake((options) => (options.follow ? unanswered(options) : answering(options)));
      const refused = await logFeed.read('c1', container, { position: null, lineCount: 100, maxLines: 5000 })
        .then(() => null, (error) => error);
      expect(refused?.message).to.match(/did not answer/);
      expect(logFeed.feeds.has('c1')).to.equal(false);

      container.logs = answering;
      const first = await firstRead([line(1, 'a')]);
      expect(first.lines.map(textOf)).to.deep.equal(['a']);
    });

    it('does not cut a stream docker answered, however long it runs past the deadline', async () => {
      const first = await firstRead([line(1, 'a')]);
      await wait(PROBE_MS * 3);
      expect(follows()[0].args[0].abortSignal.aborted).to.equal(false);
      streams[0].write(line(1, 'b'));
      await turn();
      const next = await logFeed.read('c1', container, { position: first.position, lineCount: 100, maxLines: 5000 });
      expect(next.lines.map(textOf)).to.deep.equal(['b']);
    });
  });

  it('hands a positioned reader every line after its position once, whatever the streams interleave', async () => {
    const first = await firstRead([line(1, 'a')]);
    streams[0].write(Buffer.concat([frame(1, `${STAMP} long-`), line(2, 'b'), frame(1, `${STAMP} line\n`)]));
    await turn();
    const second = await logFeed.read('c1', container, { position: first.position, lineCount: 100, maxLines: 5000 });
    streams[0].write(line(2, 'c'));
    await turn();
    const third = await logFeed.read('c1', container, { position: second.position, lineCount: 100, maxLines: 5000 });
    const fourth = await logFeed.read('c1', container, { position: third.position, lineCount: 100, maxLines: 5000 });
    expect([second, third, fourth].map((r) => r.lines.map(textOf))).to.deep.equal([['b', 'long-line'], ['c'], []]);
    expect([second, third, fourth].some((r) => r.skipped)).to.equal(false);
  });

  it('hands one stream\'s lines over while the other holds a line it never ends', async () => {
    const first = await firstRead([frame(1, `${STAMP} ${'x'.repeat(20000)}`), line(2, 'b')]);
    expect(first.lines.map(textOf)).to.deep.equal(['b']);
  });

  it('moves a reader further behind than a page, or than the feed keeps, to the end, and says so', async () => {
    const first = await firstRead([line(1, 'a')]);
    streams[0].write(Buffer.concat(Array.from({ length: 5 }, (_v, i) => line(1, `n${i}`))));
    await turn();
    const behind = await logFeed.read('c1', container, { position: first.position, lineCount: 100, maxLines: 3 });
    expect(behind.skipped).to.equal(true);
    expect(behind.lines.map(textOf)).to.deep.equal(['n2', 'n3', 'n4']);
    streams[0].write(Buffer.concat(Array.from({ length: logFeed.KEPT_LINES + 1 }, (_v, i) => line(1, `m${i}`))));
    await turn();
    const gone = await logFeed.read('c1', container, { position: behind.position, lineCount: 100, maxLines: logFeed.KEPT_LINES });
    expect(gone.skipped).to.equal(true);
    expect(gone.lines).to.have.lengthOf(logFeed.KEPT_LINES);
  });

  it('says a first read asking for more lines than the feed keeps was cut', async () => {
    await firstRead([line(1, 'a')]);
    streams[0].write(Buffer.concat(Array.from({ length: logFeed.KEPT_LINES + 1 }, (_v, i) => line(1, `m${i}`))));
    await turn();
    const all = await logFeed.read('c1', container, { position: null, lineCount: 6000, maxLines: logFeed.KEPT_LINES });
    expect(all.lines).to.have.lengthOf(logFeed.KEPT_LINES);
    expect(all.truncated).to.equal(true);
  });

  it('keeps no more characters than it may, whatever the line count', async () => {
    const big = 'x'.repeat(1024 * 1024 - 64);
    await firstRead(Array.from({ length: 12 }, (_v, i) => line(1, `${i}${big}`)));
    const feed = logFeed.feeds.get('c1');
    expect(feed.characters).to.be.at.most(logFeed.KEPT_CHARACTERS);
    expect(feed.first).to.be.above(1);
  });

  it('moves a reader whose position names a feed that has closed to the end of the new one, and says so', async () => {
    await firstRead([line(1, 'a')]);
    const elsewhere = await logFeed.read('c1', container, { position: { feed: 'ffffffffffffffff', seq: 1 }, lineCount: 100, maxLines: 5000 });
    expect(elsewhere.skipped).to.equal(true);
  });

  describe('across the container\'s runs', () => {
    const LATER = stamped('2027-01-15T08:00:09.25Z');
    const NEXT = stamped('2027-01-15T08:00:20Z');

    it('reads a stopped container\'s feed to its end, and opens nothing while it has not run again', async () => {
      const first = await firstRead([line(1, 'a')]);
      streams[0].write(Buffer.concat([line(1, 'b'), frame(2, `${STAMP} last words`)]));
      await stops(0);
      const rest = await logFeed.read('c1', container, { position: first.position, lineCount: 100, maxLines: 5000 });
      expect(rest.lines.map(textOf)).to.deep.equal(['b', 'last words']);
      const idle = await logFeed.read('c1', container, { position: rest.position, lineCount: 100, maxLines: 5000 });
      expect(idle.lines).to.deep.equal([]);
      expect(idle.position).to.deep.equal(rest.position);
      expect(follows(), 'no stream opens while the container has not run again').to.have.lengthOf(1);
    });

    it('goes on into every run since, on the log\'s last records, each record once, the container running or not', async () => {
      const first = await firstRead([line(1, 'a'), LATER(2, 'b')]);
      await stops(0);
      // Two runs since, the second already stopped: the log's last records repeat
      // the stopped run's ahead of the new ones.
      container.run = '2027-01-15T08:00:30Z';
      container.last = NEXT(1, 'run3');
      const reading = logFeed.read('c1', container, { position: first.position, lineCount: 100, maxLines: 5000 });
      await opened(1);
      streams[1].write(Buffer.concat([line(1, 'a'), LATER(2, 'b'), NEXT(1, 'run2'), NEXT(1, 'run3')]));
      await stops(1);
      const next = await reading;
      expect(follows()[1].args[0]).to.deep.include({
        follow: true, stdout: true, stderr: true, timestamps: true, tail: logFeed.HELD_RECORDS,
      });
      expect(next.lines.map(textOf)).to.deep.equal(['run2', 'run3']);
      expect(next.skipped).to.equal(false);
      expect(next.position.feed, 'a position stays good across runs').to.equal(first.position.feed);
    });

    it('drops the records it holds that the new stream repeats, stamped alike on both streams', async () => {
      const first = await firstRead([LATER(1, 'x'), LATER(2, 'y')]);
      await stops(0);
      container.run = '2027-01-15T08:00:30Z';
      container.last = NEXT(2, 'new');
      const reading = logFeed.read('c1', container, { position: first.position, lineCount: 100, maxLines: 5000 });
      await opened(1);
      streams[1].write(Buffer.concat([LATER(1, 'x'), LATER(2, 'y'), NEXT(2, 'new')]));
      const next = await reading;
      expect(next.lines.map(textOf)).to.deep.equal(['new']);
    });

    it('takes a new run stamped before the stopped one, the clock having gone back between them', async () => {
      const first = await firstRead([NEXT(1, 'a')]);
      await stops(0);
      container.run = '2027-01-15T08:00:10Z';
      container.last = LATER(1, 'earlier');
      const reading = logFeed.read('c1', container, { position: first.position, lineCount: 100, maxLines: 5000 });
      await opened(1);
      streams[1].write(Buffer.concat([NEXT(1, 'a'), LATER(1, 'earlier')]));
      const next = await reading;
      expect(next.lines.map(textOf)).to.deep.equal(['earlier']);
      expect(next.skipped).to.equal(false);
    });

    it('says the records written past the window a new run opens on were not read', async () => {
      const first = await firstRead([line(1, 'a')]);
      await stops(0);
      container.run = '2027-01-15T08:00:30Z';
      container.last = NEXT(1, 'kept');
      const reading = logFeed.read('c1', container, { position: first.position, lineCount: 100, maxLines: 5000 });
      await opened(1);
      streams[1].write(NEXT(1, 'kept'));
      const next = await reading;
      expect(next.lines.map(textOf)).to.deep.equal(['kept']);
      expect(next.skipped).to.equal(true);
      const after = await logFeed.read('c1', container, { position: next.position, lineCount: 100, maxLines: 5000 });
      expect(after.skipped).to.equal(false);
    });
  });

  describe('following', () => {
    const follower = (got) => ({
      last: 2, onLines: (lines, seq) => got.push({ lines: lines.map(textOf), seq }), onEnd: () => got.push('end'),
    });

    it('opens with the last lines and their number, then each batch as it ends, and the end', async () => {
      const got = [];
      await firstRead([line(1, 'a'), line(1, 'b'), line(2, 'c')]);
      const ready = await logFeed.follow('c1', container, follower(got)).ready;
      streams[0].write(line(1, 'd'));
      await turn();
      await stops(0);
      expect(ready.lines.map(textOf)).to.deep.equal(['b', 'c']);
      expect(ready.seq).to.equal(3);
      expect(got).to.deep.equal([{ lines: ['d'], seq: 4 }, 'end']);
    });

    it('opens on the log the container held, not the first lines to arrive', async () => {
      const held = Array.from({ length: 300 }, (_v, i) => line(1, `L${i + 1}`));
      container.last = held[299];
      const following = logFeed.follow('c1', container, { ...follower([]), last: 200 });
      await opened(0);
      streams[0].write(Buffer.concat(held.slice(0, 70)));
      await turn();
      streams[0].write(Buffer.concat(held.slice(70)));
      const ready = await following.ready;
      expect(ready.lines.map(textOf)).to.deep.equal(Array.from({ length: 200 }, (_v, i) => `L${i + 101}`));
      following.unfollow();
    });

    it('says what was cut from the lines it opens with, and from no others', async () => {
      const { MAX_LINE_LENGTH } = require('../../ZelBack/src/services/utils/logFrameDecoder'); // eslint-disable-line global-require
      const long = `${STAMP} ${'x'.repeat(MAX_LINE_LENGTH + 100)}`;
      await firstRead([line(1, 'a'), frame(1, `${long}\n`), line(1, 'b')]);
      const withCut = logFeed.follow('c1', container, { ...follower([]), last: 2 });
      expect((await withCut.ready).truncated).to.equal(long.length - MAX_LINE_LENGTH);
      withCut.unfollow();
      const without = logFeed.follow('c1', container, { ...follower([]), last: 1 });
      expect((await without.ready).truncated).to.equal(0);
      without.unfollow();
    });

    it('hands a stopped container\'s ended feed over as ended, and a restarted one\'s new runs', async () => {
      await firstRead([line(1, 'a')]);
      await stops(0);
      const stopped = await logFeed.follow('c1', container, follower([])).ready;
      expect(stopped.ended).to.equal(true);
      expect(stopped.lines.map(textOf)).to.deep.equal(['a']);
      container.run = '2027-01-15T08:00:30Z';
      container.last = NEXT_RUN;
      const { ready, unfollow } = logFeed.follow('c1', container, follower([]));
      await opened(1);
      streams[1].write(Buffer.concat([line(1, 'a'), NEXT_RUN]));
      const running = await ready;
      expect(running.ended).to.equal(false);
      expect(running.lines.map(textOf)).to.deep.equal(['a', 'again']);
      unfollow();
    });

    it('hands a poll every line after the number a follower was given, once', async () => {
      const got = [];
      await firstRead([line(1, 'a'), line(2, 'b')]);
      const ready = await logFeed.follow('c1', container, follower(got)).ready;
      expect(ready.seq).to.equal(2);
      streams[0].write(Buffer.concat([line(1, 'c'), line(2, 'd')]));
      await turn();
      const polled = await logFeed.read('c1', container, { position: { feed: ready.feed, seq: got[0].seq - 1 }, lineCount: 100, maxLines: 5000 });
      expect(polled.lines.map(textOf)).to.deep.equal(['d']);
      expect(polled.skipped).to.equal(false);
    });

    it('lets a follower go while the feed is opening, so the next opens a fresh one', async () => {
      const { ready, unfollow } = logFeed.follow('c1', container, follower([]));
      const refusal = ready.then(() => null, (error) => error);
      unfollow();
      await turn();
      const refused = await refusal;
      expect(refused, 'the follower that let go was not handed the feed').to.not.equal(null);
      expect(logFeed.feeds.has('c1')).to.equal(false);
      const next = logFeed.follow('c1', container, follower([]));
      await opened(1);
      expect(follows(), 'a fresh stream for the next follower').to.have.lengthOf(2);
      next.unfollow();
    });

    it('keeps a feed for the retention once its last follower goes, then closes it', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const { ready, unfollow } = logFeed.follow('c1', container, follower([]));
        await ready;
        // A poll reads it while it is followed, and its retention passes.
        await logFeed.read('c1', container, { position: null, lineCount: 100, maxLines: 5000 });
        clock.tick(10 * logFeed.FEED_IDLE_MS);
        expect(logFeed.feeds.has('c1'), 'closed while it was followed').to.equal(true);
        unfollow();
        clock.tick(logFeed.FEED_IDLE_MS - 1);
        expect(logFeed.feeds.has('c1'), 'a poll going on from the follower\'s position finds it').to.equal(true);
        clock.tick(1);
        expect(logFeed.feeds.has('c1')).to.equal(false);
        expect(streams[0].destroyed).to.equal(true);
      } finally {
        clock.restore();
      }
    });
  });

  it('closes a feed nobody has read for its retention', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      await firstRead([line(1, 'a')]);
      clock.tick(logFeed.FEED_IDLE_MS - 1);
      expect(logFeed.feeds.has('c1')).to.equal(true);
      clock.tick(1);
      expect(logFeed.feeds.has('c1')).to.equal(false);
      expect(streams[0].destroyed, 'the docker stream is let go').to.equal(true);
    } finally {
      clock.restore();
    }
  });
});
