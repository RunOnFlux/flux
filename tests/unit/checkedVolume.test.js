process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

describe('checkedVolume tests', () => {
  let recordEvent;
  let enqueue;
  let recover;
  let checkedVolume;

  beforeEach(() => {
    recordEvent = sinon.stub().resolves();
    enqueue = sinon.stub();
    recover = sinon.stub().resolves({ containers: 0, removed: 0 });
    checkedVolume = proxyquire('../../ZelBack/src/services/appLifecycle/checkedVolume', {
      '../../lib/log': { error: sinon.stub() },
      '../appTamperingDetectionService': { recordEvent },
      '../appMonitoring/appReconciler': { enqueue },
      '../appSystem/fileOperationRecovery': { recoverInterruptedFileOperations: recover },
    });
  });

  it('reclaims what file operations left on a volume that mounted, then has its component passed', async () => {
    await checkedVolume.settled('fluxdb_App', { mounted: true });

    sinon.assert.calledOnce(recover);
    sinon.assert.calledOnceWithExactly(enqueue, 'fluxdb_App');
    sinon.assert.callOrder(recover, enqueue);
    sinon.assert.notCalled(recordEvent);
  });

  it('has the component of a volume that did not mount passed, with nothing to reclaim', async () => {
    await checkedVolume.settled('fluxdb_App', { mounted: false, reason: 'volume_damaged' });

    sinon.assert.notCalled(recover);
    sinon.assert.calledOnceWithExactly(enqueue, 'fluxdb_App');
  });

  it('has the component passed when what was left could not be reclaimed', async () => {
    recover.rejects(new Error('docker does not answer'));

    await checkedVolume.settled('fluxdb_App', { mounted: true });

    sinon.assert.calledOnceWithExactly(enqueue, 'fluxdb_App');
  });

  it('records an image found somewhere other than where it was recorded', async () => {
    await checkedVolume.settled('fluxdb_App', { mounted: true, imageMoved: true });

    sinon.assert.calledOnceWithMatch(recordEvent, 'fluxdb_App', 'volume_image_moved');
  });
});
