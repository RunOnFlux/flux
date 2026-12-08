const { expect } = require('chai');
const fs = require('fs');
const path = require('path');
const { minimumDockerAllowedVersion } = require('../../ZelBack/config/default');

// The harness builds its node image with each docker test-infra/docker-versions
// lists. The oldest docker FluxOS admits is one a node may run, so it is one the
// harness runs. Read from the shipped config file, the floor a node enforces.
describe('harness docker versions', () => {
  const listed = fs.readFileSync(path.join(__dirname, '../../test-infra/docker-versions'), 'utf8')
    .split('\n')
    .map((line) => line.replace(/#.*/, '').trim())
    .filter(Boolean);

  it('lists the oldest docker FluxOS admits', () => {
    expect(listed).to.include(minimumDockerAllowedVersion);
  });

  it('lists each docker once, as a version', () => {
    expect(new Set(listed).size).to.equal(listed.length);
    listed.forEach((version) => expect(version).to.match(/^\d+\.\d+\.\d+$/));
  });
});
