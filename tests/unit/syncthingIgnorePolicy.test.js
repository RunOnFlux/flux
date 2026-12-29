// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const syncthingService = require('../../ZelBack/src/services/syncthingService');
const log = require('../../ZelBack/src/lib/log');
const policy = require('../../ZelBack/src/services/appSystem/syncthingIgnorePolicy');
const volumeTopLevel = require('../../ZelBack/src/services/appSystem/volumeTopLevel');
const { appsFolder } = require('../../ZelBack/src/services/utils/appConstants');
const { syncthingIgnoreLines } = require('../../ZelBack/src/services/appSystem/volumeReservedNames');

describe('syncthingIgnorePolicy tests', () => {
  let sandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    // work asked for with a volume's top folder open is run
    sandbox.stub(volumeTopLevel, 'withTopLevelOpen').callsFake((mount, work) => work());
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('holdBack', () => {
    const POLICY = syncthingIgnoreLines([], ['appdata', 'file-mounts']);
    let ID;
    let counter = 0;
    let onFile;
    let answer;

    beforeEach(() => {
      counter += 1;
      ID = `fluxheld_app_${counter}`;
      onFile = [...POLICY];
      answer = 'success';
      sandbox.stub(syncthingService, 'getFolderIgnores').callsFake(async () => ({ status: 'success', data: { ignore: [...onFile] } }));
      sandbox.stub(syncthingService, 'setFolderIgnores').callsFake(async (id, lines) => {
        if (answer === 'success') onFile = [...lines];
        return { status: answer, data: {} };
      });
    });

    it('has syncthing ignore the files ahead of the lines that admit their folder', async () => {
      expect(await policy.holdBack(ID, ['appdata/world.sav', 'appdata/a b.txt'])).to.equal(true);
      expect(onFile).to.deep.equal(['/appdata/world.sav', '/appdata/a b.txt', ...POLICY]);
    });

    it('holds back more files beside those it holds back already', async () => {
      await policy.holdBack(ID, ['appdata/world.sav']);
      await policy.holdBack(ID, ['appdata/other.sav', 'appdata/world.sav']);
      expect(onFile).to.deep.equal(['/appdata/world.sav', '/appdata/other.sav', ...POLICY]);
    });

    it('covers a name that is a pattern as the name it is, and one a line cannot carry by any character there', async () => {
      await policy.holdBack(ID, ['appdata/slot[1]*.sav', 'appdata/{a}?\\', 'appdata/two\nlines', 'appdata/ends ']);
      expect(onFile.slice(0, 4)).to.deep.equal(['/appdata/slot\\[1\\]\\*.sav', '/appdata/\\{a\\}\\?\\\\', '/appdata/two?lines', '/appdata/ends?']);
    });

    it('is kept by the converge of every pass, which still puts right the lines of the policy', async () => {
      await policy.holdBack(ID, ['appdata/world.sav']);
      syncthingService.setFolderIgnores.resetHistory();

      expect(await policy.ensureStignoreCovers(ID, [], ['appdata', 'file-mounts'])).to.deep.equal(POLICY);
      sinon.assert.notCalled(syncthingService.setFolderIgnores);

      await policy.ensureStignoreCovers(ID, ['cache'], ['appdata', 'file-mounts']);
      expect(onFile).to.deep.equal(['/appdata/world.sav', ...syncthingIgnoreLines(['cache'], ['appdata', 'file-mounts'])]);
    });

    it('is not among the lines a volume is counted under', async () => {
      await policy.holdBack(ID, ['appdata/world.sav']);
      expect(await policy.heldLines(ID)).to.deep.equal(POLICY);
      await policy.ensureStignoreCovers(ID, [], ['appdata', 'file-mounts']);
      expect(await policy.heldLines(ID)).to.deep.equal(POLICY);
    });

    it('leaves the policy as it was when nothing is held back any more', async () => {
      await policy.holdBack(ID, ['appdata/world.sav']);
      expect(policy.holdsBack(ID)).to.equal(true);
      expect(await policy.letBack(ID)).to.equal(true);
      expect(onFile).to.deep.equal(POLICY);
      expect(policy.holdsBack(ID)).to.equal(false);
    });

    it('goes with the folder', async () => {
      await policy.holdBack(ID, ['appdata/world.sav']);
      policy.forgetLines(ID);
      await policy.ensureStignoreCovers(ID, [], ['appdata', 'file-mounts']);
      expect(onFile).to.deep.equal(POLICY);
    });

    it('says when syncthing did not take the lines', async () => {
      answer = 'error';
      expect(await policy.holdBack(ID, ['appdata/world.sav'])).to.equal(false);
    });
  });

  describe('ensureStignoreCovers', () => {
  // One folder per test. A set that has been posted and does not come back is not
  // posted again, which is state about THAT folder - so tests sharing an id would be
  // handing each other a folder that has already had its attempt.
    let ID;
    let folderCounter = 0;
    const ok = (data) => ({ status: 'success', data });
    const err = (message) => ({ status: 'error', data: { message } });

    beforeEach(() => {
      folderCounter += 1;
      ID = `fluxcomp_app_${folderCounter}`;
    });

    it('has syncthing replace the file with the volume\'s top folder open, and only then', async () => {
      sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: [] }));
      const set = sandbox.stub(syncthingService, 'setFolderIgnores').resolves(ok({}));

      await policy.ensureStignoreCovers(ID);

      sinon.assert.calledOnceWithExactly(volumeTopLevel.withTopLevelOpen, `${appsFolder}${ID}`, sinon.match.func);
      sinon.assert.callOrder(volumeTopLevel.withTopLevelOpen, set);
    });

    it('leaves the top folder fixed when the folder already holds the right lines', async () => {
      sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: syncthingIgnoreLines() }));
      sandbox.stub(syncthingService, 'setFolderIgnores').resolves(ok({}));

      await policy.ensureStignoreCovers(ID);

      sinon.assert.notCalled(volumeTopLevel.withTopLevelOpen);
    });

    it('posts the set the spec derives, whatever the folder currently reads', async () => {
    // syncthing owns .stignore and writes it atomically; FluxOS sets the patterns
    // through it rather than touching the file. What may leave this node is decided
    // by the specification, so the whole set is derived rather than merged into
    // what happens to be on the volume.
      sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: ['/backup'] }));
      const set = sandbox.stub(syncthingService, 'setFolderIgnores').resolves(ok({}));

      await policy.ensureStignoreCovers(ID);

      sinon.assert.calledOnceWithExactly(set, ID, ['/backup', '/lost+found', '/.flux-op', '/.flux-op-*']);
    });

    it('posts the names that replicate and the line that ignores every other name at the top', async () => {
      sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: ['/backup', '/lost+found', '/.flux-op', '/.flux-op-*', '/game'] }));
      const set = sandbox.stub(syncthingService, 'setFolderIgnores').resolves(ok({}));

      await policy.ensureStignoreCovers(ID, ['game'], ['appdata', 'mods', 'file-mounts']);

      sinon.assert.calledOnceWithExactly(set, ID, [
        '/backup', '/lost+found', '/.flux-op', '/.flux-op-*', '/game', '!/appdata', '!/mods', '!/file-mounts', '/*',
      ]);
    });

    it('posts nothing for a folder that already names what replicates', async () => {
      sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: syncthingIgnoreLines([], ['appdata', 'file-mounts']) }));
      const set = sandbox.stub(syncthingService, 'setFolderIgnores').resolves(ok({}));

      await policy.ensureStignoreCovers(ID, [], ['appdata', 'file-mounts']);

      sinon.assert.notCalled(set);
    });

    it('seeds every line when the folder has no ignores yet', async () => {
      sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: null }));
      const set = sandbox.stub(syncthingService, 'setFolderIgnores').resolves(ok({}));

      await policy.ensureStignoreCovers(ID);

      sinon.assert.calledOnceWithExactly(set, ID, ['/backup', '/lost+found', '/.flux-op', '/.flux-op-*']);
    });

    it('posts nothing when the folder already reads exactly the derived set', async () => {
    // Idempotent: a converged folder is neither rewritten nor rescanned, which
    // is what keeps this safe to run on every monitor pass.
      sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: ['/backup', '/lost+found', '/.flux-op', '/.flux-op-*'] }));
      const set = sandbox.stub(syncthingService, 'setFolderIgnores').resolves(ok({}));

      await policy.ensureStignoreCovers(ID);

      sinon.assert.notCalled(set);
    });

    it('adds the directories the spec declared local', async () => {
    // An ml: subdir is excluded from replication by the same mechanism that keeps
    // /backup off the network, and comes from the same place: the spec.
      sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: [] }));
      const set = sandbox.stub(syncthingService, 'setFolderIgnores').resolves(ok({}));

      await policy.ensureStignoreCovers(ID, ['game']);

      sinon.assert.calledOnceWithExactly(set, ID, ['/backup', '/lost+found', '/.flux-op', '/.flux-op-*', '/game']);
    });

    it('posts nothing when the declared directories are already the whole set', async () => {
      sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: ['/backup', '/lost+found', '/.flux-op', '/.flux-op-*', '/game'] }));
      const set = sandbox.stub(syncthingService, 'setFolderIgnores').resolves(ok({}));

      await policy.ensureStignoreCovers(ID, ['game']);

      sinon.assert.notCalled(set);
    });

    it('removes an exclusion the spec no longer declares', async () => {
    // A spec that drops an ml: mount is asking for that directory to replicate.
    // The derived set is built afresh every pass and never accumulates, so the
    // line goes with the mount rather than outliving it as a silent exclusion.
      sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: ['/backup', '/lost+found', '/.flux-op', '/.flux-op-*', '/game'] }));
      const set = sandbox.stub(syncthingService, 'setFolderIgnores').resolves(ok({}));

      await policy.ensureStignoreCovers(ID, []);

      sinon.assert.calledOnceWithExactly(set, ID, ['/backup', '/lost+found', '/.flux-op', '/.flux-op-*']);
    });

    it('removes a pattern it did not write', async () => {
    // Only what the spec derives survives a pass. Every node computes the set
    // from the same specification, so a line present on one node's volume is not
    // an input the others have.
      sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: ['/backup', 'cache/**'] }));
      const set = sandbox.stub(syncthingService, 'setFolderIgnores').resolves(ok({}));

      await policy.ensureStignoreCovers(ID);

      sinon.assert.calledOnceWithExactly(set, ID, ['/backup', '/lost+found', '/.flux-op', '/.flux-op-*']);
    });

    it('removes a negation that would otherwise answer for a policy line', async () => {
    // syncthing takes the FIRST pattern that matches, so a negation ahead of a
    // derived line answers in its place. It is not demoted below the derived set
    // - the derived set is the whole file, so it is not there at all.
      sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: ['!/backup', '/backup', '/.flux-op', '/.flux-op-*'] }));
      const set = sandbox.stub(syncthingService, 'setFolderIgnores').resolves(ok({}));

      await policy.ensureStignoreCovers(ID);

      sinon.assert.calledOnceWithExactly(set, ID, ['/backup', '/lost+found', '/.flux-op', '/.flux-op-*']);
    });

    it('collapses a policy line the folder holds more than once', async () => {
      sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: ['/backup', 'cache/**', '/backup'] }));
      const set = sandbox.stub(syncthingService, 'setFolderIgnores').resolves(ok({}));

      await policy.ensureStignoreCovers(ID);

      sinon.assert.calledOnceWithExactly(set, ID, ['/backup', '/lost+found', '/.flux-op', '/.flux-op-*']);
    });

    it('rewrites a folder that holds the right lines in the wrong order', async () => {
    // syncthing takes the FIRST pattern that matches, so the same lines in another
    // order are not the same policy and the comparison is order-sensitive.
      sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: ['/.flux-op', '/.flux-op-*', '/backup'] }));
      const set = sandbox.stub(syncthingService, 'setFolderIgnores').resolves(ok({}));

      await policy.ensureStignoreCovers(ID);

      sinon.assert.calledOnceWithExactly(set, ID, ['/backup', '/lost+found', '/.flux-op', '/.flux-op-*']);
    });

    it('logs and posts nothing when the read fails, rather than failing the pass', async () => {
    // Every syncthing call returns its outcome in-band and never throws, so a
    // missed status check would silently skip the converge - it is checked.
      sandbox.stub(syncthingService, 'getFolderIgnores').resolves(err('syncthing restarting'));
      const set = sandbox.stub(syncthingService, 'setFolderIgnores').resolves(ok({}));
      const logError = sandbox.stub(log, 'error');

      await policy.ensureStignoreCovers(ID);

      sinon.assert.notCalled(set);
      sinon.assert.calledOnce(logError);
    });

    it('logs when the write fails, rather than failing the pass', async () => {
      sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: [] }));
      sandbox.stub(syncthingService, 'setFolderIgnores').resolves(err('folder paused'));
      const logError = sandbox.stub(log, 'error');

      await policy.ensureStignoreCovers(ID);

      sinon.assert.calledOnce(logError);
    });

    describe('heldLines: the lines syncthing holds for a folder', () => {
      it('asks syncthing the first time and answers from that after', async () => {
        const read = sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: ['/backup', '/*'] }));

        expect(await policy.heldLines(ID)).to.deep.equal(['/backup', '/*']);
        expect(await policy.heldLines(ID)).to.deep.equal(['/backup', '/*']);
        sinon.assert.calledOnce(read);
      });

      it('answers null while syncthing does not answer, and asks again the next time', async () => {
        const read = sandbox.stub(syncthingService, 'getFolderIgnores').resolves(err('connection refused'));

        expect(await policy.heldLines(ID)).to.equal(null);
        read.resolves(ok({ ignore: ['/backup'] }));
        expect(await policy.heldLines(ID)).to.deep.equal(['/backup']);
      });

      it('answers the lines a converge found syncthing to hold, and then the lines it took', async () => {
        const read = sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: ['/backup'] }));
        const set = sandbox.stub(syncthingService, 'setFolderIgnores').resolves(err('folder paused'));
        sandbox.stub(log, 'error');

        await policy.ensureStignoreCovers(ID, [], ['appdata']);
        expect(await policy.heldLines(ID), 'the write was refused').to.deep.equal(['/backup']);

        set.resolves(ok({}));
        await policy.ensureStignoreCovers(ID, [], ['appdata']);
        expect(await policy.heldLines(ID), 'the write was taken').to.deep.equal(syncthingIgnoreLines([], ['appdata']));
        sinon.assert.calledTwice(read);
      });

      it('asks syncthing again for a folder it was told to forget', async () => {
        const read = sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: ['/backup'] }));

        await policy.heldLines(ID);
        policy.forgetLines(ID);
        await policy.heldLines(ID);

        sinon.assert.calledTwice(read);
      });
    });

    describe('replicatedNames: what syncthing replicates now', () => {
      const told = async (names) => {
        const replicates = await policy.replicatedNames(ID);
        return replicates && names.filter(replicates);
      };

      it('is nothing for a volume syncthing has no folder of', async () => {
        sandbox.stub(syncthingService, 'getConfigFolders').resolves([{ id: 'fluxother_app' }]);
        const read = sandbox.stub(syncthingService, 'getFolderIgnores');

        expect(await told(['appdata', 'logs'])).to.deep.equal([]);
        sinon.assert.notCalled(read);
      });

      it('is each name the lines of its folder admit, or none of them covers', async () => {
        sandbox.stub(syncthingService, 'getConfigFolders').resolves([{ id: ID }]);
        const read = sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: ['/backup', '!/appdata', '!/logs', '/*'] }));

        expect(await told(['appdata', 'logs', 'html', 'backup'])).to.deep.equal(['appdata', 'logs']);

        policy.forgetLines(ID);
        read.resolves(ok({ ignore: ['/backup'] }));
        expect(await told(['appdata', 'html', 'backup']), 'lines that ignore no other name').to.deep.equal(['appdata', 'html']);
      });

      it('is not known while syncthing does not give its folders, or the lines of this one', async () => {
        const folders = sandbox.stub(syncthingService, 'getConfigFolders').rejects(new Error('connection refused'));
        sandbox.stub(syncthingService, 'getFolderIgnores').resolves(err('connection refused'));

        expect(await policy.replicatedNames(ID)).to.equal(null);
        folders.resolves({ message: 'not a list' });
        expect(await policy.replicatedNames(ID)).to.equal(null);
        folders.resolves([{ id: ID }]);
        expect(await policy.replicatedNames(ID)).to.equal(null);
      });
    });

    describe('telling that what a folder replicates has changed', () => {
      let changed;

      beforeEach(() => {
        changed = sinon.stub();
        policy.setOnReplicationChanged(changed);
      });

      afterEach(() => policy.setOnReplicationChanged(null));

      it('tells it once syncthing takes other lines, and not when it refuses them or has them already', async () => {
        const read = sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: ['/backup'] }));
        const set = sandbox.stub(syncthingService, 'setFolderIgnores').resolves(err('folder paused'));
        sandbox.stub(log, 'error');

        await policy.ensureStignoreCovers(ID, [], ['appdata']);
        sinon.assert.notCalled(changed);

        set.resolves(ok({}));
        await policy.ensureStignoreCovers(ID, [], ['appdata']);
        sinon.assert.calledOnceWithExactly(changed, ID);

        read.resolves(ok({ ignore: syncthingIgnoreLines([], ['appdata']) }));
        await policy.ensureStignoreCovers(ID, [], ['appdata']);
        sinon.assert.calledOnce(changed);
      });

      it('tells it when the folder is no longer syncthing\'s', () => {
        policy.forgetLines(ID);

        sinon.assert.calledOnceWithExactly(changed, ID);
      });
    });

    describe('what it answers: the lines syncthing holds for the folder', () => {
      const desired = syncthingIgnoreLines(['game'], ['appdata']);

      it('answers the lines when the folder already reads that way', async () => {
        sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: desired }));
        sandbox.stub(syncthingService, 'setFolderIgnores').resolves(ok({}));

        expect(await policy.ensureStignoreCovers(ID, ['game'], ['appdata'])).to.deep.equal(desired);
      });

      it('answers the lines once syncthing has taken them', async () => {
        sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: ['/backup'] }));
        sandbox.stub(syncthingService, 'setFolderIgnores').resolves(ok({}));

        expect(await policy.ensureStignoreCovers(ID, ['game'], ['appdata'])).to.deep.equal(desired);
      });

      it('answers null when syncthing cannot be asked', async () => {
        sandbox.stub(syncthingService, 'getFolderIgnores').resolves(err('connection refused'));
        sandbox.stub(syncthingService, 'setFolderIgnores').resolves(ok({}));
        sandbox.stub(log, 'error');

        expect(await policy.ensureStignoreCovers(ID, ['game'], ['appdata'])).to.equal(null);
      });

      it('answers null when syncthing does not take the lines', async () => {
        sandbox.stub(syncthingService, 'getFolderIgnores').resolves(ok({ ignore: ['/backup'] }));
        sandbox.stub(syncthingService, 'setFolderIgnores').resolves(err('folder paused'));
        sandbox.stub(log, 'error');

        expect(await policy.ensureStignoreCovers(ID, ['game'], ['appdata'])).to.equal(null);
      });
    });
  });
});
