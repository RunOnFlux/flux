// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const chai = require('chai');
const chaiAsPromised = require('chai-as-promised').default;
const sinon = require('sinon');
const volumeExecutor = require('../../ZelBack/src/services/appSystem/volumeExecutor');
const volumeArchive = require('../../ZelBack/src/services/appSystem/volumeArchive');

chai.use(chaiAsPromised);
const { expect } = chai;

describe('volumeArchive tests', () => {
  const MOUNT = '/mnt/appdata/flux-apps/fluxweb_shop';
  let run;
  const { signal } = new AbortController();

  const ran = () => run.firstCall.args;

  beforeEach(() => {
    run = sinon.stub(volumeExecutor, 'runOnHeldVolume').resolves({ exitCode: 0, output: '' });
  });

  afterEach(() => sinon.restore());

  it('runs every command on the volume of the component the mount is of, under the caller\'s signal', async () => {
    await volumeArchive.clear(MOUNT, { signal });

    const [identifier, mount, , options] = ran();
    expect(identifier).to.equal('fluxweb_shop');
    expect(mount).to.equal(MOUNT);
    expect(options).to.deep.equal({ signal });
  });

  it('throws what a failed command printed, on one line', async () => {
    run.resolves({ exitCode: 2, output: 'tar: Unexpected EOF in archive\ntar: Error is not recoverable: exiting now' });

    await expect(volumeArchive.unpack(MOUNT, 'local', 'Web')).to.be.rejectedWith('tar: Unexpected EOF in archive tar: Error is not recoverable: exiting now');
  });

  it('throws the exit status of a failed command that printed nothing', async () => {
    run.resolves({ exitCode: 137, output: '' });

    await expect(volumeArchive.clear(MOUNT)).to.be.rejectedWith('exit status 137');
  });

  describe('inspect', () => {
    it('reads the archive with the tar that unpacks it, counted where it is listed', async () => {
      run.resolves({ exitCode: 0, output: '1200 943718400 1187' });

      const archive = await volumeArchive.inspect(MOUNT, 'remote', 'Web', { signal });

      expect(archive).to.deep.equal({ entries: 1200, bytes: 943718400 });
      const [, , argv] = ran();
      expect(argv.slice(0, 2)).to.deep.equal(['sh', '-c']);
      expect(argv[2]).to.include('set -o pipefail');
      expect(argv[2]).to.include('tar --numeric-owner -tzvf "$1" | awk');
      expect(argv.slice(3)).to.deep.equal(['inspect', '/work/backup/remote/backup_web.tar.gz']);
    });

    it('takes the totals from the last line, whatever tar said before it', async () => {
      run.resolves({ exitCode: 0, output: 'tar: Removing leading `/\' from member names\n3 12 3' });

      expect(await volumeArchive.inspect(MOUNT, 'local', 'web')).to.deep.equal({ entries: 3, bytes: 12 });
    });

    it('measures an archive larger than four gigabytes', async () => {
      run.resolves({ exitCode: 0, output: '2 107374182400 2' });

      expect((await volumeArchive.inspect(MOUNT, 'local', 'web')).bytes).to.equal(107374182400);
    });

    it('lets through an archive whose members are all empty', async () => {
      run.resolves({ exitCode: 0, output: '4 0 4' });

      expect(await volumeArchive.inspect(MOUNT, 'local', 'web')).to.deep.equal({ entries: 4, bytes: 0 });
    });

    it('refuses a listing no size could be read from', async () => {
      run.resolves({ exitCode: 0, output: '4 0 0' });

      await expect(volumeArchive.inspect(MOUNT, 'local', 'web')).to.be.rejectedWith('archive listing not in the expected format');
    });

    it('refuses totals that are not numbers', async () => {
      run.resolves({ exitCode: 0, output: 'something else' });

      await expect(volumeArchive.inspect(MOUNT, 'local', 'web')).to.be.rejectedWith('archive listing could not be counted');
    });

    it('throws what tar said of an archive that is cut short', async () => {
      run.resolves({ exitCode: 2, output: 'gzip: stdin: unexpected end of file' });

      await expect(volumeArchive.inspect(MOUNT, 'local', 'web')).to.be.rejectedWith('gzip: stdin: unexpected end of file');
    });
  });

  it('appdataBytes reads the total du prints last', async () => {
    run.resolves({ exitCode: 0, output: '4096\t/work/appdata/sub\n3221225504\t/work/appdata' });

    expect(await volumeArchive.appdataBytes(MOUNT)).to.equal(3221225504);
    expect(ran()[2]).to.deep.equal(['du', '-sb', '/work/appdata']);
  });

  it('appdataBytes throws when du\'s answer is not a number', async () => {
    run.resolves({ exitCode: 0, output: '' });

    await expect(volumeArchive.appdataBytes(MOUNT)).to.be.rejectedWith('the size of appdata could not be read');
  });

  it('clear removes what appdata holds and leaves appdata', async () => {
    await volumeArchive.clear(MOUNT);

    expect(ran()[2]).to.deep.equal(['find', '/work/appdata', '-mindepth', '1', '-delete']);
  });

  it('clearBackupFolder empties one backup folder, making it when it is not there', async () => {
    await volumeArchive.clearBackupFolder(MOUNT, 'remote');

    const [, , argv] = ran();
    expect(argv[2]).to.equal('mkdir -p "$1" && find "$1" -mindepth 1 -delete');
    expect(argv.slice(3)).to.deep.equal(['clear', '/work/backup/remote']);
  });

  it('unpack keeps the owners the archive records as numbers', async () => {
    await volumeArchive.unpack(MOUNT, 'upload', 'Web');

    expect(ran()[2]).to.deep.equal(['tar', '--numeric-owner', '-xzf', '/work/backup/upload/backup_web.tar.gz', '-C', '/work/appdata']);
  });

  it('pack removes the archive an earlier backup left, then gives the new one its name only once it is complete', async () => {
    await volumeArchive.pack(MOUNT, 'Web');

    const [, , argv] = ran();
    expect(argv.slice(0, 2)).to.deep.equal(['sh', '-c']);
    expect(argv[2].split('\n')).to.deep.equal([
      'mkdir -p "$(dirname "$1")" || exit $?',
      'rm -f "$1" "$1.partial" || exit $?',
      'tar --numeric-owner -czf "$1.partial" -C "$2" . || { status=$?; rm -f "$1.partial"; exit $status; }',
      'mv -f "$1.partial" "$1"',
    ]);
    expect(argv.slice(3)).to.deep.equal(['pack', '/work/backup/local/backup_web.tar.gz', '/work/appdata']);
  });
});
