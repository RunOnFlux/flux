const { expect } = require('chai');
const sinon = require('sinon');
const apicache = require('apicache');

const { REGISTRY_CACHE_GROUP, registryOperation, registryWritten } = require('../../ZelBack/src/services/utils/registryCache');

describe('the cached registry answers', () => {
  let clear;

  beforeEach(() => {
    clear = sinon.stub(apicache, 'clear');
  });

  afterEach(() => {
    sinon.restore();
  });

  it('are emptied once when an operation that wrote many times ends, and not before', async () => {
    await registryOperation(async () => {
      for (let i = 0; i < 50; i += 1) registryWritten();
      sinon.assert.notCalled(clear);
    });

    sinon.assert.calledOnceWithExactly(clear, REGISTRY_CACHE_GROUP);
  });

  it('are left alone by an operation that wrote nothing', async () => {
    await registryOperation(async () => 'read only');

    sinon.assert.notCalled(clear);
  });

  it('are emptied once for an operation run inside another, when the outer one ends', async () => {
    await registryOperation(async () => {
      registryWritten();
      await registryOperation(async () => { registryWritten(); });
      sinon.assert.notCalled(clear);
    });

    sinon.assert.calledOnce(clear);
  });

  it('are emptied by an operation that wrote and then failed', async () => {
    const failed = await registryOperation(async () => {
      registryWritten();
      throw new Error('write failed');
    }).catch((error) => error);

    expect(failed.message).to.equal('write failed');
    sinon.assert.calledOnce(clear);
  });

  it('are emptied at once by a write made outside any operation', () => {
    registryWritten();

    sinon.assert.calledOnceWithExactly(clear, REGISTRY_CACHE_GROUP);
  });

  it('are emptied at once by a write made after its operation ended', async () => {
    let late;
    await registryOperation(async () => {
      late = new Promise((resolve) => { setImmediate(() => { registryWritten(); resolve(); }); });
    });
    sinon.assert.notCalled(clear);

    await late;

    sinon.assert.calledOnce(clear);
  });

  it('are emptied by each of two operations running side by side', async () => {
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const first = registryOperation(async () => { registryWritten(); await held; });
    await registryOperation(async () => { registryWritten(); });
    sinon.assert.calledOnce(clear);

    release();
    await first;

    sinon.assert.calledTwice(clear);
  });
});
