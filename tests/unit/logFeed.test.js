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
  const line = (stream, text) => frame(stream, `${STAMP} ${text}\n`);
  const textOf = (l) => l.slice(l.indexOf(' ') + 1);
  const turn = () => new Promise((resolve) => { setImmediate(resolve); });

  beforeEach(() => {
    logFeed = proxyquire('../../ZelBack/src/services/utils/logFeed', {
      '../../lib/log': { error: sinon.stub() },
    });
    streams = [];
    container = {
      running: true,
      logs: sinon.stub().callsFake(async () => {
        const stream = new PassThrough();
        streams.push(stream);
        return stream;
      }),
      inspect: sinon.stub().callsFake(async () => ({ State: { Running: container.running, StartedAt: '2027-01-15T08:00:01.5Z' } })),
    };
  });

  afterEach(() => {
    logFeed.feeds.forEach((feed) => { clearTimeout(feed.idle); if (feed.stream) feed.stream.destroy(); });
    logFeed.feeds.clear();
    sinon.restore();
  });

  // A first read with the docker stream's opening lines already written.
  async function firstRead(opening, lineCount = 100) {
    const reading = logFeed.read('c1', container, { position: null, lineCount, maxLines: 5000 });
    await turn();
    streams[0].write(Buffer.concat(opening));
    return reading;
  }

  it('follows the container once, with the last entries for context, and hands a first reader the last lines', async () => {
    const first = await firstRead([line(1, 'a'), line(2, 'b'), line(1, 'c')], 2);
    expect(container.logs.firstCall.args[0]).to.deep.equal({
      follow: true, stdout: true, stderr: true, timestamps: true, tail: logFeed.OPEN_ENTRIES,
    });
    expect(first.lines.map(textOf)).to.deep.equal(['b', 'c']);
    expect(first.truncated).to.equal(true);
    expect(first.position.seq).to.equal(3);
    await logFeed.read('c1', container, { position: first.position, lineCount: 100, maxLines: 5000 });
    expect(container.logs.calledOnce, 'a second read shares the stream').to.equal(true);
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

  it('keeps no more characters than it may, whatever the line count', async () => {
    const big = 'x'.repeat(1024 * 1024 - 64);
    await firstRead(Array.from({ length: 12 }, () => line(1, big)));
    const feed = logFeed.feeds.get('c1');
    expect(feed.characters).to.be.at.most(logFeed.KEPT_CHARACTERS);
    expect(feed.first).to.be.above(1);
  });

  it('moves a reader whose position names a feed that has closed to the end of the new one, and says so', async () => {
    await firstRead([line(1, 'a')]);
    const elsewhere = await logFeed.read('c1', container, { position: { feed: 'ffffffffffffffff', seq: 1 }, lineCount: 100, maxLines: 5000 });
    expect(elsewhere.skipped).to.equal(true);
    expect(elsewhere.lines.map(textOf)).to.deep.equal(['a']);
  });

  it('reads a stopped container\'s feed to its end, then nothing until it runs again, then goes on into its new run, none skipped', async () => {
    const first = await firstRead([line(1, 'a')]);
    streams[0].write(Buffer.concat([line(1, 'b'), frame(2, `${STAMP} last words`)]));
    await turn();
    streams[0].end();
    await turn();
    container.running = false;
    const rest = await logFeed.read('c1', container, { position: first.position, lineCount: 100, maxLines: 5000 });
    expect(rest.lines.map(textOf)).to.deep.equal(['b', 'last words']);
    const idle = await logFeed.read('c1', container, { position: rest.position, lineCount: 100, maxLines: 5000 });
    expect(idle.lines).to.deep.equal([]);
    expect(idle.position).to.deep.equal(rest.position);
    expect(container.logs.calledOnce, 'no feed opens while the container is stopped').to.equal(true);
    container.running = true;
    const reading = logFeed.read('c1', container, { position: rest.position, lineCount: 100, maxLines: 5000 });
    await turn();
    streams[1].write(line(1, 'again'));
    await turn();
    const next = await reading;
    expect(container.logs.secondCall.args[0], 'the new run alone, from the container\'s start').to.deep.equal({
      follow: true, stdout: true, stderr: true, timestamps: true, since: '1800000001.500000000',
    });
    expect(next.skipped).to.equal(false);
    expect(next.position.feed).to.not.equal(rest.position.feed);
    expect(next.lines.map(textOf)).to.deep.equal(['again']);
  });

  it('hands a reader still inside the stopped run the rest of it and then the new run, once another reader moved on', async () => {
    const first = await firstRead([line(1, 'a')]);
    streams[0].write(line(1, 'b'));
    await turn();
    streams[0].end();
    await turn();
    const caughtUp = await logFeed.read('c1', container, { position: first.position, lineCount: 100, maxLines: 5000 });
    // Another reader, caught up, finds the container running again and moves the feed on.
    const moving = logFeed.read('c1', container, { position: caughtUp.position, lineCount: 100, maxLines: 5000 });
    await turn();
    streams[1].write(line(1, 'new'));
    await turn();
    await moving;
    const behind = await logFeed.read('c1', container, { position: first.position, lineCount: 100, maxLines: 5000 });
    expect(behind.lines.map(textOf)).to.deep.equal(['b', 'new']);
    expect(behind.skipped).to.equal(false);
  });

  it('follows a restarted container\'s new run, and a still stopped container\'s ended feed', async () => {
    const got = [];
    await firstRead([line(1, 'a')]);
    streams[0].end();
    await turn();
    container.running = false;
    const stopped = await logFeed.follow('c1', container, { last: 10, onLines: () => {}, onEnd: () => got.push('end') }).ready;
    expect(stopped.ended).to.equal(true);
    expect(container.logs.calledOnce, 'no stream opens for a stopped container').to.equal(true);
    container.running = true;
    const { ready, unfollow } = logFeed.follow('c1', container, { last: 10, onLines: () => {} });
    const running = await ready;
    expect(running.ended).to.equal(false);
    expect(container.logs.secondCall.args[0]).to.include({ since: '1800000001.500000000' });
    unfollow();
  });

  it('hands a reader the rest of a stopped run before the run that replaced it', async () => {
    const first = await firstRead([line(1, 'a')]);
    streams[0].write(line(1, 'b'));
    streams[0].end();
    await turn();
    const rest = await logFeed.read('c1', container, { position: first.position, lineCount: 100, maxLines: 5000 });
    expect(rest.lines.map(textOf)).to.deep.equal(['b']);
    expect(rest.skipped).to.equal(false);
  });

  it('moves a reader behind the lines the feed keeps to the end, however few lines back that is', async () => {
    const big = 'x'.repeat(1024 * 1024 - 64);
    const first = await firstRead([line(1, 'a')]);
    streams[0].write(Buffer.concat(Array.from({ length: 12 }, () => line(1, big))));
    await turn();
    const feed = logFeed.feeds.get('c1');
    expect(feed.first, 'fixture: the reader\'s next line is no longer kept').to.be.above(first.position.seq + 1);
    const behind = await logFeed.read('c1', container, { position: first.position, lineCount: 100, maxLines: 5000 });
    expect(behind.skipped).to.equal(true);
    expect(behind.lines).to.have.lengthOf(feed.lines.length);
  });

  describe('following', () => {
    const follower = (got) => ({
      last: 2, onLines: (lines, seq) => got.push({ lines: lines.map(textOf), seq }), onEnd: () => got.push('end'),
    });

    it('opens with the last lines and their number, then each batch as it ends, and the end', async () => {
      const got = [];
      await firstRead([line(1, 'a'), line(1, 'b'), line(2, 'c')]);
      const opened = await logFeed.follow('c1', container, follower(got)).ready;
      streams[0].write(line(1, 'd'));
      await turn();
      streams[0].end();
      await turn();
      expect(opened.lines.map(textOf)).to.deep.equal(['b', 'c']);
      expect(opened.seq).to.equal(3);
      expect(got).to.deep.equal([{ lines: ['d'], seq: 4 }, 'end']);
    });

    it('hands a poll every line after the number a follower was given, once', async () => {
      const got = [];
      await firstRead([line(1, 'a'), line(2, 'b')]);
      const opened = await logFeed.follow('c1', container, follower(got)).ready;
      expect(opened.seq).to.equal(2);
      streams[0].write(Buffer.concat([line(1, 'c'), line(2, 'd')]));
      await turn();
      const polled = await logFeed.read('c1', container, { position: { feed: opened.feed, seq: got[0].seq - 1 }, lineCount: 100, maxLines: 5000 });
      expect(polled.lines.map(textOf)).to.deep.equal(['d']);
      expect(polled.skipped).to.equal(false);
    });

    it('lets a follower go while the feed is opening, so the next opens a fresh one', async () => {
      const { ready, unfollow } = logFeed.follow('c1', container, follower([]));
      unfollow();
      await turn();
      let refused = null;
      await ready.catch((error) => { refused = error; });
      expect(refused, 'the follower that let go was not handed the feed').to.not.equal(null);
      expect(logFeed.feeds.has('c1')).to.equal(false);
      const next = logFeed.follow('c1', container, follower([]));
      await turn();
      expect(container.logs.calledTwice, 'a fresh stream for the next follower').to.equal(true);
      next.unfollow();
    });

    it('keeps a feed for the retention once its last follower goes, then closes it', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const { ready, unfollow } = logFeed.follow('c1', container, follower([]));
        await turn();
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
      const reading = logFeed.read('c1', container, { position: null, lineCount: 100, maxLines: 5000 });
      await turn();
      streams[0].write(line(1, 'a'));
      await turn();
      await reading;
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
