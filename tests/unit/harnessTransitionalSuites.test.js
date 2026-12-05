const { expect } = require('chai');
const fs = require('node:fs');
const path = require('node:path');
const mainnet = require('../../ZelBack/config/networks/mainnet');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');

const TESTS = path.resolve(__dirname, '../../test-infra/runner/tests');

// A transitional harness suite (`// upgrades-from: vX.Y.Z`) starts a node on one
// release, and means something only while nodes run it. Below the floor every
// node refuses that release, so the suite can no longer reach its own fixture:
// the change that raises the floor retires the suites it leaves behind.
describe('transitional harness suites stay at or above the FluxOS floor', () => {
  let upgradesFrom;

  before(async () => {
    // eslint-disable-next-line import/extensions
    ({ upgradesFrom } = await import('../../test-infra/runner/framework/upgrade-base.js'));
  });

  it('pins no release below minimumFluxOSAllowedVersion', () => {
    const floor = mainnet.minimumFluxOSAllowedVersion;
    const pinned = fs.readdirSync(TESTS).filter((name) => name.endsWith('.js')).sort()
      .map((name) => ({ name, declared: upgradesFrom(path.join(TESTS, name)) }))
      .filter(({ declared }) => declared && declared !== 'release');

    const below = pinned
      .filter(({ declared }) => !serviceHelper.semverAtLeast(declared.slice(1), floor))
      .map(({ name, declared }) => `${name} (${declared})`);

    expect(below, `suites pinned below the ${floor} floor; retire them`).to.deep.equal([]);
  });
});
