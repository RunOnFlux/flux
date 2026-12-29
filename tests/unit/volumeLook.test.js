const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

const ID = 'fluxweb_app1';
const AT = '/test/look/fluxweb_app1';

describe('volumeLook', () => {
  let look;
  let folders;
  let status;
  let missing;
  let disk;
  let marker;
  let ignores;
  let stored;
  let received;
  let order;
  let linesUsed;
  let runCommand;

  beforeEach(() => {
    folders = [{ id: ID, type: 'sendreceive', paused: false }];
    status = { state: 'error', localFiles: 3, localBytes: 24, receiveOnlyChangedDeletes: 0 };
    missing = true;
    disk = { hasContent: false, readable: true };
    marker = true;
    ignores = async () => '/lost+found\n\n /backup \n';
    stored = true;
    received = { status: 'success' };
    order = [];
    linesUsed = [];
    runCommand = sinon.stub().resolves({ error: null, stdout: '/backup\n' });
    look = proxyquire('../../ZelBack/src/services/appMonitoring/volumeLook', {
      'node:fs': { promises: { readFile: async (file) => ignores(file) } },
      '../../lib/log': { info: () => {}, warn: () => {}, error: () => {} },
      '../serviceHelper': { runCommand },
      '../syncthingService': { getConfigFolders: async () => { if (folders instanceof Error) throw folders; return folders; } },
      '../appLifecycle/primaryRole': { demoteForSafety: async (id) => { order.push(`receive ${id}`); return received; } },
      '../appManagement/appsRuntimeState': { recordVolumeLostItsData: async (id) => { order.push(`hold ${id}`); return stored; } },
      './appReconciler': { enqueue: (id) => order.push(`enqueue ${id}`) },
      './syncthingFolderWrites': { exclusive: async (ids, work) => { order.push(`holding ${ids}`); return work(); } },
      './syncthingMonitorHelpers': { hasStfolder: async (at) => at === AT && marker },
      './syncthingFolderStateMachine': {
        checkDirectoryHasSyncScopedContent: async (at, lines) => { linesUsed.push(lines); return at === AT ? disk : null; },
        getFolderSyncCompletion: async () => status,
        indexedDataMissing: async (id, at, given, readLines) => { linesUsed.push(await readLines()); return { missing }; },
      },
    });
  });

  const mounts = {};
  const waits = { wait: true };

  it('looks at the volume of a component syncthing has a folder for, and of no other', async () => {
    expect(await look.needed(ID)).to.equal(true);
    expect(await look.needed('fluxdb_app1')).to.equal(false);
  });

  it('looks at every volume while syncthing does not answer', async () => {
    folders = new Error('connect ECONNREFUSED');
    expect(await look.needed('fluxdb_app1')).to.equal(true);
  });

  it('holds a volume that lost its data and sets its folder to receive, in that order, before it is mounted', async () => {
    expect(await look.judge(ID, AT)).to.deep.equal(mounts);
    expect(order).to.deep.equal([`hold ${ID}`, `enqueue ${ID}`, `receive ${ID}`]);
  });

  it('judges the volume by the ignore lines it carries', async () => {
    await look.judge(ID, AT);
    expect(linesUsed).to.deep.equal([['/lost+found', '/backup'], ['/lost+found', '/backup']]);
  });

  it('reads the ignore lines as root when this process may not', async () => {
    ignores = async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
    await look.judge(ID, AT);
    expect(linesUsed[0]).to.deep.equal(['/backup']);
    expect(runCommand.firstCall.args[1]).to.include({ runAsRoot: true });
  });

  it('takes a volume with no ignore file as one that ignores nothing', async () => {
    ignores = async () => { throw Object.assign(new Error('none'), { code: 'ENOENT' }); };
    await look.judge(ID, AT);
    expect(linesUsed[0]).to.deep.equal([]);
    expect(runCommand.called).to.equal(false);
  });

  describe('mounts, and holds nothing,', () => {
    const itIs = (name, arrange) => it(name, async () => {
      arrange();
      expect(await look.judge(ID, AT)).to.deep.equal(mounts);
      expect(order).to.deep.equal([]);
    });


    itIs('a volume that holds data', () => { disk = { hasContent: true, readable: true }; });
    itIs('a volume that holds data while syncthing does not answer', () => {
      disk = { hasContent: true, readable: true };
      folders = new Error('connect ECONNREFUSED');
    });
    itIs('a volume that cannot be read', () => { disk = { hasContent: false, readable: false }; });
    itIs('a volume without the marker', () => { marker = false; });
    itIs('a volume syncthing has no folder for', () => { folders = []; });
    itIs('a volume of an app without data', () => { missing = false; });
    itIs('the volume of a copy that is joining', () => { status = { state: 'idle', localFiles: 0, localBytes: 0, receiveOnlyChangedDeletes: 0 }; });
  });


  it('holds a volume whose loss syncthing has already counted as deletions', async () => {
    status = { state: 'idle', localFiles: 0, localBytes: 0, receiveOnlyChangedDeletes: 3 };
    await look.judge(ID, AT);
    expect(order[0]).to.equal(`hold ${ID}`);
  });

  it('takes a figure syncthing did not give as one that may list data', async () => {
    status = { state: 'idle', localFiles: 0, localBytes: null, receiveOnlyChangedDeletes: 0 };
    await look.judge(ID, AT);
    expect(order[0]).to.equal(`hold ${ID}`);
  });

  describe('waits, and holds nothing,', () => {
    const itIs = (name, arrange) => it(name, async () => {
      arrange();
      expect(await look.judge(ID, AT)).to.deep.equal(waits);
      expect(order).to.deep.equal([]);
    });


    itIs('while syncthing does not answer', () => { folders = new Error('connect ECONNREFUSED'); });
    itIs('while the status cannot be read', () => { status = null; });
    itIs('while the status is a paused folder\'s', () => { status = { state: '', localFiles: 0, localBytes: 0 }; });
    itIs('while what is listed cannot be told', () => { missing = null; });
  });


  it('waits while the hold is not stored, and leaves the folder as it is', async () => {
    stored = false;
    expect(await look.judge(ID, AT)).to.deep.equal(waits);
    expect(order).to.deep.equal([`hold ${ID}`]);
  });

  it('waits while the folder is not set to receive', async () => {
    received = { status: 'error', data: { message: 'no answer', httpStatus: null } };
    expect(await look.judge(ID, AT)).to.deep.equal(waits);
  });

  it('mounts when syncthing no longer has the folder', async () => {
    received = { status: 'error', data: { message: 'no such folder', httpStatus: 404 } };
    expect(await look.judge(ID, AT)).to.deep.equal(mounts);
  });

  describe('with the folder paused', () => {
    beforeEach(() => { folders = [{ id: ID, type: 'sendreceive', paused: true }]; });

    it('has the volume mounted while it stays so', async () => {
      expect(await look.judge(ID, AT)).to.deep.equal({ whilePaused: true });
      expect(order).to.deep.equal([]);
    });

    it('mounts holding the folder against every write', async () => {
      const result = await look.mountWhilePaused(ID, async () => { order.push('mount'); return { error: null }; });
      expect(result).to.deep.equal({ error: null });
      expect(order).to.deep.equal([`holding ${ID}`, 'mount']);
    });

    it('does not mount once the folder is unpaused', async () => {
      folders = [{ id: ID, type: 'receiveonly', paused: false }];
      const mount = sinon.stub();
      expect(await look.mountWhilePaused(ID, mount)).to.equal(null);
      expect(mount.called).to.equal(false);
    });
  });
});
