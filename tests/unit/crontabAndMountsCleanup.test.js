// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

// Create mocks for dependencies
const crontabMock = {
  load: sinon.stub(),
};

const logMock = {
  info: sinon.stub(),
  warn: sinon.stub(),
  error: sinon.stub(),
};

const dbHelperMock = {
  databaseConnection: sinon.stub(),
  findInDatabase: sinon.stub(),
};

const dockerServiceMock = {
  getAppIdentifier: sinon.stub(),
};

const volumeServiceMock = {
  ensureAppVolumeMounted: sinon.stub(),
  getComponentAppIdsFromVolumeFiles: sinon.stub(),
  isPathMounted: sinon.stub(),
};

const enterpriseHelperMock = {
  checkAndDecryptAppSpecs: sinon.stub(),
};

// The real classifier: the boot sweep and the reconciler classify a mount fault
// through this one function, so the mock borrows it rather than restating it.
const { classifyVolumeFault } = require('../../ZelBack/src/services/appTamperingDetectionService');
const appTamperingDetectionServiceMock = {
  recordEvent: sinon.stub(),
  classifyVolumeFault,
};

// Load module with mocked dependencies
const crontabAndMountsCleanup = proxyquire('../../ZelBack/src/services/appLifecycle/crontabAndMountsCleanup', {
  crontab: crontabMock,
  '../../lib/log': logMock,
  '../dbHelper': dbHelperMock,
  '../dockerService': dockerServiceMock,
  '../utils/volumeService': volumeServiceMock,
  '../utils/enterpriseHelper': enterpriseHelperMock,
  '../appTamperingDetectionService': appTamperingDetectionServiceMock,
});

describe('crontabAndMountsCleanup tests', () => {
  beforeEach(() => {
    // Reset only this file's own stubs (a global sinon.reset() would wipe stub
    // behaviour set up at module load by other test files in the same run)
    crontabMock.load.reset();
    logMock.info.reset();
    logMock.warn.reset();
    logMock.error.reset();
    dbHelperMock.databaseConnection.reset();
    dbHelperMock.findInDatabase.reset();
    dockerServiceMock.getAppIdentifier.reset();
    volumeServiceMock.ensureAppVolumeMounted.reset();
    volumeServiceMock.getComponentAppIdsFromVolumeFiles.reset();
    volumeServiceMock.isPathMounted.reset();
    enterpriseHelperMock.checkAndDecryptAppSpecs.reset();
    appTamperingDetectionServiceMock.recordEvent.reset();
    appTamperingDetectionServiceMock.recordEvent.resolves();
  });

  const stubInstalledApps = (apps) => {
    const mockDb = { db: sinon.stub().returns({}) };
    dbHelperMock.databaseConnection.returns(mockDb);
    dbHelperMock.findInDatabase.resolves(apps);
  };

  describe('getInstalledAppIds', () => {
    it('should return empty set when no apps installed', async () => {
      stubInstalledApps([]);

      const result = await crontabAndMountsCleanup.getInstalledAppIds();
      expect(result).to.be.instanceOf(Set);
      expect(result.size).to.equal(0);
    });

    it('should handle legacy apps (version <= 3)', async () => {
      stubInstalledApps([{ name: 'myapp', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('myapp').returns('fluxmyapp');

      const result = await crontabAndMountsCleanup.getInstalledAppIds();
      expect(result.has('fluxmyapp')).to.be.true;
      expect(result.size).to.equal(1);
    });

    it('should handle newer apps with compose (version > 3)', async () => {
      stubInstalledApps([
        {
          name: 'wordpress123',
          version: 4,
          compose: [
            { name: 'wp' },
            { name: 'mysql' },
            { name: 'operator' },
          ],
        },
      ]);
      dockerServiceMock.getAppIdentifier.withArgs('wp_wordpress123').returns('fluxwp_wordpress123');
      dockerServiceMock.getAppIdentifier.withArgs('mysql_wordpress123').returns('fluxmysql_wordpress123');
      dockerServiceMock.getAppIdentifier.withArgs('operator_wordpress123').returns('fluxoperator_wordpress123');

      const result = await crontabAndMountsCleanup.getInstalledAppIds();
      expect(result.has('fluxwp_wordpress123')).to.be.true;
      expect(result.has('fluxmysql_wordpress123')).to.be.true;
      expect(result.has('fluxoperator_wordpress123')).to.be.true;
      expect(result.size).to.equal(3);
    });

    it('should throw on database errors instead of reporting an empty install set', async () => {
      // an empty set means "nothing installed" to callers; a failed
      // enumeration must never masquerade as that
      dbHelperMock.databaseConnection.throws(new Error('DB connection failed'));

      let thrown = null;
      try {
        await crontabAndMountsCleanup.getInstalledAppIds();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).to.be.an('error');
      expect(thrown.message).to.include('DB connection failed');
    });

    it('should handle null response from database', async () => {
      stubInstalledApps(null);

      const result = await crontabAndMountsCleanup.getInstalledAppIds();
      expect(result.size).to.equal(0);
    });

    it('should decrypt enterprise apps (compose stored empty) to enumerate components', async () => {
      // enterprise specs are stored locally with compose: [] - the incident
      // regression treated them as "not installed" and ate their crontab entries
      const enterpriseApp = {
        name: 'hermesagent123', version: 8, compose: [], enterprise: 'encryptedblob',
      };
      stubInstalledApps([enterpriseApp]);
      enterpriseHelperMock.checkAndDecryptAppSpecs.resolves({
        ...enterpriseApp, compose: [{ name: 'hermes' }],
      });
      dockerServiceMock.getAppIdentifier.withArgs('hermes_hermesagent123').returns('fluxhermes_hermesagent123');

      const result = await crontabAndMountsCleanup.getInstalledAppIds();

      expect(enterpriseHelperMock.checkAndDecryptAppSpecs.calledWith(enterpriseApp)).to.be.true;
      expect(result.has('fluxhermes_hermesagent123')).to.be.true;
      expect(result.size).to.equal(1);
    });

    it('should derive enterprise components from volume images when decryption fails', async () => {
      stubInstalledApps([{
        name: 'hermesagent123', version: 8, compose: [], enterprise: 'encryptedblob',
      }]);
      enterpriseHelperMock.checkAndDecryptAppSpecs.rejects(new Error('fluxbenchd unavailable'));
      volumeServiceMock.getComponentAppIdsFromVolumeFiles.withArgs('hermesagent123').resolves({ appIds: ['fluxhermes_hermesagent123'], conclusive: true });

      const result = await crontabAndMountsCleanup.getInstalledAppIds();

      expect(result.has('fluxhermes_hermesagent123')).to.be.true;
      expect(logMock.warn.called).to.be.true;
    });

    it('should derive enterprise components from volume images when decryption yields no compose', async () => {
      stubInstalledApps([{
        name: 'hermesagent123', version: 8, compose: [], enterprise: 'encryptedblob',
      }]);
      enterpriseHelperMock.checkAndDecryptAppSpecs.resolvesArg(0);
      volumeServiceMock.getComponentAppIdsFromVolumeFiles.withArgs('hermesagent123').resolves({ appIds: ['fluxhermes_hermesagent123'], conclusive: true });

      const result = await crontabAndMountsCleanup.getInstalledAppIds();

      expect(result.has('fluxhermes_hermesagent123')).to.be.true;
    });

    // The boot pass is the only thing that mounts volumes before the
    // reconciler reaches them, so one app whose components cannot be fully
    // enumerated must not cost every other app on the node its mount.
    it('keeps the other apps when one app\'s components cannot be fully enumerated', async () => {
      stubInstalledApps([
        { name: 'wordpress123', version: 4, compose: [{ name: 'wp' }] },
        { name: 'hermesagent123', version: 8, compose: [], enterprise: 'encryptedblob' },
      ]);
      dockerServiceMock.getAppIdentifier.withArgs('wp_wordpress123').returns('fluxwp_wordpress123');
      enterpriseHelperMock.checkAndDecryptAppSpecs.rejects(new Error('fluxbenchd unavailable'));
      volumeServiceMock.getComponentAppIdsFromVolumeFiles.withArgs('hermesagent123')
        .resolves({ appIds: ['fluxhermes_hermesagent123'], conclusive: false });

      const result = await crontabAndMountsCleanup.getInstalledAppIds();

      expect(result.has('fluxwp_wordpress123')).to.be.true;
      expect(result.has('fluxhermes_hermesagent123')).to.be.true;
      // and it is not passed over in silence
      expect(logMock.error.called).to.be.true;
    });

    it('should not attempt decryption for apps with plaintext compose', async () => {
      stubInstalledApps([{ name: 'wordpress123', version: 4, compose: [{ name: 'wp' }] }]);
      dockerServiceMock.getAppIdentifier.withArgs('wp_wordpress123').returns('fluxwp_wordpress123');

      await crontabAndMountsCleanup.getInstalledAppIds();

      expect(enterpriseHelperMock.checkAndDecryptAppSpecs.called).to.be.false;
    });
  });

  describe('extractMountPoint', () => {
    it('should extract the mountpoint from a plain mount command', () => {
      expect(crontabAndMountsCleanup.extractMountPoint('sudo mount -o loop /dat/fluxwpFLUXFSVOL /dat/var/lib/fluxos/flux-apps/fluxwp')).to.equal('/dat/var/lib/fluxos/flux-apps/fluxwp');
    });

    it('should extract the mountpoint from a wait-logic command', () => {
      expect(crontabAndMountsCleanup.extractMountPoint('while [ ! -f /dat/fluxwpFLUXFSVOL ]; do sleep 5; done && sudo mount -o loop /dat/fluxwpFLUXFSVOL /mnt/wp')).to.equal('/mnt/wp');
    });

    it('should return null for unparseable commands', () => {
      expect(crontabAndMountsCleanup.extractMountPoint('sudo apt update')).to.be.null;
    });
  });

  describe('isVolumeMountJob', () => {
    it('should match a plain mount command', () => {
      expect(crontabAndMountsCleanup.isVolumeMountJob('sudo mount -o loop /dat/fluxwpFLUXFSVOL /mount/point')).to.be.true;
    });

    it('should match a mount command with wait logic', () => {
      expect(crontabAndMountsCleanup.isVolumeMountJob('while [ ! -f /dat/fluxwpFLUXFSVOL ]; do sleep 5; done && sudo mount -o loop /dat/fluxwpFLUXFSVOL /mount/point')).to.be.true;
    });

    it('should not match unrelated commands', () => {
      expect(crontabAndMountsCleanup.isVolumeMountJob('sudo apt update')).to.be.false;
    });

    it('should not match loop mounts of non-FLUXFSVOL files', () => {
      expect(crontabAndMountsCleanup.isVolumeMountJob('sudo mount -o loop /dat/somefile /mount/point')).to.be.false;
    });
  });

  describe('ensureInstalledAppVolumesMounted', () => {
    it('should mount every installed app volume derived from the DB', async () => {
      stubInstalledApps([
        { name: 'app1', version: 3 },
        { name: 'wordpress123', version: 4, compose: [{ name: 'wp' }] },
      ]);
      dockerServiceMock.getAppIdentifier.withArgs('app1').returns('fluxapp1');
      dockerServiceMock.getAppIdentifier.withArgs('wp_wordpress123').returns('fluxwp_wordpress123');
      volumeServiceMock.ensureAppVolumeMounted.withArgs('fluxapp1').resolves({ mounted: true, alreadyMounted: false });
      volumeServiceMock.ensureAppVolumeMounted.withArgs('fluxwp_wordpress123').resolves({ mounted: true, alreadyMounted: true });

      const result = await crontabAndMountsCleanup.ensureInstalledAppVolumesMounted();

      expect(result.mounted).to.deep.equal(['fluxapp1']);
      expect(result.alreadyMounted).to.deep.equal(['fluxwp_wordpress123']);
      expect(result.failed).to.have.lengthOf(0);
    });

    // Boot removes every app at its deadline, and a check lasts as long as its volume is large.
    it('waits for no check of a volume, and mounts the volumes after it', async () => {
      stubInstalledApps([{ name: 'app1', version: 3 }, { name: 'app2', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('app1').returns('fluxapp1');
      dockerServiceMock.getAppIdentifier.withArgs('app2').returns('fluxapp2');
      volumeServiceMock.ensureAppVolumeMounted.withArgs('fluxapp1', { awaitCheck: false }).resolves({ mounted: false, reason: 'volume_checking' });
      volumeServiceMock.ensureAppVolumeMounted.withArgs('fluxapp2', { awaitCheck: false }).resolves({ mounted: true, alreadyMounted: false });

      const result = await crontabAndMountsCleanup.ensureInstalledAppVolumesMounted();

      expect(result).to.deep.equal({
        mounted: ['fluxapp2'], alreadyMounted: [], checking: ['fluxapp1'], failed: [],
      });
      sinon.assert.notCalled(appTamperingDetectionServiceMock.recordEvent);
    });

    // One fact, one name, whichever of the two found it: the reconciler calls a
    // missing image `volume_missing`, and a boot that calls the same thing
    // something else scores it twice and splits every fleet query in half.
    it('records an image found somewhere other than where it was recorded', async () => {
      stubInstalledApps([{ name: 'app1', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('app1').returns('fluxapp1');
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: true, alreadyMounted: false, imageMoved: true });

      await crontabAndMountsCleanup.ensureInstalledAppVolumesMounted();

      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'volume_image_moved')).to.be.true;
    });

    it('records a missing image under the name the reconciler uses', async () => {
      stubInstalledApps([{ name: 'app1', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('app1').returns('fluxapp1');
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_file_missing' });

      const result = await crontabAndMountsCleanup.ensureInstalledAppVolumesMounted();

      expect(result.failed).to.deep.equal([{ appId: 'fluxapp1', reason: 'volume_file_missing' }]);
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'volume_missing')).to.be.true;
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'mount_vanished')).to.be.false;
    });

    it('records nothing for a volume FluxOS owes', async () => {
      stubInstalledApps([{ name: 'app1', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('app1').returns('fluxapp1');
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_owed' });

      const result = await crontabAndMountsCleanup.ensureInstalledAppVolumesMounted();

      expect(result.failed).to.deep.equal([{ appId: 'fluxapp1', reason: 'volume_owed' }]);
      sinon.assert.notCalled(appTamperingDetectionServiceMock.recordEvent);
    });

    it('records nothing for an image FluxOS deleted', async () => {
      stubInstalledApps([{ name: 'app1', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('app1').returns('fluxapp1');
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_removed_by_fluxos' });

      const result = await crontabAndMountsCleanup.ensureInstalledAppVolumesMounted();

      expect(result.failed).to.deep.equal([{ appId: 'fluxapp1', reason: 'volume_removed_by_fluxos' }]);
      sinon.assert.notCalled(appTamperingDetectionServiceMock.recordEvent);
    });

    // `mount_vanished` keeps the meaning its other producer gives it, so a
    // reason that is about the mount point rather than the image still lands
    // there and nothing else does.
    it('keeps mount_vanished for a fault about the mount point', async () => {
      stubInstalledApps([{ name: 'app1', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('app1').returns('fluxapp1');
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'mount_point_not_a_directory' });

      await crontabAndMountsCleanup.ensureInstalledAppVolumesMounted();

      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'mount_vanished')).to.be.true;
    });

    // A disk coming up read-only is what startup catches, and the score these
    // events feed is meant to weigh operator interference. The failure is
    // still reported; it just does not accuse anyone.
    it('records a host fault as one, not as something the operator did', async () => {
      stubInstalledApps([{ name: 'app1', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('app1').returns('fluxapp1');
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'host_filesystem_readonly' });

      const result = await crontabAndMountsCleanup.ensureInstalledAppVolumesMounted();

      expect(result.failed).to.deep.equal([{ appId: 'fluxapp1', reason: 'host_filesystem_readonly' }]);
      // recorded, so the population is countable, but as the zero-weighted
      // class - not as something the operator did
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'volume_host_fault')).to.be.true;
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'mount_vanished')).to.be.false;
    });

    // The reason that says an operator replaced the image is the one that must
    // record, and the two that say the host could not mount are the ones that
    // must not. All three are new, so all three are pinned.
    it('records a tampering event when the image is not the one this node made', async () => {
      stubInstalledApps([{ name: 'app1', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('app1').returns('fluxapp1');
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_image_unrecognised' });

      const result = await crontabAndMountsCleanup.ensureInstalledAppVolumesMounted();

      expect(result.failed).to.deep.equal([{ appId: 'fluxapp1', reason: 'volume_image_unrecognised' }]);
      // named for what it is, and under the same name the reconciler uses
      // mid-run, so one app's fault reads the same whichever found it
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'volume_image_unrecognised')).to.be.true;
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'mount_vanished')).to.be.false;
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'volume_host_fault')).to.be.false;
    });

    it('records a missing loop device as a host fault', async () => {
      stubInstalledApps([{ name: 'app1', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('app1').returns('fluxapp1');
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'loop_unavailable' });

      const result = await crontabAndMountsCleanup.ensureInstalledAppVolumesMounted();

      expect(result.failed).to.deep.equal([{ appId: 'fluxapp1', reason: 'loop_unavailable' }]);
      // recorded, so the population is countable, but as the zero-weighted
      // class - not as something the operator did
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'volume_host_fault')).to.be.true;
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'mount_vanished')).to.be.false;
    });

    it('records a record this node could not read as a host fault', async () => {
      stubInstalledApps([{ name: 'app1', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('app1').returns('fluxapp1');
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'record_unreadable' });

      const result = await crontabAndMountsCleanup.ensureInstalledAppVolumesMounted();

      expect(result.failed).to.deep.equal([{ appId: 'fluxapp1', reason: 'record_unreadable' }]);
      // a database this node could not read is this node's problem, not the
      // operator's - recorded so it is countable, weighing nothing
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'volume_host_fault')).to.be.true;
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'mount_vanished')).to.be.false;
    });

    it('records a host refusal over a mountable image as a host fault', async () => {
      stubInstalledApps([{ name: 'app1', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('app1').returns('fluxapp1');
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'mount_host_refused: no free loop device' });

      const result = await crontabAndMountsCleanup.ensureInstalledAppVolumesMounted();

      expect(result.failed).to.deep.equal([{ appId: 'fluxapp1', reason: 'mount_host_refused: no free loop device' }]);
      // recorded, so the population is countable, but as the zero-weighted
      // class - not as something the operator did
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'volume_host_fault')).to.be.true;
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'mount_vanished')).to.be.false;
    });

    it('records the unreadable mount table as a host fault', async () => {
      stubInstalledApps([{ name: 'app1', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('app1').returns('fluxapp1');
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'mount_table_unreadable' });

      const result = await crontabAndMountsCleanup.ensureInstalledAppVolumesMounted();

      expect(result.failed).to.deep.equal([{ appId: 'fluxapp1', reason: 'mount_table_unreadable' }]);
      // recorded, so the population is countable, but as the zero-weighted
      // class - not as something the operator did
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'volume_host_fault')).to.be.true;
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'mount_vanished')).to.be.false;
    });

    it('records a mountpoint that cannot be made as a host fault', async () => {
      stubInstalledApps([{ name: 'app1', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('app1').returns('fluxapp1');
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'mount_point_unavailable: EACCES' });

      const result = await crontabAndMountsCleanup.ensureInstalledAppVolumesMounted();

      expect(result.failed).to.deep.equal([{ appId: 'fluxapp1', reason: 'mount_point_unavailable: EACCES' }]);
      // recorded, so the population is countable, but as the zero-weighted
      // class - not as something the operator did
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'volume_host_fault')).to.be.true;
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'mount_vanished')).to.be.false;
    });

    // An image written over with anything that is not a filesystem is still on
    // disk, so it is never reported missing - the mount is where it shows up,
    // and this sweep is the only thing that records it.
    it('records a tampering event when the image will no longer mount', async () => {
      stubInstalledApps([{ name: 'app1', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('app1').returns('fluxapp1');
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'mount_failed: wrong fs type, bad superblock' });

      const result = await crontabAndMountsCleanup.ensureInstalledAppVolumesMounted();

      expect(result.failed).to.deep.equal([{ appId: 'fluxapp1', reason: 'mount_failed: wrong fs type, bad superblock' }]);
      // an image that holds no filesystem at all has been written over, the
      // same fact as one that mounts and is not this node's - and the
      // reconciler records it under this name mid-run
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'volume_image_unrecognised')).to.be.true;
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'mount_vanished')).to.be.false;
    });

    // An install that died before formatting its volume is unfinished node work,
    // not an image an owner overwrote: recorded at no weight, never scored.
    it('records an incomplete install as a host fault, not as an overwritten image', async () => {
      stubInstalledApps([{ name: 'app1', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('app1').returns('fluxapp1');
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: false, reason: 'volume_incomplete_install: bad superblock' });

      const result = await crontabAndMountsCleanup.ensureInstalledAppVolumesMounted();

      expect(result.failed).to.deep.equal([{ appId: 'fluxapp1', reason: 'volume_incomplete_install: bad superblock' }]);
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'volume_host_fault')).to.be.true;
      expect(appTamperingDetectionServiceMock.recordEvent.calledWith('fluxapp1', 'volume_image_unrecognised')).to.be.false;
    });
  });

  describe('removeLegacyMountCrontabEntries', () => {
    let mockCrontab;
    let mockJobs;

    const makeJob = (command, comment) => ({
      isValid: () => true,
      command: () => command,
      comment: () => comment,
    });

    beforeEach(() => {
      mockJobs = [];
      mockCrontab = {
        jobs: () => mockJobs,
        remove: sinon.stub(),
        save: sinon.stub(),
      };
      crontabMock.load.callsFake((callback) => callback(null, mockCrontab));
      volumeServiceMock.isPathMounted.resolves(true);
    });

    it('should remove every mounted FLUXFSVOL entry, installed or not', async () => {
      const plainJob = makeJob('sudo mount -o loop /dat/fluxapp1FLUXFSVOL /mount/app1', 'fluxapp1');
      const waitJob = makeJob('while [ ! -f /dat/fluxapp2FLUXFSVOL ]; do sleep 5; done && sudo mount -o loop /dat/fluxapp2FLUXFSVOL /mount/app2', 'fluxapp2');
      mockJobs = [plainJob, waitJob];

      const result = await crontabAndMountsCleanup.removeLegacyMountCrontabEntries();

      expect(volumeServiceMock.isPathMounted.calledWith('/mount/app1')).to.be.true;
      expect(volumeServiceMock.isPathMounted.calledWith('/mount/app2')).to.be.true;
      expect(mockCrontab.remove.calledWith(plainJob)).to.be.true;
      expect(mockCrontab.remove.calledWith(waitJob)).to.be.true;
      expect(result.removed).to.deep.equal(['fluxapp1', 'fluxapp2']);
      expect(mockCrontab.save.called).to.be.true;
    });

    it('should keep entries whose volume is not currently mounted', async () => {
      // the entry is only superseded once the FluxOS-owned mount demonstrably
      // works; until then it is the remaining safety net for the next boot
      const job = makeJob('sudo mount -o loop /dat/fluxapp1FLUXFSVOL /mount/app1', 'fluxapp1');
      mockJobs = [job];
      volumeServiceMock.isPathMounted.withArgs('/mount/app1').resolves(false);

      const result = await crontabAndMountsCleanup.removeLegacyMountCrontabEntries();

      expect(mockCrontab.remove.called).to.be.false;
      expect(mockCrontab.save.called).to.be.false;
      expect(result.kept).to.deep.equal(['fluxapp1']);
      expect(result.removed).to.have.lengthOf(0);
    });

    it('should keep entries whose mountpoint cannot be parsed', async () => {
      const job = makeJob('mount -o loop somethingFLUXFSVOL', 'fluxweird');
      mockJobs = [job];

      const result = await crontabAndMountsCleanup.removeLegacyMountCrontabEntries();

      expect(mockCrontab.remove.called).to.be.false;
      expect(result.kept).to.deep.equal(['fluxweird']);
    });

    it('should leave non-mount jobs untouched and not save', async () => {
      mockJobs = [makeJob('sudo apt update', 'system-update')];

      const result = await crontabAndMountsCleanup.removeLegacyMountCrontabEntries();

      expect(mockCrontab.remove.called).to.be.false;
      expect(mockCrontab.save.called).to.be.false;
      expect(result.removed).to.have.lengthOf(0);
    });

    it('should handle crontab load errors without throwing', async () => {
      crontabMock.load.callsFake((callback) => callback(new Error('Crontab load failed')));

      const result = await crontabAndMountsCleanup.removeLegacyMountCrontabEntries();

      expect(result.removed).to.have.lengthOf(0);
      expect(logMock.warn.called).to.be.true;
    });

    it('should report a save failure as an error', async () => {
      mockJobs = [makeJob('sudo mount -o loop /dat/fluxapp1FLUXFSVOL /mount/app1', 'fluxapp1')];
      mockCrontab.save.throws(new Error('crontab: permission denied'));

      const result = await crontabAndMountsCleanup.removeLegacyMountCrontabEntries();

      expect(result.errors).to.have.lengthOf(1);
      expect(result.errors[0].error).to.include('permission denied');
    });
  });

  describe('cleanupCrontabAndMounts', () => {
    let mockCrontab;
    let mockJobs;

    beforeEach(() => {
      mockJobs = [];
      mockCrontab = {
        jobs: () => mockJobs,
        remove: sinon.stub(),
        save: sinon.stub(),
      };
      crontabMock.load.callsFake((callback) => callback(null, mockCrontab));
      volumeServiceMock.isPathMounted.resolves(true);
    });

    it('should abort without touching the crontab when the install set cannot be enumerated', async () => {
      // a failed enumeration must not cascade into destructive crontab edits -
      // that is precisely how remount entries kept vanishing in production
      dbHelperMock.databaseConnection.throws(new Error('DB connection failed'));
      mockJobs = [{
        isValid: () => true,
        command: () => 'sudo mount -o loop /dat/fluxmyappFLUXFSVOL /mount/point',
        comment: () => 'fluxmyapp',
      }];

      const result = await crontabAndMountsCleanup.cleanupCrontabAndMounts();

      expect(mockCrontab.remove.called).to.be.false;
      expect(mockCrontab.save.called).to.be.false;
      expect(result.crontab.removed).to.have.lengthOf(0);
      expect(result.mounts.mounted).to.have.lengthOf(0);
      expect(logMock.error.called).to.be.true;
    });

    it('should mount an enterprise app volume via disk-derived components when decryption fails', async () => {
      stubInstalledApps([{
        name: 'hermesagent123', version: 8, compose: [], enterprise: 'encryptedblob',
      }]);
      enterpriseHelperMock.checkAndDecryptAppSpecs.rejects(new Error('fluxbenchd unavailable'));
      volumeServiceMock.getComponentAppIdsFromVolumeFiles.withArgs('hermesagent123').resolves({ appIds: ['fluxhermes_hermesagent123'], conclusive: true });
      volumeServiceMock.ensureAppVolumeMounted.withArgs('fluxhermes_hermesagent123').resolves({ mounted: true, alreadyMounted: false });

      const result = await crontabAndMountsCleanup.cleanupCrontabAndMounts();

      expect(result.mounts.mounted).to.include('fluxhermes_hermesagent123');
      expect(result.mounts.failed).to.have.lengthOf(0);
    });

    it('should mount installed app volumes even when the crontab is empty', async () => {
      // the incident regression: the old implementation derived mounts from
      // crontab entries, so a silently emptied crontab meant nothing was ever
      // remounted after a reboot
      stubInstalledApps([{ name: 'myapp', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('myapp').returns('fluxmyapp');
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: true, alreadyMounted: false });
      mockJobs = [];

      const result = await crontabAndMountsCleanup.cleanupCrontabAndMounts();

      expect(volumeServiceMock.ensureAppVolumeMounted.calledWith('fluxmyapp')).to.be.true;
      expect(result.mounts.mounted).to.include('fluxmyapp');
    });

    it('should mount volumes even when the crontab cannot be loaded at all', async () => {
      stubInstalledApps([{ name: 'myapp', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('myapp').returns('fluxmyapp');
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: true, alreadyMounted: false });
      crontabMock.load.callsFake((callback) => callback(new Error('Crontab load failed')));

      const result = await crontabAndMountsCleanup.cleanupCrontabAndMounts();

      expect(result.mounts.mounted).to.include('fluxmyapp');
      expect(result.crontab.removed).to.have.lengthOf(0);
    });

    it('should remove legacy mount entries of installed apps too', async () => {
      stubInstalledApps([{ name: 'myapp', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('myapp').returns('fluxmyapp');
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: true, alreadyMounted: true });
      const legacyJob = {
        isValid: () => true,
        command: () => 'while [ ! -f /dat/fluxmyappFLUXFSVOL ]; do sleep 5; done && sudo mount -o loop /dat/fluxmyappFLUXFSVOL /mount/point',
        comment: () => 'fluxmyapp',
      };
      mockJobs = [legacyJob];

      const result = await crontabAndMountsCleanup.cleanupCrontabAndMounts();

      expect(mockCrontab.remove.calledWith(legacyJob)).to.be.true;
      expect(result.crontab.removed).to.include('fluxmyapp');
      expect(result.mounts.alreadyMounted).to.include('fluxmyapp');
    });

    it('should never remove an app because of crontab state', async () => {
      // the old implementation force-removed apps when a crontab rewrite
      // failed; the new one must take no app-lifecycle action at all
      stubInstalledApps([{ name: 'myapp', version: 3 }]);
      dockerServiceMock.getAppIdentifier.withArgs('myapp').returns('fluxmyapp');
      volumeServiceMock.ensureAppVolumeMounted.resolves({ mounted: true, alreadyMounted: true });
      mockJobs = [{
        isValid: () => true,
        command: () => 'sudo mount -o loop /dat/fluxmyappFLUXFSVOL /mount/point',
        comment: () => 'fluxmyapp',
      }];
      mockCrontab.save.throws(new Error('crontab: permission denied'));

      const result = await crontabAndMountsCleanup.cleanupCrontabAndMounts();

      expect(result.crontab.errors).to.have.lengthOf(1);
      expect(result.mounts.failed).to.have.lengthOf(0);
    });
  });
});
