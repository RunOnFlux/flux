const { expect } = require('chai');

const certificateMemory = require('../../ZelBack/src/services/utils/certificateMemory');

describe('certificateMemory', () => {
  const NOW = 1_800_000_000_000;
  const NOW_S = NOW / 1000;
  const entry = (n, changes = {}) => ({
    cert: `cert-${n}`, from: `collateral-${n}`, nodeKey: `node-key-${n}`, runtimeKey: `runtime-key-${n}`, notAfter: NOW_S + 600, ...changes,
  });
  const recalled = (n, cert = `cert-${n}`) => certificateMemory.recall(cert, `collateral-${n}`, `node-key-${n}`);

  beforeEach(() => {
    certificateMemory.clear();
    certificateMemory.sizeFor(10);
  });

  after(() => certificateMemory.clear());

  it('recalls a certificate for the collateral and node key it was checked with', () => {
    certificateMemory.remember(entry(1), NOW);

    expect(recalled(1)).to.deep.equal({ runtimeKey: 'runtime-key-1', notAfter: NOW_S + 600 });
    expect(certificateMemory.collateralOf('runtime-key-1')).to.equal('collateral-1');
  });

  it('recalls a certificate only on the chain it was checked on', () => {
    certificateMemory.remember(entry(1, { chainId: 'chain-a' }), NOW);

    expect(certificateMemory.recall('cert-1', 'collateral-1', 'node-key-1', 'chain-a')).to.deep.equal({ runtimeKey: 'runtime-key-1', notAfter: NOW_S + 600 });
    expect(certificateMemory.recall('cert-1', 'collateral-1', 'node-key-1', 'chain-b')).to.equal(null);
    expect(certificateMemory.recall('cert-1', 'collateral-1', 'node-key-1', null)).to.equal(null);
  });

  it('recalls nothing for another collateral, another certificate, or once the list shows another node key', () => {
    certificateMemory.remember(entry(1), NOW);

    expect(certificateMemory.recall('cert-1', 'collateral-2', 'node-key-1')).to.equal(null);
    expect(certificateMemory.recall('cert-1', 'collateral-1', 'node-key-2')).to.equal(null);
    expect(certificateMemory.recall('cert-2', 'collateral-1', 'node-key-1')).to.equal(null);
    expect(certificateMemory.collateralOf('runtime-key-2')).to.equal(null);
  });

  describe('one certificate for a collateral', () => {
    it('keeps a renewed certificate in place of the one before it', () => {
      certificateMemory.remember(entry(1), NOW);
      certificateMemory.remember(entry(1, { cert: 'cert-1-renewed', notAfter: NOW_S + 86_400 }), NOW);

      expect(certificateMemory.size()).to.equal(1);
      expect(recalled(1)).to.equal(null);
      expect(recalled(1, 'cert-1-renewed').notAfter).to.equal(NOW_S + 86_400);
    });

    it('keeps the certificate that lasts longer when an earlier one is seen again', () => {
      certificateMemory.remember(entry(1, { cert: 'cert-1-renewed', notAfter: NOW_S + 86_400 }), NOW);
      certificateMemory.remember(entry(1), NOW);

      expect(recalled(1, 'cert-1-renewed')).to.not.equal(null);
      expect(recalled(1)).to.equal(null);
    });

    it('keeps the certificate of a restarted FluxOS, and forgets the runtime key before it', () => {
      certificateMemory.remember(entry(1), NOW);
      certificateMemory.remember(entry(1, { cert: 'cert-1-restarted', runtimeKey: 'runtime-key-1b', notAfter: NOW_S + 700 }), NOW);

      expect(certificateMemory.collateralOf('runtime-key-1')).to.equal(null);
      expect(certificateMemory.collateralOf('runtime-key-1b')).to.equal('collateral-1');
    });

    it('keeps the certificate a new node key signed, though it expires sooner', () => {
      certificateMemory.remember(entry(1, { notAfter: NOW_S + 86_400 }), NOW);
      certificateMemory.remember(entry(1, { cert: 'cert-1-rebound', nodeKey: 'node-key-1b', notAfter: NOW_S + 600 }), NOW);

      expect(certificateMemory.recall('cert-1-rebound', 'collateral-1', 'node-key-1b')).to.not.equal(null);
    });

    // A node's own fluxd certifies any number of runtime keys for it.
    it('gives a node that sends under a thousand certificates one slot, and takes none from another node', () => {
      certificateMemory.remember(entry(2), NOW);
      for (let n = 0; n < 1000; n += 1) {
        certificateMemory.remember(entry(1, { cert: `cert-1-${n}`, runtimeKey: `runtime-key-1-${n}`, notAfter: NOW_S + 600 + n }), NOW);
      }

      expect(certificateMemory.size()).to.equal(2);
      expect(recalled(2)).to.not.equal(null);
      expect(certificateMemory.collateralOf('runtime-key-1-0')).to.equal(null);
      expect(certificateMemory.collateralOf('runtime-key-1-999')).to.equal('collateral-1');
    });
  });

  describe('its size', () => {
    it('keeps no more than a little above the listed nodes while all are in their life', () => {
      certificateMemory.sizeFor(0);
      for (let n = 0; n < 150; n += 1) certificateMemory.remember(entry(n), NOW);

      expect(certificateMemory.size()).to.equal(100);
      expect(recalled(149)).to.equal(null);
    });

    it('still renews the certificate of a node it holds while it is full', () => {
      certificateMemory.sizeFor(0);
      for (let n = 0; n < 150; n += 1) certificateMemory.remember(entry(n), NOW);
      certificateMemory.remember(entry(5, { cert: 'cert-5-renewed', notAfter: NOW_S + 86_400 }), NOW);

      expect(recalled(5, 'cert-5-renewed')).to.not.equal(null);
      expect(certificateMemory.size()).to.equal(100);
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

    it('searches a full memory for expired certificates once a minute, however many ask for room', () => {
      certificateMemory.sizeFor(0);
      // All kept until ten seconds from now.
      const notAfter = NOW_S - certificateMemory.KEPT_AFTER_EXPIRY_S + 10;
      for (let n = 0; n < 100; n += 1) certificateMemory.remember(entry(n, { notAfter }), NOW);
      // Refused, after a search that found nothing to forget.
      certificateMemory.remember(entry(200, { notAfter: NOW_S + 86_400 }), NOW);
      expect(certificateMemory.size()).to.equal(100);

      // Every one has expired, and the memory was searched within the minute: refused unsearched.
      certificateMemory.remember(entry(201, { notAfter: NOW_S + 86_400 }), NOW + certificateMemory.SWEEP_EVERY_MS - 1);
      expect(certificateMemory.size()).to.equal(100);
      expect(recalled(201)).to.equal(null);

      certificateMemory.remember(entry(202, { notAfter: NOW_S + 86_400 }), NOW + certificateMemory.SWEEP_EVERY_MS);
      expect(certificateMemory.size()).to.equal(1);
      expect(recalled(202)).to.not.equal(null);
    });
  });

  it('keeps an expired certificate while a broadcast under it is still kept, and not after', () => {
    certificateMemory.remember(entry(1, { notAfter: NOW_S - certificateMemory.KEPT_AFTER_EXPIRY_S }), NOW);
    certificateMemory.remember(entry(2, { notAfter: NOW_S - certificateMemory.KEPT_AFTER_EXPIRY_S - 1 }), NOW);

    expect(recalled(1)).to.not.equal(null);
    expect(recalled(2)).to.equal(null);
  });
});
