const { expect } = require('chai');
const sinon = require('sinon');

const volumeTurn = require('../../ZelBack/src/services/utils/volumeTurn');

describe('volumeTurn tests', () => {
  const ID = 'fluxdb_app';
  const tick = () => new Promise((resolve) => { setImmediate(resolve); });

  // Work that holds the turn until it is let go.
  function holding(id, busy, options) {
    const work = { started: false, turn: null, ...Promise.withResolvers() };
    work.done = volumeTurn.hold(id, busy, (turn) => {
      Object.assign(work, { started: true, turn });
      return work.promise;
    }, options);
    return work;
  }

  it('says that its volume is busy once it is, and not before', async () => {
    const work = holding(ID, null);
    let told = null;
    work.turn.busied.then((answer) => { told = answer; });
    await tick();
    expect(told).to.equal(null);

    work.turn.markBusy('volume_checking');
    await tick();

    expect(told).to.deep.equal({ mounted: false, reason: 'volume_checking' });
    work.resolve();
    await work.done;
  });

  it('is held by one at a time, in the order asked for', async () => {
    const works = [1, 2, 3].map(() => holding(ID, 'volume_checking'));
    for (const [index, work] of works.entries()) {
      // eslint-disable-next-line no-await-in-loop
      await tick();
      expect(works.map(({ started }) => started)).to.deep.equal(works.map((_, other) => other <= index));
      work.resolve(index);
      // eslint-disable-next-line no-await-in-loop
      expect(await work.done).to.equal(index);
    }
    expect(volumeTurn.heldOn(ID)).to.equal(undefined);
  });

  it('is taken in the step that finds it free', () => {
    const work = holding(ID, 'volume_checking');
    expect(work.started).to.equal(true);
    expect(volumeTurn.heldOn(ID)).to.equal(work.turn);
    work.resolve();
    return work.done;
  });

  it('is each volume\'s own', async () => {
    const works = [holding(ID, null), holding('fluxweb_app', null)];
    expect(works.every(({ started }) => started)).to.equal(true);
    works.forEach(({ resolve }) => resolve());
    await Promise.all(works.map(({ done }) => done));
  });

  it('is given back by work that fails', async () => {
    const work = holding(ID, null);
    const { answer } = work.turn;
    const next = holding(ID, null);
    work.reject(new Error('no'));
    expect((await work.done.catch((error) => error)).message).to.equal('no');
    expect((await answer).mounted, 'a caller waiting for its mount').to.equal(false);
    await tick();
    expect(next.started).to.equal(true);
    next.resolve();
    await next.done;
  });

  it('answers a caller that wants the volume mounted: busy at once, or what came of the mount', async () => {
    const mounting = holding(ID, null);
    const mounted = mounting.turn.answer;
    mounting.turn.tell({ mounted: true, imageMoved: true });
    expect(await mounted, 'the move is told by the one that mounted').to.deep.equal({ mounted: true, alreadyMounted: true });
    mounting.resolve();
    await mounting.done;

    const checking = holding(ID, null);
    const waiting = checking.turn.answer;
    checking.turn.markBusy('volume_checking');
    checking.turn.tell({ mounted: true });
    expect(await waiting, 'not left waiting for a check').to.deep.equal({ mounted: false, reason: 'volume_checking' });
    checking.resolve();
    await checking.done;

    const failing = holding(ID, null);
    failing.turn.tell({ mounted: false, reason: 'volume_file_missing' });
    expect(await failing.turn.answer).to.deep.equal({ mounted: false, reason: 'volume_file_missing' });
    failing.resolve();
    await failing.done;
  });

  it('is no longer waited for once the signal goes, and is not taken then', async () => {
    const first = holding(ID, 'volume_checking');
    const removal = new AbortController();
    const second = holding(ID, 'volume_reshaping', { signal: removal.signal });
    const reason = new Error('removed');
    removal.abort(reason);
    expect(await second.done.catch((error) => error)).to.equal(reason);
    first.resolve();
    await first.done;
    await tick();
    expect(second.started).to.equal(false);
  });

  it('asks its holder to stop for a deletion, and for nothing else', async () => {
    const first = holding(ID, 'volume_checking');
    const waiting = holding(ID, 'volume_reshaping');
    await tick();
    expect(first.turn.signal.aborted).to.equal(false);
    const stopped = sinon.spy();
    first.turn.signal.addEventListener('abort', stopped);
    const deletion = holding(ID, 'volume_removed_by_fluxos', { stopHolder: true });
    sinon.assert.calledOnce(stopped);
    expect(deletion.started, 'the holder has not given it back').to.equal(false);
    [first, waiting, deletion].forEach(({ resolve }) => resolve());
    await Promise.all([first, waiting, deletion].map(({ done }) => done));
  });
});
