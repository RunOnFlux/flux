const { expect } = require('chai');
const proxyquire = require('proxyquire');

const RELEASE = '8.28.0';
const atFloor = (floor) => proxyquire('../../ZelBack/src/services/appSystem/fileMounts', {
  config: { minimumFluxOSAllowedVersion: floor, fileMountsInFolderFrom: RELEASE },
});

describe('fileMounts', () => {
  it('keeps file mounts at the volume root while a node on an earlier release can hold the app', () => {
    expect(atFloor('8.25.0').keptInFolder()).to.equal(false);
    expect(atFloor('8.27.9').keptInFolder()).to.equal(false);
  });

  it('keeps file mounts in the folder once the floor is the first release that can', () => {
    expect(atFloor(RELEASE).keptInFolder()).to.equal(true);
    expect(atFloor('9.0.0').keptInFolder()).to.equal(true);
  });

  it('names a file mount inside the file-mounts folder', () => {
    expect(atFloor(RELEASE).folderRelative('enshrouded_server.json')).to.equal('file-mounts/enshrouded_server.json');
  });
});
