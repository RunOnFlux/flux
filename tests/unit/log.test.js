const { expect } = require('chai');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runsPrograms } = require('./realCommands');

runsPrograms(__filename, [process.execPath]);

describe('log tests', () => {
  const LOG = path.resolve(__dirname, '../../ZelBack/src/lib/log');
  let logs;

  beforeEach(() => { logs = fs.mkdtempSync(path.join(os.tmpdir(), 'flux-log-')); });
  afterEach(() => fs.rmSync(logs, { recursive: true }));

  // Logs a line in a process of its own, which ends as FluxOS does on an error nothing handles.
  const logLine = () => spawnSync(process.execPath, ['-e', `require(${JSON.stringify(LOG)}).warn('the line');`], {
    encoding: 'utf8',
    env: { ...process.env, FLUXOS_LOG_PATH: logs, NODE_CONFIG_DIR: path.resolve(__dirname, 'globalconfig') },
  });

  it('writes a line to its file', () => {
    expect(logLine().status).to.equal(0);
    expect(fs.readFileSync(path.join(logs, 'warn.log'), 'utf8')).to.match(/ the line\n$/);
  });

  it('gives the console a line whose file cannot be opened, and goes on', () => {
    fs.mkdirSync(path.join(logs, 'warn.log'));

    const { status, stderr } = logLine();

    expect(status, stderr).to.equal(0);
    expect(stderr).to.match(/warn\.log was not written \(EISDIR.*the line/);
  });

  it('gives the console a line there is no space for, and goes on', function () {
    if (!fs.existsSync('/dev/full')) this.skip(); // Linux has it
    fs.symlinkSync('/dev/full', path.join(logs, 'warn.log'));

    const { status, stderr } = logLine();

    expect(status, stderr).to.equal(0);
    expect(stderr).to.match(/warn\.log was not written \(ENOSPC.*the line/);
  });
});
