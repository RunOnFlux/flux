const { expect } = require('chai');
const sinon = require('sinon');
const apicache = require('apicache');

const { withRegistryWrite } = require('../../ZelBack/src/services/appDatabase/registryWriteLock');
const { REGISTRY_CACHE_GROUP } = require('../../ZelBack/src/services/utils/registryCache');

describe('a registry write', () => {
  let clear;

  beforeEach(() => {
    clear = sinon.stub(apicache, 'clear');
  });

  afterEach(() => {
    sinon.restore();
  });

  it('empties the cached registry answers once as it ends', async () => {
    expect(await withRegistryWrite(async () => 'written')).to.equal('written');

    sinon.assert.calledOnceWithExactly(clear, REGISTRY_CACHE_GROUP);
  });

  it('empties them once when it fails part way', async () => {
    let failed = null;
    await withRegistryWrite(async () => { throw new Error('write failed'); }).catch((error) => { failed = error; });

    expect(failed?.message).to.equal('write failed');
    sinon.assert.calledOnceWithExactly(clear, REGISTRY_CACHE_GROUP);
  });

  it('empties them only after the write, never while it runs', async () => {
    await withRegistryWrite(async () => {
      sinon.assert.notCalled(clear);
    });

    sinon.assert.calledOnce(clear);
  });
});
