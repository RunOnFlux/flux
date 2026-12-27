const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

describe('sharedVolumes', () => {
  let containers;
  let docker;
  let inspector;
  let reconciler;
  let sharedVolumes;
  let state;

  const container = (name, State = 'running') => ({ Names: [`/${name}`], State });

  beforeEach(() => {
    containers = [];
    docker = {
      containersSharingVolumeOf: sinon.stub().callsFake(async () => containers.map((one) => ({ ...one }))),
      appDockerStop: sinon.stub().callsFake(async (name) => {
        containers.find((one) => one.Names[0] === `/${name}`).State = 'exited';
      }),
      getBaseAppName: (name) => name.replace(/^flux/, ''),
      getAppIdentifier: (name) => `flux${name}`,
    };
    state = { receiveOnlySyncthingAppsCache: new Map(), promotedFolderIds: null };
    inspector = { stopAppMonitoring: sinon.stub() };
    reconciler = { enqueue: sinon.stub() };
    sharedVolumes = proxyquire('../../ZelBack/src/services/appLifecycle/sharedVolumes', {
      '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      '../dockerService': docker,
      '../appManagement/appInspector': inspector,
      '../appMonitoring/appReconciler': reconciler,
      '../utils/globalState': state,
    });
  });

  describe('a volume that is catching up', () => {
    const app = (mode, web = '/tmp|0:/shared') => ({
      name: 'shop',
      compose: [{ name: 'db', containerData: `${mode}/data` }, { name: 'web', containerData: web }],
    });
    const waits = (spec) => sharedVolumes.volumesCatchingUp(spec, spec.compose[1]);

    ['r:', 'g:'].forEach((mode) => {
      it(`is one an ${mode} component has with nothing recorded of it, or a sync that has not finished`, () => {
        expect(waits(app(mode))).to.deep.equal(['fluxdb_shop']);

        state.receiveOnlySyncthingAppsCache.set('fluxdb_shop', { restarted: false, numberOfExecutions: 3 });
        expect(waits(app(mode))).to.deep.equal(['fluxdb_shop']);
      });

      it(`is not one an ${mode} component has whole here, or that its folder sends`, () => {
        state.receiveOnlySyncthingAppsCache.set('fluxdb_shop', { restarted: true });
        expect(waits(app(mode))).to.deep.equal([]);

        state.receiveOnlySyncthingAppsCache.set('fluxdb_shop', { restarted: false });
        state.promotedFolderIds = new Set(['fluxdb_shop']);
        expect(waits(app(mode))).to.deep.equal([]);
      });
    });

    ['c:0:conf:/conf', 'cf:0:app.ini:/etc/app.ini'].forEach((mount) => {
      it(`is waited for by a component that mounts it as ${mount}`, () => {
        expect(waits(app('r:', `/tmp|${mount}`))).to.deep.equal(['fluxdb_shop']);
      });
    });

    it('is waited for by no component that mounts nothing of it', () => {
      expect(waits(app('r:', '/tmp|m:logs:/logs'))).to.deep.equal([]);
    });

    ['', 's:'].forEach((mode) => {
      it(`is none of a component with ${mode || 'no sync flag'}`, () => {
        expect(waits(app(mode))).to.deep.equal([]);
      });
    });

    it('is not a component\'s own: what starts it waits for that', () => {
      const spec = { name: 'shop', compose: [{ name: 'db', containerData: 'r:/data' }] };

      expect(sharedVolumes.volumesCatchingUp(spec, spec.compose[0])).to.deep.equal([]);
      expect(sharedVolumes.volumeIsCatchingUp(spec.compose[0], 'fluxdb_shop')).to.equal(true);
    });

    it('is nothing for an app without components, or a specification that cannot be read', () => {
      expect(sharedVolumes.volumesCatchingUp({ name: 'shop', containerData: 'r:/data' }, { name: 'shop', containerData: 'r:/data' })).to.deep.equal([]);
      expect(sharedVolumes.volumesCatchingUp(null, { name: 'shop', containerData: '/data' })).to.deep.equal([]);
      expect(waits(app('r:', '/tmp|nonsense:::'))).to.deep.equal([]);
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
