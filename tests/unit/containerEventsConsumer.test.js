const { expect } = require('chai');
const sinon = require('sinon');
const { resetGlobalState } = require('./fixtures/globalState');
const proxyquire = require('proxyquire').noCallThru();
const { EventEmitter } = require('node:events');

describe('containerEventsConsumer die bridge', () => {
  let stubs;
  let containerEventsConsumer;

  beforeEach(() => {
    stubs = {
      log: { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      dockerService: {
        dockerGetEvents: sinon.stub(),
        dockerContainerInspect: sinon.stub(),
        dockerInfo: sinon.stub().resolves({ SecurityOptions: ['name=apparmor', 'name=seccomp,profile=builtin', 'name=cgroupns'] }),
      },
      fluxNetworkHelper: { checkDockerUserNamespace: sinon.stub().returns(true) },
      globalState: (() => {
        const state = resetGlobalState();
        state.bootContainerStateSettled = true;
        return state;
      })(),
      appsRuntimeState: { recordExit: sinon.stub().resolves(), recordStopRequested: sinon.stub().resolves() },
      appReconciler: {
        enqueue: sinon.stub(), enqueueAll: sinon.stub().resolves(),
      },
    };
    containerEventsConsumer = proxyquire('../../ZelBack/src/services/appMonitoring/containerEventsConsumer', {
      '../../lib/log': stubs.log,
      '../dockerService': stubs.dockerService,
      '../fluxNetworkHelper': stubs.fluxNetworkHelper,
      '../utils/globalState': stubs.globalState,
      '../appManagement/appsRuntimeState': stubs.appsRuntimeState,
      './appReconciler': stubs.appReconciler,
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  const dieEvent = (name, exitCode = 1) => ({ Actor: { Attributes: { name, exitCode: String(exitCode) } } });

  it('enqueues a reconcile for a flux container crash die (raw name; the reconciler canonicalises)', async () => {
    await containerEventsConsumer.handleContainerDie(dieEvent('fluxwww_app', 137));
    // pass the RAW container name - enqueue/recordExit canonicalise to the bare
    // component id (one strip, in one place), exactly like every other enqueue caller
    expect(stubs.appReconciler.enqueue.calledOnceWith('fluxwww_app')).to.be.true;
    expect(stubs.appsRuntimeState.recordExit.calledOnceWith('fluxwww_app')).to.be.true;
  });

  it('does NOT reconcile a deliberate-stop die while the stop operation holds the flag', async () => {
    stubs.globalState.stoppingContainers.add('fluxwww_app'); // held by an in-flight appDockerStop
    await containerEventsConsumer.handleContainerDie(dieEvent('fluxwww_app', 0));
    expect(stubs.appReconciler.enqueue.called).to.be.false;
    expect(stubs.appsRuntimeState.recordExit.called).to.be.false;
    // the flag is OWNED by the stop operation (cleared in its finally), not by
    // this event - the handler must not clear it out from under the operation
    expect(stubs.globalState.stoppingContainers.has('fluxwww_app')).to.be.true;
  });

  it('ignores non-flux containers', async () => {
    await containerEventsConsumer.handleContainerDie(dieEvent('some_other_container'));
    expect(stubs.appReconciler.enqueue.called).to.be.false;
    expect(stubs.appsRuntimeState.recordExit.called).to.be.false;
  });

  // A stop asked of a container is recorded at Docker's own time for it: the
  // reconciler compares it with the container's StartedAt to tell a run that was
  // stopped from one that died, since both can exit 137.
  describe('stop requests', () => {
    // the line as Docker writes it: timeNano is past JavaScript's exact integers,
    // and parsing it loses nanoseconds, never milliseconds
    const stopLine = (name) => `{"Action":"stop","time":1794925851,"timeNano":1794925851505123456,"Actor":{"Attributes":{"name":"${name}"}}}\n`;

    it('subscribes to stop events beside die events, and records each stop at Docker\'s time without a reconcile', async () => {
      const stream = new EventEmitter();
      stream.destroy = sinon.stub();
      stubs.dockerService.dockerGetEvents.resolves(stream);
      try {
        await containerEventsConsumer.start();
        expect(stubs.dockerService.dockerGetEvents.firstCall.args[0].filters.event).to.have.members(['die', 'stop', 'disconnect']);
        expect(stubs.dockerService.dockerGetEvents.firstCall.args[0].filters.type).to.have.members(['container', 'network']);

        stream.emit('data', Buffer.from(stopLine('fluxwww_app')));
        await new Promise((resolve) => { setImmediate(resolve); });

        sinon.assert.calledOnceWithExactly(stubs.appsRuntimeState.recordStopRequested, 'fluxwww_app', 1794925851505);
        expect(stubs.appReconciler.enqueue.called, 'a stop is followed by its die, which reconciles').to.be.false;

        stream.emit('data', Buffer.from(`${JSON.stringify({ Action: 'die', ...dieEvent('fluxwww_app', 137) })}\n`));
        await new Promise((resolve) => { setImmediate(resolve); });
        sinon.assert.calledOnceWithExactly(stubs.appReconciler.enqueue, 'fluxwww_app');
      } finally {
        containerEventsConsumer.stop();
      }
    });

    it('ignores the stop of a container that is not Flux\'s', async () => {
      await containerEventsConsumer.handleContainerStop(JSON.parse(stopLine('some_other_container')));
      sinon.assert.notCalled(stubs.appsRuntimeState.recordStopRequested);
    });
  });

  // A network disconnect names the network, and the container by docker's id.
  describe('network disconnects', () => {
    const containerId = 'c67e78d1f6d47f8a6639e86218b0662c3f0b199de98fa3110c6beee2e9192c7b';
    const disconnectLine = `{"Type":"network","Action":"disconnect","Actor":{"ID":"ee3850d6","Attributes":{"container":"${containerId}","name":"fluxDockerNetwork_app","type":"bridge"}}}\n`;
    const inspected = (name, running) => ({ Name: `/${name}`, State: { Running: running } });

    it('reconciles a Flux container that lost a network while it runs, by its name', async () => {
      stubs.dockerService.dockerContainerInspect.withArgs(containerId).resolves(inspected('fluxwww_app', true));
      const stream = new EventEmitter();
      stream.destroy = sinon.stub();
      stubs.dockerService.dockerGetEvents.resolves(stream);
      try {
        await containerEventsConsumer.start();
        stream.emit('data', Buffer.from(disconnectLine));
        await new Promise((resolve) => { setImmediate(resolve); });
        sinon.assert.calledOnceWithExactly(stubs.appReconciler.enqueue, 'fluxwww_app');
        sinon.assert.notCalled(stubs.appsRuntimeState.recordExit);
      } finally {
        containerEventsConsumer.stop();
      }
    });

    it('leaves the disconnect of a container that is no longer running to its die', async () => {
      stubs.dockerService.dockerContainerInspect.resolves(inspected('fluxwww_app', false));
      await containerEventsConsumer.handleNetworkDisconnect(JSON.parse(disconnectLine));
      sinon.assert.notCalled(stubs.appReconciler.enqueue);
    });

    it('ignores the disconnect of a container that is gone or not Flux\'s', async () => {
      stubs.dockerService.dockerContainerInspect.rejects(Object.assign(new Error('Container not found'), { code: 'CONTAINER_NOT_FOUND' }));
      await containerEventsConsumer.handleNetworkDisconnect(JSON.parse(disconnectLine));
      stubs.dockerService.dockerContainerInspect.resolves(inspected('some_other_container', true));
      await containerEventsConsumer.handleNetworkDisconnect(JSON.parse(disconnectLine));
      sinon.assert.notCalled(stubs.appReconciler.enqueue);
    });
  });

  // The event stream is the reconciler's primary trigger; losing it silently
  // means crashes go unnoticed until the hourly sweep. Every way the stream
  // can die must lead to exactly ONE resubscribe: 'close' can fire without
  // 'error'/'end' (raw socket teardown), and one outage firing several of the
  // signals must not double the stream (each duplicate doubles every die
  // event's handling from then on).
  describe('event stream lifecycle', () => {
    const makeStream = () => {
      const stream = new EventEmitter();
      stream.destroy = sinon.stub();
      return stream;
    };

    it('resubscribes when the stream closes without error or end', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
      try {
        const first = makeStream();
        stubs.dockerService.dockerGetEvents.resolves(makeStream());
        stubs.dockerService.dockerGetEvents.onFirstCall().resolves(first);
        await containerEventsConsumer.start();
        expect(stubs.dockerService.dockerGetEvents.callCount).to.equal(1);

        first.emit('close');
        clock.tick(1000 + 1);
        await new Promise((resolve) => { setImmediate(resolve); });
        expect(stubs.dockerService.dockerGetEvents.callCount, 'a closed stream must be resubscribed').to.equal(2);
      } finally {
        containerEventsConsumer.stop();
        clock.restore();
      }
    });

    it('collapses error+end+close from one outage into a single resubscribe', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
      try {
        const first = makeStream();
        stubs.dockerService.dockerGetEvents.resolves(makeStream());
        stubs.dockerService.dockerGetEvents.onFirstCall().resolves(first);
        await containerEventsConsumer.start();

        first.emit('error', new Error('stream died'));
        first.emit('end');
        first.emit('close');
        clock.tick(1000 + 1);
        await new Promise((resolve) => { setImmediate(resolve); });
        await new Promise((resolve) => { setImmediate(resolve); });
        expect(stubs.dockerService.dockerGetEvents.callCount, 'one outage must produce exactly one new stream').to.equal(2);
      } finally {
        containerEventsConsumer.stop();
        clock.restore();
      }
    });

    describe('the stream is retried at a capped backoff', () => {
      it('retries after 1, 2, 4 and then every 5 seconds while Docker does not answer', async () => {
        const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
        try {
          const first = makeStream();
          stubs.dockerService.dockerGetEvents.rejects(new Error('connect ECONNREFUSED /var/run/docker.sock'));
          stubs.dockerService.dockerGetEvents.onFirstCall().resolves(first);
          await containerEventsConsumer.start();
          first.emit('end');
          for (const [delay, calls] of [[1000, 2], [2000, 3], [4000, 4], [5000, 5], [5000, 6]]) {
            clock.tick(delay - 1);
            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => { setImmediate(resolve); });
            expect(stubs.dockerService.dockerGetEvents.callCount, `not yet at ${delay}ms`).to.equal(calls - 1);
            clock.tick(1);
            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => { setImmediate(resolve); });
            expect(stubs.dockerService.dockerGetEvents.callCount, `retried after ${delay}ms`).to.equal(calls);
          }
        } finally {
          containerEventsConsumer.stop();
          clock.restore();
        }
      });

      it('starts again from 1 second after a subscribe succeeds', async () => {
        const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
        try {
          const first = makeStream();
          const second = makeStream();
          stubs.dockerService.dockerGetEvents.resolves(makeStream());
          stubs.dockerService.dockerGetEvents.onCall(0).resolves(first);
          stubs.dockerService.dockerGetEvents.onCall(1).rejects(new Error('connect ECONNREFUSED'));
          stubs.dockerService.dockerGetEvents.onCall(2).resolves(second);
          await containerEventsConsumer.start();
          first.emit('end');
          clock.tick(1000);
          await new Promise((resolve) => { setImmediate(resolve); });
          clock.tick(2000);
          await new Promise((resolve) => { setImmediate(resolve); });
          await new Promise((resolve) => { setImmediate(resolve); });
          expect(stubs.dockerService.dockerGetEvents.callCount).to.equal(3);
          second.emit('end');
          clock.tick(1000);
          await new Promise((resolve) => { setImmediate(resolve); });
          expect(stubs.dockerService.dockerGetEvents.callCount, 'the delay was reset by the subscribe that succeeded').to.equal(4);
        } finally {
          containerEventsConsumer.stop();
          clock.restore();
        }
      });
    });

    // The stream is a local socket that drops only when Docker stops, so what a check
    // says holds for the connection it was asked over, and for no other.
    describe('the Docker behind each connection is checked', () => {
      const flush = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); }; // eslint-disable-line no-await-in-loop
      const answer = (options) => ({ SecurityOptions: options });
      const checked = () => stubs.globalState.dockerChecked.ready;
      let clock;

      beforeEach(() => {
        clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
        stubs.globalState.dockerChecked.close('test');
      });
      afterEach(() => { containerEventsConsumer.stop(); clock.restore(); });

      it('checks the first connection, then lets the reconciler act, then has every component passed', async () => {
        const openAtSweep = [];
        stubs.appReconciler.enqueueAll.callsFake(async () => { openAtSweep.push(checked()); });
        stubs.fluxNetworkHelper.checkDockerUserNamespace.callsFake(() => { expect(checked(), 'let go before the check').to.equal(false); return true; });
        stubs.dockerService.dockerGetEvents.resolves(makeStream());
        await containerEventsConsumer.start();
        sinon.assert.calledOnceWithExactly(
          stubs.fluxNetworkHelper.checkDockerUserNamespace,
          ['name=apparmor', 'name=seccomp,profile=builtin', 'name=cgroupns'],
        );
        sinon.assert.calledOnceWithExactly(stubs.appReconciler.enqueueAll, 'reconnect');
        expect(openAtSweep).to.deep.equal([true]);
      });

      it('passes no component before boot has settled the containers', async () => {
        stubs.globalState.bootContainerStateSettled = false;
        stubs.dockerService.dockerGetEvents.resolves(makeStream());
        await containerEventsConsumer.start();
        expect(checked()).to.equal(true);
        sinon.assert.notCalled(stubs.appReconciler.enqueueAll);
      });

      it('lets the reconciler act again under a Docker that remaps, whose check holds the node', async () => {
        stubs.dockerService.dockerInfo.resolves(answer(['name=userns']));
        stubs.fluxNetworkHelper.checkDockerUserNamespace.returns(false);
        stubs.dockerService.dockerGetEvents.resolves(makeStream());
        await containerEventsConsumer.start();
        sinon.assert.calledOnceWithExactly(stubs.fluxNetworkHelper.checkDockerUserNamespace, ['name=userns']);
        expect(checked()).to.equal(true);
      });

      it('takes no security options for an answer', async () => {
        stubs.dockerService.dockerInfo.resolves(answer(null));
        stubs.dockerService.dockerGetEvents.resolves(makeStream());
        await containerEventsConsumer.start();
        sinon.assert.calledOnceWithExactly(stubs.fluxNetworkHelper.checkDockerUserNamespace, []);
        expect(checked()).to.equal(true);
      });

      it('holds the reconciler from the loss of the connection until the next is checked', async () => {
        const first = makeStream();
        stubs.dockerService.dockerGetEvents.resolves(makeStream());
        stubs.dockerService.dockerGetEvents.onFirstCall().resolves(first);
        await containerEventsConsumer.start();
        first.emit('close');
        expect(checked()).to.equal(false);
        clock.tick(1000);
        await flush();
        expect(checked()).to.equal(true);
        sinon.assert.calledTwice(stubs.fluxNetworkHelper.checkDockerUserNamespace);
      });

      it('lets nothing act on an answer about a Docker that has since stopped', async () => {
        let answerFirst;
        const first = makeStream();
        stubs.dockerService.dockerInfo.onFirstCall().returns(new Promise((resolve) => { answerFirst = resolve; }));
        stubs.dockerService.dockerInfo.onSecondCall().returns(new Promise(() => {}));
        stubs.dockerService.dockerGetEvents.resolves(makeStream());
        stubs.dockerService.dockerGetEvents.onFirstCall().resolves(first);
        const started = containerEventsConsumer.start();
        await flush();
        first.emit('end');
        clock.tick(1000);
        await flush();

        answerFirst(answer(['name=cgroupns']));
        await started;
        expect(checked()).to.equal(false);
        sinon.assert.notCalled(stubs.fluxNetworkHelper.checkDockerUserNamespace);
        sinon.assert.notCalled(stubs.appReconciler.enqueueAll);
      });

      it('connects again though the check of the connection it lost never ends', async () => {
        const first = makeStream();
        stubs.dockerService.dockerInfo.onFirstCall().returns(new Promise(() => {}));
        stubs.dockerService.dockerGetEvents.resolves(makeStream());
        stubs.dockerService.dockerGetEvents.onFirstCall().resolves(first);
        containerEventsConsumer.start();
        await flush();
        first.emit('end');
        clock.tick(1000);
        await flush();
        sinon.assert.calledTwice(stubs.dockerService.dockerGetEvents);
        expect(checked()).to.equal(true);
      });

      it('drops the connection to a Docker that does not answer, and checks the next', async () => {
        const first = makeStream();
        stubs.dockerService.dockerInfo.onFirstCall().rejects(new Error('timeout'));
        stubs.dockerService.dockerGetEvents.resolves(makeStream());
        stubs.dockerService.dockerGetEvents.onFirstCall().resolves(first);
        await containerEventsConsumer.start();
        sinon.assert.calledOnce(first.destroy);
        expect(checked()).to.equal(false);
        sinon.assert.notCalled(stubs.fluxNetworkHelper.checkDockerUserNamespace);

        clock.tick(1000);
        await flush();
        expect(checked()).to.equal(true);
        sinon.assert.calledOnce(stubs.fluxNetworkHelper.checkDockerUserNamespace);
      });

      it('holds the reconciler from a first subscribe that fails until one is checked', async () => {
        stubs.dockerService.dockerGetEvents.resolves(makeStream());
        stubs.dockerService.dockerGetEvents.onFirstCall().rejects(new Error('connect ECONNREFUSED'));
        await containerEventsConsumer.start();
        expect(checked()).to.equal(false);
        clock.tick(1000);
        await flush();
        expect(checked()).to.equal(true);
      });
    });
  });
});
