// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const appsRuntimeState = require('../../ZelBack/src/services/appManagement/appsRuntimeState');
const mountCheckOwed = require('../../ZelBack/src/services/appMonitoring/mountCheckOwed');
const volumeService = require('../../ZelBack/src/services/utils/volumeService');
const { readCannotRunHere } = require('../../ZelBack/src/services/appLifecycle/runnableHere');

describe('runnableHere tests', () => {
  const app = {
    name: 'shop',
    version: 8,
    compose: [{ name: 'db', containerData: 'g:/d' }, { name: 'web', containerData: 'g:/w' }, { name: 'cache', containerData: '/c' }],
  };
  let faults;
  let owed;

  beforeEach(() => {
    faults = {};
    owed = [];
    sinon.stub(appsRuntimeState, 'failedRebuildIdentifiers').resolves([]);
    sinon.stub(volumeService, 'mountFault').callsFake((appId) => faults[appId] ?? null);
    sinon.stub(mountCheckOwed, 'isOwed').callsFake((appId) => owed.includes(appId));
  });

  afterEach(() => {
    sinon.restore();
  });

  const cannot = async (spec = app) => (await readCannotRunHere())(spec);

  it('finds nothing that stops an app whose components all can run', async () => {
    expect(await cannot()).to.deep.equal([]);
  });

  it('names each component that cannot run, synced or not, and why', async () => {
    appsRuntimeState.failedRebuildIdentifiers.resolves(['db_shop', 'web_other']);
    faults.fluxcache_shop = 'loop_unavailable';
    owed.push('fluxweb_shop');

    expect(await cannot()).to.deep.equal([
      { identifier: 'db_shop', reason: 'container_not_rebuilt' },
      { identifier: 'web_shop', reason: 'mount_check_owed' },
      { identifier: 'cache_shop', reason: 'loop_unavailable' },
    ]);
  });

  it('reads an app with one component by its own name', async () => {
    faults.fluxold = 'volume_checking';

    expect(await cannot({ name: 'old', version: 3, containerData: 'g:/d' })).to.deep.equal([{ identifier: 'old', reason: 'volume_checking' }]);
  });

  it('answers nothing while the failed rebuilds cannot be read', async () => {
    appsRuntimeState.failedRebuildIdentifiers.rejects(new Error('database unavailable'));

    const error = await readCannotRunHere().catch((e) => e);

    expect(error.message).to.equal('database unavailable');
  });
});
