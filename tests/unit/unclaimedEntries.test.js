const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');

// On a real folder standing for a mounted volume; the move itself is the file
// executor's, which is stubbed and carries the rename out on the folder.
describe('unclaimedEntries', () => {
  let mount;
  let unclaimedEntries;
  let executor;
  let topLevel;
  let published;
  let log;
  let counted;
  let replicatedNames;

  const app = (...containerData) => ({
    name: 'shop',
    version: 8,
    compose: containerData.map((data, index) => ({ name: `c${index}`, containerData: data })),
  });
  const make = async (...names) => {
    // eslint-disable-next-line no-restricted-syntax
    for (const name of names) {
      // eslint-disable-next-line no-await-in-loop
      if (name.endsWith('/')) await fs.mkdir(path.join(mount, name), { recursive: true });
      // eslint-disable-next-line no-await-in-loop
      else await fs.writeFile(path.join(mount, name), name);
    }
  };

  beforeEach(async () => {
    mount = await fs.mkdtemp(path.join(os.tmpdir(), 'fluxunclaimed-'));
    await make('appdata/', 'backup/', '.flux-op/', 'lost+found/', '.stfolder/', '.stignore');
    published = [];
    counted = [];
    replicatedNames = sinon.stub().resolves(() => false);
    log = { info: sinon.stub(), warn: sinon.stub() };
    topLevel = { NODE_FOLDERS: ['.flux-op', 'backup'], withTopLevelOpen: sinon.stub().callsFake((volume, work) => work()) };
    executor = {
      run: sinon.stub().callsFake(async (session, argv, { publish }) => {
        await fs.mkdir(path.dirname(publish.destination.hostPath), { recursive: true });
        await fs.rename(publish.source.hostPath, publish.destination.hostPath);
      }),
    };
    unclaimedEntries = proxyquire('../../ZelBack/src/services/appSystem/unclaimedEntries', {
      '../../lib/log': log,
      '../utils/fluxEventBus': { publish: (name, data) => published.push([name, data]), count: (...args) => counted.push(args) },
      './syncthingIgnorePolicy': { replicatedNames },
      './volumeTopLevel': topLevel,
      './volumeExecutor': executor,
      './volumeSession': {
        sessionForMountedVolume: ({ target }) => ({
          mount: target,
          resolve: async (relative) => ({ relative, hostPath: path.join(target, relative) }),
        }),
      },
    });
  });

  afterEach(async () => {
    await fs.rm(mount, { recursive: true, force: true });
  });

  describe('namesTheSpecificationGives', () => {
    it('names appdata, the component\'s own folder and file mounts, and the file-mounts folder with a file mount', () => {
      const spec = app('g:/save|m:mods:/mods|ml:game:/game|f:settings.json:/etc/settings.json');

      expect([...unclaimedEntries.namesTheSpecificationGives(spec, spec.compose[0])].sort())
        .to.deep.equal(['appdata', 'file-mounts', 'game', 'mods', 'settings.json']);
    });

    it('names what other components of the app mount from the component, and nothing they mount from elsewhere', () => {
      const spec = app('/data|m:certs:/certs', '/own|c:0:shared:/shared|cf:0:cert.pem:/cert.pem|0:/primary|m:mine:/mine', '/third|c:1:theirs:/theirs');

      expect([...unclaimedEntries.namesTheSpecificationGives(spec, spec.compose[0])].sort())
        .to.deep.equal(['appdata', 'cert.pem', 'certs', 'file-mounts', 'shared']);
      expect([...unclaimedEntries.namesTheSpecificationGives(spec, spec.compose[1])].sort())
        .to.deep.equal(['appdata', 'mine', 'theirs']);
    });

    it('reads an app without components by its own containerData', () => {
      const single = { name: 'solo', version: 3, containerData: '/data|m:logs:/var/log' };

      expect([...unclaimedEntries.namesTheSpecificationGives(single, single)].sort()).to.deep.equal(['appdata', 'logs']);
    });

    it('answers null when any containerData of the app cannot be read', () => {
      const spec = app('/data', 'logs:/broken');

      expect(unclaimedEntries.namesTheSpecificationGives(spec, spec.compose[0])).to.equal(null);
    });
  });

  describe('unclaimedIn', () => {
    it('lists what neither the specification nor the node names, and never the node\'s, the filesystem\'s or syncthing\'s', async () => {
      const spec = app('g:/save|m:mods:/mods|f:settings.json:/etc/settings.json');
      await make('mods/', 'file-mounts/', 'settings.json', 'html/', 'export.zip', '.stversions/', '.flux-op-0f3a1c2b-1111-2222-3333-444455556666/',
        '.syncthing.settings.json.tmp', '~syncthing~settings.json.tmp');
      await fs.symlink('/etc', path.join(mount, 'linked'));

      expect(await unclaimedEntries.unclaimedIn(mount, spec, spec.compose[0])).to.deep.equal(['export.zip', 'html', 'linked']);
    });

    it('lists the file-mounts folder and a file mount\'s name once the specification has no file mount', async () => {
      const spec = app('g:/save');
      await make('file-mounts/', 'settings.json');

      expect(await unclaimedEntries.unclaimedIn(mount, spec, spec.compose[0])).to.deep.equal(['file-mounts', 'settings.json']);
    });

    it('lists nothing when the specification cannot be read', async () => {
      const spec = app('logs:/broken');
      await make('html/');

      expect(await unclaimedEntries.unclaimedIn(mount, spec, spec.compose[0])).to.deep.equal([]);
    });
  });

  describe('moveUnclaimed', () => {
    const spec = app('g:/save|m:mods:/mods');

    it('moves each entry into backup/unclaimed as itself, in the volume\'s own container, with the top folder open', async () => {
      await make('mods/', 'html/', 'html/index.html', 'export.zip');
      await fs.symlink('/etc', path.join(mount, 'linked'));

      const moved = await unclaimedEntries.moveUnclaimed(spec, spec.compose[0], 'c0_shop', mount);

      expect(moved).to.deep.equal(['export.zip', 'html', 'linked']);
      expect((await fs.readdir(mount)).sort()).to.deep.equal(['.flux-op', '.stfolder', '.stignore', 'appdata', 'backup', 'lost+found', 'mods']);
      expect((await fs.readdir(path.join(mount, 'backup', 'unclaimed'))).sort()).to.deep.equal(['export.zip', 'html', 'linked']);
      expect(await fs.readlink(path.join(mount, 'backup', 'unclaimed', 'linked'))).to.equal('/etc');
      expect(await fs.readFile(path.join(mount, 'backup', 'unclaimed', 'html', 'index.html'), 'utf8')).to.equal('html/index.html');
      expect(topLevel.withTopLevelOpen.callCount).to.equal(3);
      expect(executor.run.alwaysCalledWithMatch(sinon.match.any, [], { noReplace: true, parents: true })).to.equal(true);
      expect(published).to.deep.equal([['volume:unclaimedMoved', { identifier: 'c0_shop', names: ['export.zip', 'html', 'linked'] }]]);
    });

    it('keeps an entry of a name that is already there, beside it', async () => {
      await make('backup/unclaimed/', 'backup/unclaimed/html/', 'backup/unclaimed/html.1', 'html/', 'html/new.html');

      await unclaimedEntries.moveUnclaimed(spec, spec.compose[0], 'c0_shop', mount);

      expect((await fs.readdir(path.join(mount, 'backup', 'unclaimed'))).sort()).to.deep.equal(['html', 'html.1', 'html.2']);
      expect(await fs.readFile(path.join(mount, 'backup', 'unclaimed', 'html.2', 'new.html'), 'utf8')).to.equal('html/new.html');
    });

    it('runs nothing, and opens nothing, on a volume whose every entry is named', async () => {
      await make('mods/');

      expect(await unclaimedEntries.moveUnclaimed(spec, spec.compose[0], 'c0_shop', mount)).to.deep.equal([]);

      sinon.assert.notCalled(executor.run);
      sinon.assert.notCalled(topLevel.withTopLevelOpen);
      expect(published).to.deep.equal([]);
    });

    it('leaves an entry syncthing replicates where it is, and moves the others', async () => {
      await make('html/', 'export.zip');
      replicatedNames.resolves((name) => name === 'html');

      expect(await unclaimedEntries.moveUnclaimed(spec, spec.compose[0], 'c0_shop', mount)).to.deep.equal(['export.zip']);

      sinon.assert.calledOnceWithExactly(replicatedNames, path.basename(mount));
      expect(await fs.readdir(mount)).to.include('html');
      expect(counted).to.deep.equal([['volume:unclaimedStays', 'c0_shop', 'replicates']]);
    });

    it('moves nothing while syncthing does not say what it replicates', async () => {
      await make('html/');
      replicatedNames.resolves(null);

      expect(await unclaimedEntries.moveUnclaimed(spec, spec.compose[0], 'c0_shop', mount)).to.deep.equal([]);

      sinon.assert.notCalled(executor.run);
      expect(await fs.readdir(mount)).to.include('html');
      expect(counted).to.deep.equal([['volume:unclaimedStays', 'c0_shop', 'syncthingSilent']]);
    });

    it('asks syncthing nothing of a volume whose every entry is named', async () => {
      await unclaimedEntries.moveUnclaimed(spec, spec.compose[0], 'c0_shop', mount);

      sinon.assert.notCalled(replicatedNames);
    });

    it('leaves an entry that could not be moved where it is, and moves the others', async () => {
      await make('html/', 'export.zip');
      executor.run.onFirstCall().rejects(new Error('No operation slot is free'));

      const moved = await unclaimedEntries.moveUnclaimed(spec, spec.compose[0], 'c0_shop', mount);

      expect(moved).to.deep.equal(['html']);
      expect((await fs.readdir(mount)).includes('export.zip')).to.equal(true);
      expect(log.warn.calledOnce).to.equal(true);
    });
  });
});
