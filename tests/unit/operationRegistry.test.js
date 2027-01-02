const chai = require('chai');
const chaiAsPromised = require('chai-as-promised').default;
const sinon = require('sinon');

chai.use(chaiAsPromised);
const { expect } = chai;
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');

describe('operationRegistry tests', () => {
  afterEach(() => operationRegistry.clear());

  it('lets one operation hold an app at a time', () => {
    const token = operationRegistry.acquire('app1', 'backup', 'test');

    expect(token).to.be.a('string');
    expect(operationRegistry.acquire('app1', 'restore', 'test')).to.equal(null);
    expect(operationRegistry.acquire('app1', 'backup', 'test')).to.equal(null);
    expect(operationRegistry.get('app1')).to.deep.equal({ type: 'backup', owner: 'test' });
    expect(operationRegistry.acquire('app2', 'restore', 'test')).to.be.a('string');
  });

  it('tells the bus each operation that ends, and nothing for a release that frees nothing', () => {
    const publish = sinon.spy(fluxEventBus, 'publish');
    const token = operationRegistry.acquire('app1', 'control', 'test');

    operationRegistry.release('app1', 'lease-other');
    expect(publish.calledWith('app:operationEnded'), 'a release by another token').to.equal(false);
    operationRegistry.release('app1', token);

    sinon.assert.calledOnceWithExactly(publish.withArgs('app:operationEnded'), 'app:operationEnded', { appName: 'app1', operation: 'control' });
    publish.restore();
  });

  it('releases only for the token that took the lease', () => {
    const token = operationRegistry.acquire('app1', 'backup', 'test');

    expect(operationRegistry.release('app1', 'lease-other')).to.equal(false);
    expect(operationRegistry.release('app1', null)).to.equal(false);
    expect(operationRegistry.isHeld('app1')).to.equal(true);
    expect(operationRegistry.release('app1', token)).to.equal(true);
    expect(operationRegistry.isHeld('app1')).to.equal(false);
  });

  it('lists the apps each type holds', () => {
    operationRegistry.acquire('app1', 'backup', 'test');
    operationRegistry.acquire('app2', 'restore', 'test');
    operationRegistry.acquire('app3', 'backup', 'test');

    expect(operationRegistry.listByType('backup')).to.deep.equal(['app1', 'app3']);
    expect(operationRegistry.listByType('restore')).to.deep.equal(['app2']);
    expect(operationRegistry.listArriving(), 'a backup or restore brings nothing onto the node').to.deep.equal([]);
  });

  it('lists the apps an install or a redeploy is bringing onto the node', () => {
    operationRegistry.acquire('app1', 'install', 'test');
    operationRegistry.acquire('app2', 'backup', 'test');
    operationRegistry.acquire('app3', 'redeploy', 'test');

    expect(operationRegistry.listArriving()).to.deep.equal(['app1', 'app3']);
  });

  it('stops a holder through its signal, naming what it stops for', () => {
    const token = operationRegistry.acquire('app1', 'backup', 'test');
    const signal = operationRegistry.signalOf('app1', token);

    expect(operationRegistry.signalOf('app1', 'lease-other')).to.equal(null);
    expect(() => operationRegistry.throwIfPreempted(signal)).to.not.throw();
    expect(operationRegistry.preempt('app1', 'removal')).to.equal(true);
    expect(signal.aborted).to.equal(true);
    expect(() => operationRegistry.throwIfPreempted(signal))
      .to.throw(operationRegistry.OperationPreemptedError, 'app1: stopped for its removal');
    expect(operationRegistry.preempt('free', 'removal')).to.equal(false);
  });
  describe('the apps whose leases are released', () => {
    it('are told to a listener until it stops listening', () => {
      const heard = [];
      const stop = operationRegistry.onReleased((app) => heard.push(app));
      operationRegistry.release('A', operationRegistry.acquire('A', 'backup', 'test'));
      stop();
      operationRegistry.release('B', operationRegistry.acquire('B', 'backup', 'test'));

      expect(heard).to.deep.equal(['A']);
    });

    it('go on to the other listeners when one stops', () => {
      const heard = [];
      const stopFirst = operationRegistry.onReleased(() => heard.push('first'));
      const stopSecond = operationRegistry.onReleased(() => heard.push('second'));
      stopFirst();
      stopFirst();
      operationRegistry.release('A', operationRegistry.acquire('A', 'backup', 'test'));
      stopSecond();

      expect(heard).to.deep.equal(['second']);
    });
  });

  describe('what an operation waits for once it holds its app', () => {
    let replaced;
    beforeEach(() => { replaced = operationRegistry.setBeforeRun(null); });
    afterEach(() => { operationRegistry.setBeforeRun(replaced); });

    it('runs the operation once the wait has ended, holding the app throughout', async () => {
      let endWait;
      const waits = [];
      operationRegistry.setBeforeRun((key, type) => {
        waits.push([key, type]);
        return new Promise((resolve) => { endWait = resolve; });
      });
      let ran = false;

      const running = operationRegistry.submit('app1', 'redeploy', async () => { ran = true; return 'done'; });
      await new Promise(setImmediate);
      expect(waits).to.deep.equal([['app1', 'redeploy']]);
      expect(ran, 'ran before the wait ended').to.equal(false);
      expect(operationRegistry.get('app1')?.type, 'the app is not held while it waits').to.equal('redeploy');

      endWait();
      expect(await running).to.equal('done');
      expect(operationRegistry.isHeld('app1')).to.equal(false);
    });

    it('settles the operation with the wait\'s rejection and releases the app', async () => {
      operationRegistry.setBeforeRun(async () => { throw new Error('wait failed'); });
      let ran = false;

      const error = await operationRegistry.submit('app1', 'redeploy', async () => { ran = true; }).catch((e) => e);

      expect(error.message).to.equal('wait failed');
      expect(ran).to.equal(false);
      expect(operationRegistry.isHeld('app1')).to.equal(false);
    });

    // What a pass began and left running when it ended.
    it('waits for work counted as in flight on its app, and not for work on another', async () => {
      let end;
      operationRegistry.acting('app1', new Promise((resolve) => { end = resolve; }));
      operationRegistry.acting('app2', new Promise(() => {}));
      let ran = false;

      const running = operationRegistry.submit('app1', 'redeploy', async () => { ran = true; return 'done'; });
      await new Promise(setImmediate);
      expect(ran, 'ran beside the work').to.equal(false);
      expect(operationRegistry.get('app1')?.type, 'the app is held while it waits').to.equal('redeploy');

      end();
      expect(await running).to.equal('done');
    });

    it('waits for what is in flight as it takes the app, and for nothing counted since', async () => {
      let endPass;
      operationRegistry.acting('app1', new Promise((resolve) => { endPass = resolve; }));

      const running = operationRegistry.submit('app1', 'redeploy', async () => 'done');
      await new Promise(setImmediate);
      operationRegistry.acting('app1', new Promise(() => {}));
      endPass();

      expect(await running).to.equal('done');
    });

    it('says an install, a redeploy or a removal that holds an app is taking it down, and no other operation', () => {
      expect(operationRegistry.takingDown('app1'), 'an app nothing holds').to.equal(false);
      ['install', 'redeploy', 'remove'].forEach((type) => {
        const token = operationRegistry.acquire('app1', type, 'test');
        expect(operationRegistry.takingDown('app1'), type).to.equal(true);
        expect(operationRegistry.takingDown('app2'), `another app under a ${type}`).to.equal(false);
        operationRegistry.release('app1', token);
        expect(operationRegistry.takingDown('app1'), `once the ${type} has let go`).to.equal(false);
      });
      ['backup', 'restore'].forEach((type) => {
        const token = operationRegistry.acquire('app1', type, 'test');
        expect(operationRegistry.takingDown('app1'), type).to.equal(false);
        operationRegistry.release('app1', token);
      });
    });

    it('runs once work in flight on its app has failed', async () => {
      operationRegistry.acting('app1', Promise.reject(new Error('the work failed')));

      expect(await operationRegistry.submit('app1', 'redeploy', async () => 'done')).to.equal('done');
    });

    it('waits for no work in flight when it takes nothing down, nor for work that has ended', async () => {
      operationRegistry.acting('app1', new Promise(() => {}));
      expect(await operationRegistry.submit('app1', 'backup', async () => 'ran')).to.equal('ran');

      operationRegistry.acting('app3', Promise.resolve());
      await new Promise(setImmediate);
      expect(await operationRegistry.submit('app3', 'redeploy', async () => 'ran')).to.equal('ran');
    });

    it('waits for nothing when nothing is set, and gives back the wait it replaces', async () => {
      const wait = async () => {};
      expect(operationRegistry.setBeforeRun(wait)).to.equal(null);
      expect(operationRegistry.setBeforeRun(null)).to.equal(wait);
      expect(await operationRegistry.submit('app1', 'backup', async () => 'ran')).to.equal('ran');
    });
  });

  describe('a pass on an app, by something that is not an operation', () => {
    let replaced;
    beforeEach(() => { replaced = operationRegistry.setBeforeRun(null); });
    afterEach(() => { operationRegistry.setBeforeRun(replaced); });

    it('acts on a free app, and gives back what it did', async () => {
      const since = operationRegistry.mark();
      expect(await operationRegistry.pass('app1', since, async () => 'acted')).to.deep.equal({ acted: true, result: 'acted' });
    });

    it('does not act on an app an operation holds', async () => {
      const since = operationRegistry.mark();
      operationRegistry.acquire('app1', 'backup', 'test');
      let acted = false;

      expect(await operationRegistry.pass('app1', since, async () => { acted = true; })).to.deep.equal({ acted: false });
      expect(acted).to.equal(false);
    });

    it('does not act on an app an operation has taken and released since the mark', async () => {
      const since = operationRegistry.mark();
      operationRegistry.release('app1', operationRegistry.acquire('app1', 'redeploy', 'test'));

      expect(operationRegistry.freeSince('app1', since)).to.equal(false);
      expect((await operationRegistry.pass('app1', since, async () => 'acted')).acted).to.equal(false);
    });

    it('does not act on an app an operation held at the mark and has released since', async () => {
      const lease = operationRegistry.acquire('app1', 'redeploy', 'test');
      const since = operationRegistry.mark();
      operationRegistry.release('app1', lease);

      expect(operationRegistry.freeSince('app1', since)).to.equal(false);
      expect((await operationRegistry.pass('app1', since, async () => 'acted')).acted).to.equal(false);
      expect((await operationRegistry.pass('app1', operationRegistry.mark(), async () => 'acted')).acted, 'a pass begun after the release').to.equal(true);
    });

    it('still acts on an app whose heal, held at the mark, has ended since', async () => {
      const lease = operationRegistry.acquire('app1', 'heal', 'test');
      const since = operationRegistry.mark();
      operationRegistry.release('app1', lease);

      expect(operationRegistry.freeSince('app1', since)).to.equal(true);
    });

    it('acts on an app taken and released before the mark, and on another app whatever was taken since', async () => {
      operationRegistry.release('app1', operationRegistry.acquire('app1', 'redeploy', 'test'));
      const since = operationRegistry.mark();
      operationRegistry.release('app2', operationRegistry.acquire('app2', 'redeploy', 'test'));

      expect((await operationRegistry.pass('app1', since, async () => 'acted')).acted).to.equal(true);
    });

    it('still acts on an app a heal has taken since the mark: the heal is the pass\'s own', async () => {
      const since = operationRegistry.mark();
      operationRegistry.release('app1', operationRegistry.acquire('app1', 'heal', 'test'));

      expect(operationRegistry.freeSince('app1', since)).to.equal(true);
    });

    ['install', 'redeploy', 'remove'].forEach((type) => {
      it(`makes a ${type} that takes the app wait until it has ended, holding the app meanwhile`, async () => {
        let endPass;
        const order = [];
        const passing = operationRegistry.pass('app1', operationRegistry.mark(), async () => {
          await new Promise((resolve) => { endPass = resolve; });
          order.push('pass ended');
        });
        await new Promise(setImmediate);

        const running = operationRegistry.submit('app1', type, async () => { order.push(`${type} ran`); });
        await new Promise(setImmediate);
        expect(order, 'the operation ran while the pass was acting').to.deep.equal([]);
        expect(operationRegistry.get('app1')?.type, 'the app is held while the operation waits').to.equal(type);
        expect((await operationRegistry.pass('app1', operationRegistry.mark(), async () => 'acted')).acted, 'a pass began on a held app').to.equal(false);

        endPass();
        await Promise.all([passing, running]);
        expect(order).to.deep.equal(['pass ended', `${type} ran`]);
      });
    });

    ['backup', 'rebuild'].forEach((type) => {
      it(`does not make a ${type} wait: it takes the app and runs`, async () => {
        let endPass;
        const passing = operationRegistry.pass('app1', operationRegistry.mark(), () => new Promise((resolve) => { endPass = resolve; }));
        await new Promise(setImmediate);

        expect(await operationRegistry.submit('app1', type, async () => 'ran')).to.equal('ran');
        endPass();
        await passing;
      });
    });

    it('lets the operation run when the pass throws, and gives the caller what it threw', async () => {
      let failPass;
      const passing = operationRegistry.pass('app1', operationRegistry.mark(), () => new Promise((resolve, reject) => { failPass = reject; }));
      await new Promise(setImmediate);
      const running = operationRegistry.submit('app1', 'redeploy', async () => 'ran');

      failPass(new Error('pass failed'));
      expect((await passing.catch((error) => error)).message).to.equal('pass failed');
      expect(await running).to.equal('ran');
    });

    it('makes an operation on one app wait for no pass on another', async () => {
      let endPass;
      const passing = operationRegistry.pass('app1', operationRegistry.mark(), () => new Promise((resolve) => { endPass = resolve; }));
      await new Promise(setImmediate);

      expect(await operationRegistry.submit('app2', 'redeploy', async () => 'ran')).to.equal('ran');
      endPass();
      await passing;
    });
  });

  describe('submit', () => {
    const { submit, OperationRefusedError, OperationPreemptedError } = operationRegistry;

    // An operation that holds the app until let go, and settles with `value`.
    function held(key, type, value = type) {
      let letGo;
      const gate = new Promise((resolve) => { letGo = resolve; });
      let op = null;
      const done = submit(key, type, async (current) => {
        op = current;
        await gate;
        return value;
      });
      return {
        done, letGo, op: () => op,
      };
    }
    const turn = () => new Promise((resolve) => { setImmediate(resolve); });
    const a = (type) => (type === 'install' ? `an ${type}` : `a ${type}`);

    ['backup', 'restore', 'control'].forEach((type) => {
      ['install', 'remove', 'redeploy', 'backup', 'restore', 'control'].forEach((holder) => {
        it(`refuses ${a(type)} while ${a(holder)} holds the app`, async () => {
          const holding = held('app1', holder);
          await turn();
          const fn = sinon.spy();

          await expect(submit('app1', type, fn)).to.be.rejectedWith(OperationRefusedError, `Refused: a ${operationRegistry.OPERATION_NAMES[holder]} of app1 is in progress`);
          expect(fn.called).to.equal(false);
          holding.letGo();
          await holding.done;
        });
      });
    });

    it('takes the app in the call, so of two backups asked at once one is refused', async () => {
      const first = submit('app1', 'backup', async () => 'first');
      const second = submit('app1', 'backup', async () => 'second');

      expect(await first).to.equal('first');
      await expect(second).to.be.rejectedWith(OperationRefusedError);
    });

    ['install', 'redeploy', 'backup', 'restore', 'control'].forEach((holder) => {
      it(`stops ${a(holder)} for a removal and removes once it is released`, async () => {
        const holding = held('app1', holder);
        await turn();
        const removing = sinon.spy(async () => 'removed');
        const removal = submit('app1', 'remove', removing);
        await turn();

        expect(holding.op().signal.aborted).to.equal(true);
        expect(() => operationRegistry.throwIfPreempted(holding.op().signal)).to.throw(OperationPreemptedError, 'app1: stopped for its removal');
        expect(removing.called, 'the removal ran while the holder held the app').to.equal(false);
        holding.letGo();
        expect(await removal).to.equal('removed');
        expect(removing.calledOnce).to.equal(true);
      });
    });

    it('gives a removal arriving while one runs that removal\'s outcome', async () => {
      const first = held('app1', 'remove', 'removed once');
      await turn();
      const second = sinon.spy(async () => 'removed twice');
      const joining = submit('app1', 'remove', second);
      first.letGo();

      expect(await joining).to.equal('removed once');
      expect(second.called).to.equal(false);
    });

    it('gives a removal arriving while one waits for the app that removal\'s outcome', async () => {
      const backup = held('app1', 'backup');
      await turn();
      const firstRemoval = sinon.spy(async () => 'removed once');
      const secondRemoval = sinon.spy(async () => 'removed twice');
      const first = submit('app1', 'remove', firstRemoval);
      const second = submit('app1', 'remove', secondRemoval);
      backup.letGo();

      expect(await first).to.equal('removed once');
      expect(await second).to.equal('removed once');
      expect(secondRemoval.called).to.equal(false);
    });

    it('runs a removal of the whole app after a removal of one of its components, never joining it', async () => {
      let letGo;
      const gate = new Promise((resolve) => { letGo = resolve; });
      const component = submit('app1', 'remove', async () => { await gate; return 'component removed'; }, { target: 'web_app1' });
      await turn();
      const whole = sinon.spy(async () => 'app removed');
      const removal = submit('app1', 'remove', whole, { target: 'app1' });
      await turn();

      expect(whole.called, 'the app removal ran beside the component removal').to.equal(false);
      letGo();
      expect(await component).to.equal('component removed');
      expect(await removal).to.equal('app removed');
      expect(whole.calledOnce).to.equal(true);
    });

    ['install', 'redeploy'].forEach((type) => {
      ['backup', 'restore', 'install', 'redeploy', 'control'].forEach((holder) => {
        it(`runs ${a(type)} once ${a(holder)} releases the app`, async () => {
          const holding = held('app1', holder);
          await turn();
          const waits = [];
          const fn = sinon.spy(async () => type);
          const waiting = submit('app1', type, fn, { onWait: (wait) => waits.push(wait) });
          await turn();

          expect(fn.called, `the ${type} ran while the ${holder} held the app`).to.equal(false);
          expect(holding.op().signal.aborted).to.equal(false);
          expect(waits).to.deep.equal([{ holder }]);
          holding.letGo();
          expect(await waiting).to.equal(type);
        });
      });

      it(`refuses ${a(type)} while a removal runs`, async () => {
        const removal = held('app1', 'remove');
        await turn();

        await expect(submit('app1', type, sinon.spy())).to.be.rejectedWith(OperationRefusedError, 'Refused: a removal of app1 is in progress');
        removal.letGo();
        await removal.done;
      });

      it(`refuses ${a(type)} while a removal waits for the app`, async () => {
        const backup = held('app1', 'backup');
        await turn();
        const removal = submit('app1', 'remove', async () => 'removed');

        await expect(submit('app1', type, sinon.spy())).to.be.rejectedWith(OperationRefusedError, 'Refused: a removal of app1 is in progress');
        backup.letGo();
        await removal;
      });

      it(`refuses ${a(type)} already waiting when a removal arrives before it has the app`, async () => {
        const backup = held('app1', 'backup');
        await turn();
        const fn = sinon.spy();
        const waiting = submit('app1', type, fn);
        const removal = submit('app1', 'remove', async () => 'removed');
        backup.letGo();

        await expect(waiting).to.be.rejectedWith(OperationRefusedError, 'Refused: a removal of app1 is in progress');
        expect(fn.called).to.equal(false);
        expect(await removal).to.equal('removed');
      });
    });

    it('runs the newest of two redeploys waiting for the app, and gives both callers its outcome', async () => {
      const backup = held('app1', 'backup');
      await turn();
      const older = sinon.spy(async () => 'older spec');
      const newer = sinon.spy(async () => 'newer spec');
      const first = submit('app1', 'redeploy', older);
      const second = submit('app1', 'redeploy', newer);
      backup.letGo();

      expect(await first).to.equal('newer spec');
      expect(await second).to.equal('newer spec');
      expect(older.called).to.equal(false);
      expect(newer.calledOnce).to.equal(true);
    });

    it('holds a waiting redeploy in its app, so a caller that sends it moves on to the next app', async () => {
      const backup = held('app1', 'backup');
      await turn();
      const waiting = submit('app1', 'redeploy', async () => 'app1 redeployed');

      expect(await submit('app2', 'redeploy', async () => 'app2 redeployed')).to.equal('app2 redeployed');
      backup.letGo();
      expect(await waiting).to.equal('app1 redeployed');
    });

    it('starts a waiting redeploy when a backup holding the app through its lease releases it', async () => {
      const token = operationRegistry.acquire('app1', 'backup', 'test');
      const redeploying = sinon.spy(async () => 'redeployed');
      const waiting = submit('app1', 'redeploy', redeploying);
      await turn();

      expect(redeploying.called).to.equal(false);
      operationRegistry.release('app1', token);
      expect(await waiting).to.equal('redeployed');
    });

    it('runs a removal before an install that was waiting, and refuses the install', async () => {
      const backup = held('app1', 'backup');
      await turn();
      const installing = sinon.spy();
      const install = submit('app1', 'install', installing);
      const removal = submit('app1', 'remove', async () => 'removed');
      backup.letGo();

      await expect(install).to.be.rejectedWith(OperationRefusedError, 'Refused: a removal of app1 is in progress');
      expect(await removal).to.equal('removed');
      expect(installing.called).to.equal(false);
    });

    ['install', 'redeploy'].forEach((type) => {
      it(`refuses ${a(type)} whose caller does not wait while the app is busy, and runs it when the app is free`, async () => {
        const backup = held('app1', 'backup');
        await turn();
        const fn = sinon.spy(async () => type);

        await expect(submit('app1', type, fn, { wait: false })).to.be.rejectedWith(OperationRefusedError, 'Refused: a backup of app1 is in progress');
        expect(fn.called).to.equal(false);
        backup.letGo();
        await backup.done;
        expect(await submit('app1', type, fn, { wait: false })).to.equal(type);
      });
    });

    it('runs a step under the operation it is part of, with its op', async () => {
      const removalStep = sinon.spy(async (op) => op);
      const result = await submit('app1', 'redeploy', async (op) => {
        const stepOp = await submit('app1', 'remove', removalStep, { parent: op });
        return { op, stepOp };
      });

      expect(result.stepOp).to.equal(result.op);
      expect(removalStep.calledOnce).to.equal(true);
    });

    it('refuses a step of an operation that does not hold the app', async () => {
      const outside = { key: 'app1', type: 'redeploy', token: 'lease-none' };

      await expect(submit('app1', 'remove', sinon.spy(), { parent: outside })).to.be.rejectedWith('a remove step of an operation that does not hold the app');
    });

    it('stops a step of an operation a removal has stopped', async () => {
      let parent;
      const holding = submit('app1', 'redeploy', async (op) => {
        parent = op;
        await turn();
        await turn();
        return submit('app1', 'install', sinon.spy(), { parent: op });
      });
      await turn();
      const removal = submit('app1', 'remove', async () => 'removed');

      await expect(holding).to.be.rejectedWith(OperationPreemptedError);
      expect(parent.signal.aborted).to.equal(true);
      expect(await removal).to.equal('removed');
    });

    it('releases the app when the operation throws', async () => {
      await expect(submit('app1', 'redeploy', async () => { throw new Error('pull failed'); })).to.be.rejectedWith('pull failed');

      expect(operationRegistry.isHeld('app1')).to.equal(false);
      expect(await submit('app1', 'backup', async () => 'backed up')).to.equal('backed up');
    });

    it('holds the app however long its operation runs', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'Date'] });
      try {
        const holding = held('app1', 'backup');
        await Promise.resolve();
        clock.tick(7 * 24 * 60 * 60 * 1000);

        expect(operationRegistry.get('app1')).to.deep.include({ type: 'backup' });
        holding.letGo();
        await holding.done;
      } finally {
        clock.restore();
      }
    });

    it('holds one app without holding another', async () => {
      const removal = held('app1', 'remove');
      await turn();

      expect(await submit('app2', 'install', async () => 'installed')).to.equal('installed');
      expect(await submit('app2', 'backup', async () => 'backed up')).to.equal('backed up');
      removal.letGo();
      await removal.done;
    });
  });
});
