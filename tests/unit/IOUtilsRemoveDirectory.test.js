const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { expect } = require('chai');
const sinon = require('sinon');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const IOUtils = require('../../ZelBack/src/services/IOUtils');
const { runsPrograms } = require('./realCommands');

// removeDirectory empties a component's appdata before a restore unpacks into
// it. The command is what is under test, so it really runs, without sudo.
runsPrograms(__filename, ['find']);

describe('IOUtils.removeDirectory on a real tree', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'flux-remove-'));
    sinon.stub(serviceHelper, 'runCommand').callsFake((cmd, { params }) => new Promise((resolve) => {
      childProcess.execFile(cmd, params, (error) => resolve({ error }));
    }));
  });

  afterEach(() => {
    sinon.restore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('empties a tree with more paths than one command line holds, and says so', async function () {
    this.timeout(30000);
    const appdata = path.join(root, 'appdata');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'kept'), 'x');
    // some 800 KB of paths, several times what find hands one rm
    for (let top = 0; top < 10; top += 1) {
      for (let sub = 0; sub < 30; sub += 1) {
        const dir = path.join(appdata, `world-${top}`, `restore-point-${String(sub).padStart(30, '0')}`);
        fs.mkdirSync(dir, { recursive: true });
        for (let file = 0; file < 20; file += 1) fs.writeFileSync(path.join(dir, `player-${String(file).padStart(30, '0')}.sav`), '');
      }
    }
    fs.writeFileSync(path.join(appdata, '.hidden'), 'x');
    fs.symlinkSync(outside, path.join(appdata, 'link'));

    const removed = await IOUtils.removeDirectory(appdata, true);

    expect(removed).to.equal(true);
    expect(serviceHelper.runCommand.firstCall.args[1].timeout).to.equal(0);
    expect(fs.readdirSync(appdata)).to.deep.equal([]);
    expect(fs.readdirSync(outside)).to.deep.equal(['kept']);
  });
});
