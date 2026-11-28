const { expect } = require('chai');

const certificateMemory = require('../../ZelBack/src/services/utils/certificateMemory');

describe('certificateMemory', () => {
  const NOW = 1_800_000_000_000;
  const NOW_S = NOW / 1000;
  const entry = (n, changes = {}) => ({
    cert: `cert-${n}`, from: `collateral-${n}`, nodeKey: `node-key-${n}`, runtimeKey: `runtime-key-${n}`, notAfter: NOW_S + 600, ...changes,
  });

  beforeEach(() => {
    certificateMemory.clear();
    certificateMemory.sizeFor(10);
  });

  after(() => certificateMemory.clear());

  it('recalls a certificate by its text, for the collateral and node key it was checked with', () => {
    certificateMemory.remember(entry(1), NOW);

    expect(certificateMemory.recall('cert-1', 'collateral-1', 'node-key-1')).to.deep.equal({ runtimeKey: 'runtime-key-1', notAfter: NOW_S + 600 });
    expect(certificateMemory.collateralOf('runtime-key-1')).to.equal('collateral-1');
  });

  it('recalls nothing for another collateral, or once the list shows another node key', () => {
    certificateMemory.remember(entry(1), NOW);

    expect(certificateMemory.recall('cert-1', 'collateral-2', 'node-key-1')).to.equal(null);
    expect(certificateMemory.recall('cert-1', 'collateral-1', 'node-key-2')).to.equal(null);
    expect(certificateMemory.recall('cert-2', 'collateral-1', 'node-key-1')).to.equal(null);
    expect(certificateMemory.collateralOf('runtime-key-2')).to.equal(null);
  });

  it('keeps a renewed certificate in place of the one before it', () => {
    certificateMemory.remember(entry(1), NOW);
    certificateMemory.remember(entry(1, { cert: 'cert-1-renewed', notAfter: NOW_S + 86_400 }), NOW);

    expect(certificateMemory.size()).to.equal(1);
    expect(certificateMemory.recall('cert-1', 'collateral-1', 'node-key-1')).to.equal(null);
    expect(certificateMemory.recall('cert-1-renewed', 'collateral-1', 'node-key-1').notAfter).to.equal(NOW_S + 86_400);
  });

  it('keeps no more than a little above the listed nodes while all are in their life', () => {
    certificateMemory.sizeFor(0);
    for (let n = 0; n < 150; n += 1) certificateMemory.remember(entry(n), NOW);

    expect(certificateMemory.size()).to.equal(100);
    expect(certificateMemory.recall('cert-149', 'collateral-149', 'node-key-149')).to.equal(null);
  });

  it('makes room by forgetting certificates past the time a broadcast under them is kept', () => {
    certificateMemory.sizeFor(0);
    for (let n = 0; n < 100; n += 1) certificateMemory.remember(entry(n, { notAfter: NOW_S - 1 }), NOW);
    expect(certificateMemory.size()).to.equal(100);

    const later = NOW + (certificateMemory.KEPT_AFTER_EXPIRY_S + 1) * 1000;
    certificateMemory.remember(entry(200, { notAfter: NOW_S + 86_400 }), later);

    expect(certificateMemory.size()).to.equal(1);
    expect(certificateMemory.collateralOf('runtime-key-0')).to.equal(null);
    expect(certificateMemory.collateralOf('runtime-key-200')).to.equal('collateral-200');
  });

  it('keeps an expired certificate while a broadcast under it is still kept, and not after', () => {
    certificateMemory.remember(entry(1, { notAfter: NOW_S - certificateMemory.KEPT_AFTER_EXPIRY_S }), NOW);
    certificateMemory.remember(entry(2, { notAfter: NOW_S - certificateMemory.KEPT_AFTER_EXPIRY_S - 1 }), NOW);

    expect(certificateMemory.recall('cert-1', 'collateral-1', 'node-key-1')).to.not.equal(null);
    expect(certificateMemory.recall('cert-2', 'collateral-2', 'node-key-2')).to.equal(null);
  });
});
