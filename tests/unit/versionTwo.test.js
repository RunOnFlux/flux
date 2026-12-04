const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire');
const daemonServiceMiscRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiscRpcs');

const RELEASE = '8.26.0';
const atFloor = (floor) => proxyquire('../../ZelBack/src/services/utils/versionTwo', {
  config: { minimumFluxOSAllowedVersion: floor, runtimeKeySignsFrom: RELEASE },
});

describe('versionTwo', () => {
  afterEach(() => sinon.restore());

  const upgrade = (active) => sinon.stub(daemonServiceMiscRpcs, 'getIdentityUpgrade').returns(active === undefined ? null : { activationHeight: 1000, active });

  it('is in force once the identity upgrade is active and the floor reads version 2', () => {
    upgrade(true);
    expect(atFloor(RELEASE).inForce()).to.equal(true);
  });

  it('is not in force below the floor that reads version 2, with the upgrade active', () => {
    upgrade(true);
    expect(atFloor('8.25.0').inForce()).to.equal(false);
  });

  it('is not in force before the upgrade is active, or while fluxd has not said', () => {
    upgrade(false);
    expect(atFloor(RELEASE).inForce()).to.equal(false);
    sinon.restore();
    upgrade();
    expect(atFloor(RELEASE).inForce()).to.equal(false);
  });
});
