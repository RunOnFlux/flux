// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const fs = require('fs');
const os = require('os');
const { expect } = require('chai');
const path = require('path');
const { resolvedPath } = require('../../ZelBack/src/services/utils/appConstants');

describe('appConstants tests', () => {
  let originalFluxOSPath;
  let originalFluxAppsFolder;
  let originalHome;
  let appConstants;

  beforeEach(() => {
    // Save original environment variables
    originalFluxOSPath = process.env.FLUXOS_PATH;
    originalFluxAppsFolder = process.env.FLUX_APPS_FOLDER;
    originalHome = process.env.HOME;

    // Clear module cache to reload with new env vars (but keep config loaded)
    delete require.cache[require.resolve('../../ZelBack/src/services/utils/appConstants')];
  });

  afterEach(() => {
    // Restore original environment variables
    if (originalFluxOSPath !== undefined) {
      process.env.FLUXOS_PATH = originalFluxOSPath;
    } else {
      delete process.env.FLUXOS_PATH;
    }
    if (originalFluxAppsFolder !== undefined) {
      process.env.FLUX_APPS_FOLDER = originalFluxAppsFolder;
    } else {
      delete process.env.FLUX_APPS_FOLDER;
    }
    if (originalHome !== undefined) {
      process.env.HOME = originalHome;
    } else {
      delete process.env.HOME;
    }

    // Clear module cache
    delete require.cache[require.resolve('../../ZelBack/src/services/utils/appConstants')];
  });

  describe('path configuration tests', () => {
    it('should use FLUXOS_PATH when set', () => {
      process.env.FLUXOS_PATH = '/custom/flux/path';
      process.env.HOME = '/home/user';

      // eslint-disable-next-line global-require
      appConstants = require('../../ZelBack/src/services/utils/appConstants');

      expect(appConstants.fluxDirPath).to.equal('/custom/flux/path');
    });

    it('should default to HOME/zelflux when FLUXOS_PATH not set', () => {
      delete process.env.FLUXOS_PATH;
      process.env.HOME = '/home/testuser';

      // eslint-disable-next-line global-require
      appConstants = require('../../ZelBack/src/services/utils/appConstants');

      expect(appConstants.fluxDirPath).to.equal('/home/testuser/zelflux');
    });

    it('should use FLUX_APPS_FOLDER when set', () => {
      process.env.FLUXOS_PATH = '/flux';
      process.env.FLUX_APPS_FOLDER = '/custom/apps/folder';

      // eslint-disable-next-line global-require
      appConstants = require('../../ZelBack/src/services/utils/appConstants');

      expect(appConstants.appsFolderPath).to.equal('/custom/apps/folder');
    });

    it('should default to fluxDirPath/ZelApps when FLUX_APPS_FOLDER not set', () => {
      process.env.FLUXOS_PATH = '/flux';
      delete process.env.FLUX_APPS_FOLDER;

      // eslint-disable-next-line global-require
      appConstants = require('../../ZelBack/src/services/utils/appConstants');

      expect(appConstants.appsFolderPath).to.equal('/flux/ZelApps');
    });

    it('should set appsFolder with trailing slash', () => {
      process.env.FLUXOS_PATH = '/flux';
      delete process.env.FLUX_APPS_FOLDER;

      // eslint-disable-next-line global-require
      appConstants = require('../../ZelBack/src/services/utils/appConstants');

      expect(appConstants.appsFolder).to.equal('/flux/ZelApps/');
      expect(appConstants.appsFolder).to.match(/\/$/);
    });

    it('should construct proper path hierarchy', () => {
      process.env.FLUXOS_PATH = '/opt/flux';
      delete process.env.FLUX_APPS_FOLDER;

      // eslint-disable-next-line global-require
      appConstants = require('../../ZelBack/src/services/utils/appConstants');

      expect(appConstants.fluxDirPath).to.equal('/opt/flux');
      expect(appConstants.appsFolderPath).to.equal('/opt/flux/ZelApps');
      expect(appConstants.appsFolder).to.equal('/opt/flux/ZelApps/');
    });
  });

  describe('the announce interval derived from the location expiry and the lapse margin', () => {
    // proxyquire rather than the loaded config, so the derivation is exercised
    // against the numbers the fleet and the harness actually run rather than
    // against one of them.
    const derive = (locationTtlS, lapseMarginS) => {
      // eslint-disable-next-line global-require
      const proxyquire = require('proxyquire');
      const real = require('config');

      return proxyquire('../../ZelBack/src/services/utils/appConstants', {
        config: { ...real, fluxapps: { ...real.fluxapps, locationTtlS, lapseMarginS } },
      }).ANNOUNCE_INTERVAL_MS;
    };

    it('gives production and the harness their intervals', () => {
      expect(derive(7500, 15), 'production: a 125 minute row, given up 15 s early').to.equal(3592000);
      expect(derive(63, 2), 'the harness: a 63 s row, given up 2 s early').to.equal(29000);
    });

    it('fits two announcements before the node gives its app up, with slack', () => {
      [[7500, 15], [63, 2], [300, 2], [86400, 15]].forEach(([ttl, margin]) => {
        const lapse = (ttl - margin) * 1000;
        const interval = derive(ttl, margin);

        expect(interval * 2, `two announcements do not fit before a ${ttl}s row's lapse`).to.be.below(lapse);
        // A node that misses one announcement renews the row with time to
        // spare, rather than exactly as it gives its app up.
        expect(lapse - interval * 2, `a ${ttl}s row leaves a missed announcement no slack`).to.be.at.least(lapse * 0.03);
      });
    });

    it('shortens as the margin grows, so the pair cannot drift', () => {
      expect(derive(7500, 60)).to.be.below(derive(7500, 15));
    });
  });

  describe('database collections tests', () => {
    beforeEach(() => {
      process.env.HOME = '/home/user';
      // eslint-disable-next-line global-require
      appConstants = require('../../ZelBack/src/services/utils/appConstants');
    });

    it('should expose daemon database collections', () => {
      expect(appConstants.scannedHeightCollection).to.exist;
      expect(appConstants.appsHashesCollection).to.exist;
      expect(typeof appConstants.scannedHeightCollection).to.equal('string');
      expect(typeof appConstants.appsHashesCollection).to.equal('string');
    });

    it('should expose local apps collections', () => {
      expect(appConstants.localAppsInformation).to.exist;
      expect(typeof appConstants.localAppsInformation).to.equal('string');
    });

    it('should expose global apps collections', () => {
      expect(appConstants.globalAppsMessages).to.exist;
      expect(appConstants.globalAppsInformation).to.exist;
      expect(appConstants.globalAppsTempMessages).to.exist;
      expect(appConstants.globalAppsLocations).to.exist;
      expect(appConstants.globalAppsInstallingLocations).to.exist;
      expect(appConstants.globalAppsInstallingErrorsLocations).to.exist;

      expect(typeof appConstants.globalAppsMessages).to.equal('string');
      expect(typeof appConstants.globalAppsInformation).to.equal('string');
      expect(typeof appConstants.globalAppsTempMessages).to.equal('string');
      expect(typeof appConstants.globalAppsLocations).to.equal('string');
      expect(typeof appConstants.globalAppsInstallingLocations).to.equal('string');
      expect(typeof appConstants.globalAppsInstallingErrorsLocations).to.equal('string');
    });
  });

  describe('supported architectures tests', () => {
    beforeEach(() => {
      process.env.HOME = '/home/user';
      // eslint-disable-next-line global-require
      appConstants = require('../../ZelBack/src/services/utils/appConstants');
    });

    it('should include amd64 architecture', () => {
      expect(appConstants.supportedArchitectures).to.include('amd64');
    });

    it('should include arm64 architecture', () => {
      expect(appConstants.supportedArchitectures).to.include('arm64');
    });

    it('should only include supported architectures', () => {
      expect(appConstants.supportedArchitectures).to.have.lengthOf(2);
      expect(appConstants.supportedArchitectures).to.deep.equal(['amd64', 'arm64']);
    });

    it('should be an array', () => {
      expect(appConstants.supportedArchitectures).to.be.an('array');
    });
  });

  describe('isArcane flag tests', () => {
    it('should be true when FLUXOS_PATH is set', () => {
      process.env.FLUXOS_PATH = '/arcane/path';
      // eslint-disable-next-line global-require
      appConstants = require('../../ZelBack/src/services/utils/appConstants');

      expect(appConstants.isArcane).to.be.true;
    });

    it('should be false when FLUXOS_PATH is not set', () => {
      delete process.env.FLUXOS_PATH;
      process.env.HOME = '/home/user';
      // eslint-disable-next-line global-require
      appConstants = require('../../ZelBack/src/services/utils/appConstants');

      expect(appConstants.isArcane).to.be.false;
    });

    it('should be false when FLUXOS_PATH is empty string', () => {
      process.env.FLUXOS_PATH = '';
      // eslint-disable-next-line global-require
      appConstants = require('../../ZelBack/src/services/utils/appConstants');

      expect(appConstants.isArcane).to.be.false;
    });

    it('should be true for any non-empty FLUXOS_PATH', () => {
      process.env.FLUXOS_PATH = 'x';
      // eslint-disable-next-line global-require
      appConstants = require('../../ZelBack/src/services/utils/appConstants');

      expect(appConstants.isArcane).to.be.true;
    });
  });

  describe('appsThatMightBeUsingOldGatewayIpAssignment tests', () => {
    beforeEach(() => {
      process.env.HOME = '/home/user';
      // eslint-disable-next-line global-require
      appConstants = require('../../ZelBack/src/services/utils/appConstants');
    });

    it('should be an array', () => {
      expect(appConstants.appsThatMightBeUsingOldGatewayIpAssignment).to.be.an('array');
    });

    it('should include known legacy apps', () => {
      const legacyApps = appConstants.appsThatMightBeUsingOldGatewayIpAssignment;
      expect(legacyApps).to.include('HNSDoH');
      expect(legacyApps).to.include('dane');
      expect(legacyApps).to.include('fdm');
      expect(legacyApps).to.include('Jetpack2');
    });

    it('should not be empty', () => {
      expect(appConstants.appsThatMightBeUsingOldGatewayIpAssignment.length).to.be.greaterThan(0);
    });

    it('should contain string values', () => {
      appConstants.appsThatMightBeUsingOldGatewayIpAssignment.forEach((appName) => {
        expect(appName).to.be.a('string');
        expect(appName.length).to.be.greaterThan(0);
      });
    });
  });

  describe('defaultNodeSpecs tests', () => {
    beforeEach(() => {
      process.env.HOME = '/home/user';
      // eslint-disable-next-line global-require
      appConstants = require('../../ZelBack/src/services/utils/appConstants');
    });

    it('should be an object', () => {
      expect(appConstants.defaultNodeSpecs).to.be.an('object');
    });

    it('should have cpuCores set to 0', () => {
      expect(appConstants.defaultNodeSpecs.cpuCores).to.equal(0);
    });

    it('should have ram set to 0', () => {
      expect(appConstants.defaultNodeSpecs.ram).to.equal(0);
    });

    it('should have ssdStorage set to 0', () => {
      expect(appConstants.defaultNodeSpecs.ssdStorage).to.equal(0);
    });

    it('should have exactly three properties', () => {
      const keys = Object.keys(appConstants.defaultNodeSpecs);
      expect(keys).to.have.lengthOf(3);
      expect(keys).to.include.members(['cpuCores', 'ram', 'ssdStorage']);
    });
  });


  describe('module exports tests', () => {
    beforeEach(() => {
      process.env.HOME = '/home/user';
      // eslint-disable-next-line global-require
      appConstants = require('../../ZelBack/src/services/utils/appConstants');
    });

    it('should export all path constants', () => {
      expect(appConstants).to.have.property('fluxDirPath');
      expect(appConstants).to.have.property('appsFolderPath');
      expect(appConstants).to.have.property('appsFolder');
    });

    it('should export all daemon database collections', () => {
      expect(appConstants).to.have.property('scannedHeightCollection');
      expect(appConstants).to.have.property('appsHashesCollection');
    });

    it('should export all local apps collections', () => {
      expect(appConstants).to.have.property('localAppsInformation');
    });

    it('should export all global apps collections', () => {
      expect(appConstants).to.have.property('globalAppsMessages');
      expect(appConstants).to.have.property('globalAppsInformation');
      expect(appConstants).to.have.property('globalAppsTempMessages');
      expect(appConstants).to.have.property('globalAppsLocations');
      expect(appConstants).to.have.property('globalAppsInstallingLocations');
      expect(appConstants).to.have.property('globalAppsInstallingErrorsLocations');
    });

    it('should export configuration constants', () => {
      expect(appConstants).to.have.property('supportedArchitectures');
      expect(appConstants).to.have.property('isArcane');
      expect(appConstants).to.have.property('appsThatMightBeUsingOldGatewayIpAssignment');
      expect(appConstants).to.have.property('defaultNodeSpecs');
    });
  });

  describe('integration scenarios', () => {
    it('should work with complex path configurations', () => {
      process.env.FLUXOS_PATH = '/mnt/data/flux/production';
      process.env.FLUX_APPS_FOLDER = '/srv/apps/flux';

      // eslint-disable-next-line global-require
      appConstants = require('../../ZelBack/src/services/utils/appConstants');

      expect(appConstants.fluxDirPath).to.equal('/mnt/data/flux/production');
      expect(appConstants.appsFolderPath).to.equal('/srv/apps/flux');
      expect(appConstants.appsFolder).to.equal('/srv/apps/flux/');
      expect(appConstants.isArcane).to.be.true;
    });

    it('should work in standard FluxOS environment', () => {
      delete process.env.FLUXOS_PATH;
      delete process.env.FLUX_APPS_FOLDER;
      process.env.HOME = '/srv/home/flux';

      // eslint-disable-next-line global-require
      appConstants = require('../../ZelBack/src/services/utils/appConstants');

      expect(appConstants.fluxDirPath).to.equal('/srv/home/flux/zelflux');
      expect(appConstants.appsFolderPath).to.equal('/srv/home/flux/zelflux/ZelApps');
      expect(appConstants.appsFolder).to.equal('/srv/home/flux/zelflux/ZelApps/');
      expect(appConstants.isArcane).to.be.false;
    });

    it('should work in Arcane OS environment', () => {
      process.env.FLUXOS_PATH = '/opt/arcane';
      delete process.env.FLUX_APPS_FOLDER;

      // eslint-disable-next-line global-require
      appConstants = require('../../ZelBack/src/services/utils/appConstants');

      expect(appConstants.fluxDirPath).to.equal('/opt/arcane');
      expect(appConstants.appsFolderPath).to.equal('/opt/arcane/ZelApps');
      expect(appConstants.appsFolder).to.equal('/opt/arcane/ZelApps/');
      expect(appConstants.isArcane).to.be.true;
    });
  });

  describe('record expiry is what production runs', () => {
    // These three stamp expireAt onto ephemeral records and are read from
    // config so the harness can compress them. Production's durations are
    // asserted here because config is the only thing standing between an edit
    // and every node keeping records for a different length of time - and
    // because these keys spent three months wired to nothing after the
    // collection-level TTL indexes they used to drive were dropped, at which
    // point installErrorTtlS still held the retired mechanism's 1 hour against
    // the 24 hours the code had been running.
    beforeEach(() => {
      // eslint-disable-next-line global-require
      appConstants = require('../../ZelBack/src/services/utils/appConstants');
    });

    it('keeps a running-app location record for 125 minutes', () => {
      expect(appConstants.RUNNING_EXPIRY_MS).to.equal(125 * 60 * 1000);
    });

    it('keeps an in-progress install record for 15 minutes', () => {
      expect(appConstants.INSTALLING_EXPIRY_MS).to.equal(15 * 60 * 1000);
    });

    it('keeps an install-error record for 24 hours', () => {
      expect(appConstants.INSTALLING_ERRORS_EXPIRY_MS).to.equal(24 * 60 * 60 * 1000);
    });

    it('expires an evicted record with the location record that named it', () => {
      expect(appConstants.EVICTED_EXPIRY_MS).to.equal(appConstants.RUNNING_EXPIRY_MS);
    });
  });

  describe('resolvedPath', () => {
    let root;

    beforeEach(() => {
      root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'resolved-path-')));
      fs.mkdirSync(path.join(root, 'real', 'ZelApps'), { recursive: true });
      fs.symlinkSync(path.join(root, 'real'), path.join(root, 'link'));
    });

    afterEach(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });

    it('resolves a symlinked ancestor to the real directory', () => {
      expect(resolvedPath(path.join(root, 'link', 'ZelApps'))).to.equal(path.join(root, 'real', 'ZelApps'));
    });

    it('keeps the part that does not exist yet below the resolved ancestor', () => {
      expect(resolvedPath(path.join(root, 'link', 'ZelApps', 'app1', 'data')))
        .to.equal(path.join(root, 'real', 'ZelApps', 'app1', 'data'));
    });

    it('leaves a path with no symlink in it as written', () => {
      expect(resolvedPath(path.join(root, 'real', 'ZelApps'))).to.equal(path.join(root, 'real', 'ZelApps'));
    });

    it('drops a trailing slash, as path.resolve does', () => {
      expect(resolvedPath(`${path.join(root, 'link', 'ZelApps')}/`)).to.equal(path.join(root, 'real', 'ZelApps'));
    });
  });
});
