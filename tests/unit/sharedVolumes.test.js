const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

describe('sharedVolumes', () => {
  let containers;
  let docker;
  let inspector;
  let reconciler;
  let sharedVolumes;

  const container = (name, State = 'running') => ({ Names: [`/${name}`], State });

  beforeEach(() => {
    containers = [];
    docker = {
      containersSharingVolumeOf: sinon.stub().callsFake(async () => containers.map((one) => ({ ...one }))),
      appDockerStop: sinon.stub().callsFake(async (name) => {
        containers.find((one) => one.Names[0] === `/${name}`).State = 'exited';
      }),
      getBaseAppName: (name) => name.replace(/^flux/, ''),
    };
    inspector = { stopAppMonitoring: sinon.stub() };
    reconciler = { enqueue: sinon.stub() };
    sharedVolumes = proxyquire('../../ZelBack/src/services/appLifecycle/sharedVolumes', {
      '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      '../dockerService': docker,
      '../appManagement/appInspector': inspector,
      '../appMonitoring/appReconciler': reconciler,
    });
  });

  describe('stopContainersSharing', () => {
    it('stops each running container that shares the volume, its monitoring with it, and has the reconciler look at it', async () => {
      containers = [container('fluxweb_shop'), container('fluxjobs_shop')];
      const report = sinon.stub();

      await sharedVolumes.stopContainersSharing('fluxdb_shop', report);

      sinon.assert.alwaysCalledWithExactly(docker.containersSharingVolumeOf, 'fluxdb_shop');
      expect(docker.appDockerStop.args).to.deep.equal([['fluxweb_shop'], ['fluxjobs_shop']]);
      expect(inspector.stopAppMonitoring.args).to.deep.equal([['web_shop', false], ['jobs_shop', false]]);
      expect(reconciler.enqueue.args).to.deep.equal([['fluxweb_shop'], ['fluxjobs_shop']]);
      expect(report.callCount).to.equal(2);
    });

    ['paused', 'restarting'].forEach((state) => {
      it(`stops one that is ${state}: it has its mounts`, async () => {
        containers = [container('fluxweb_shop', state)];

        await sharedVolumes.stopContainersSharing('fluxdb_shop');

        sinon.assert.calledOnceWithExactly(docker.appDockerStop, 'fluxweb_shop');
      });
    });

    it('leaves one that is not running as it is', async () => {
      containers = [container('fluxweb_shop', 'exited'), container('fluxjobs_shop', 'created')];

      await sharedVolumes.stopContainersSharing('fluxdb_shop');

      sinon.assert.notCalled(docker.appDockerStop);
      sinon.assert.notCalled(reconciler.enqueue);
    });

    it('rejects naming the container that still runs, having stopped the others', async () => {
      containers = [container('fluxweb_shop'), container('fluxjobs_shop')];
      const stops = docker.appDockerStop.getCall.bind(docker.appDockerStop);
      const stop = async (name) => { containers.find((one) => one.Names[0] === `/${name}`).State = 'exited'; };
      docker.appDockerStop.callsFake(async (name) => {
        if (name === 'fluxweb_shop') throw new Error('stop timed out');
        await stop(name);
      });

      const outcome = await sharedVolumes.stopContainersSharing('fluxdb_shop').then(() => null, (error) => error);

      expect(outcome?.message).to.include('fluxweb_shop').and.not.include('fluxjobs_shop');
      expect(stops(1).args).to.deep.equal(['fluxjobs_shop']);
      expect(inspector.stopAppMonitoring.args, 'the one still running is still monitored').to.deep.equal([['jobs_shop', false]]);
      expect(reconciler.enqueue.args.flat(), 'both are looked at again').to.have.members(['fluxweb_shop', 'fluxjobs_shop']);
    });

    it('takes a container docker stopped after all as stopped, whatever the stop answered', async () => {
      containers = [container('fluxweb_shop')];
      docker.appDockerStop.callsFake(async () => {
        containers[0].State = 'exited';
        throw new Error('socket hang up');
      });

      await sharedVolumes.stopContainersSharing('fluxdb_shop');
    });

    it('rejects when docker cannot say what shares the volume', async () => {
      docker.containersSharingVolumeOf.rejects(new Error('docker does not answer'));

      const outcome = await sharedVolumes.stopContainersSharing('fluxdb_shop').then(() => null, (error) => error);

      expect(outcome?.message).to.equal('docker does not answer');
    });
  });

  describe('recheckContainersSharing', () => {
    it('has the reconciler look at every container that shares the volume, running or not', async () => {
      containers = [container('fluxweb_shop', 'exited'), container('fluxjobs_shop')];

      await sharedVolumes.recheckContainersSharing('fluxdb_shop');

      expect(reconciler.enqueue.args).to.deep.equal([['fluxweb_shop'], ['fluxjobs_shop']]);
      sinon.assert.notCalled(docker.appDockerStop);
    });

    it('does not fail the volume when docker cannot say', async () => {
      docker.containersSharingVolumeOf.rejects(new Error('docker does not answer'));

      await sharedVolumes.recheckContainersSharing('fluxdb_shop');

      sinon.assert.notCalled(reconciler.enqueue);
    });
  });
});
