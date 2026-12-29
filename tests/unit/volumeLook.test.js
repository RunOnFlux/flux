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
  let lines;
  let stored;
  let received;
  let order;
  let linesUsed;
  let repaired;
  let replicates;
  let unpause;
  let docker;
  let entries;

  beforeEach(() => {
    folders = [{ id: ID, type: 'sendreceive', paused: false }];
    status = { state: 'error', localFiles: 3, localBytes: 24, receiveOnlyChangedDeletes: 0 };
    missing = true;
    disk = { hasContent: false, readable: true };
    lines = ['/lost+found', '/backup'];
    stored = true;
    repaired = false;
    replicates = null;
    unpause = 'asWritten';
    docker = { reachable: true, running: false };
    entries = new Map();
    received = { status: 'success' };
    order = [];
    linesUsed = [];
    look = proxyquire('../../ZelBack/src/services/appMonitoring/volumeLook', {
      '../../lib/log': { info: () => {}, warn: () => {}, error: () => {} },
      '../syncthingService': { getConfigFolders: async () => { if (folders instanceof Error) throw folders; return folders; } },
      '../appLifecycle/primaryRole': { demoteForSafety: async (id) => { order.push(`receive ${id}`); return received; } },
      '../appManagement/appsRuntimeState': {
        recordVolumeLostItsData: async (id) => { order.push(`hold ${id}`); return stored; },
        holdData: async (id, reason) => { order.push(`hold ${id} ${reason}`); return stored; },
        isFilesystemRepaired: async () => { if (repaired instanceof Error) throw repaired; return repaired; },
        setFilesystemRepaired: async (id, value) => { order.push(`repaired ${value}`); },
        setChangesAreTheApps: async (id, value) => { order.push(`the app's ${value}`); },
      },
      '../appManagement/dataHolds': { DataHold: { VOLUME_REPAIRED: 'volumeRepaired' } },
      '../utils/globalState': { receiveOnlySyncthingAppsCache: { get: (id) => entries.get(id) } },
      '../appQuery/appQueryService': { replicates: async () => replicates },
      './appReconciler': { enqueue: (id) => order.push(`enqueue ${id}`), dockerActual: async () => docker },
      './syncthingFolderWrites': {
        Unpause: { AS_WRITTEN: 'asWritten', AS_RECEIVER: 'asReceiver', WAIT: 'wait' },
        judgePausedVolume: async (id, { at }) => { order.push(`paused ${id} ${at}`); return unpause; },
        exclusive: async (ids, work) => { order.push(`holding ${ids}`); return work(); },
      },
      './volumeContents': {
        linesOnVolume: async (at) => (at === AT ? lines : undefined),
        checkDirectoryHasSyncScopedContent: async (at, given) => { linesUsed.push(given); return at === AT ? disk : null; },
      },
      './syncthingFolderStateMachine': {
        getFolderSyncCompletion: async () => status,
        indexedDataMissing: async (id, at, given, readLines) => { linesUsed.push(await readLines()); return { missing }; },
      },
    });
  });

  const mounts = {};
  const held = { held: true };
  const waits = { wait: true };

  it('looks at the volume of a component that replicates by its specification, and of no other, asking syncthing nothing', async () => {
    folders = new Error('connect ECONNREFUSED');
    replicates = true;
    expect(await look.needed(ID)).to.equal(true);
    replicates = false;
    expect(await look.needed(ID)).to.equal(false);
  });

  it('goes by whether syncthing has a folder when the specification cannot be read', async () => {
    expect(await look.needed(ID)).to.equal(true);
    expect(await look.needed('fluxdb_app1')).to.equal(false);
  });

  it('looks at a volume while neither the specification nor syncthing says whether it replicates', async () => {
    folders = new Error('connect ECONNREFUSED');
    expect(await look.needed('fluxdb_app1')).to.equal(true);
  });

  it('holds a volume that lost its data and sets its folder to receive, in that order, before it is mounted', async () => {
    expect(await look.judge(ID, AT)).to.deep.equal(held);
    expect(order).to.deep.equal([`hold ${ID}`, `enqueue ${ID}`, `receive ${ID}`]);
  });

  it('judges the volume by the ignore lines it carries', async () => {
    await look.judge(ID, AT);
    expect(linesUsed).to.deep.equal([['/lost+found', '/backup'], ['/lost+found', '/backup']]);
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
    itIs('a volume whose ignore lines cannot be read', () => { lines = null; });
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
    expect(await look.judge(ID, AT)).to.deep.equal(held);
  });

  describe('with the folder paused', () => {
    beforeEach(() => { folders = [{ id: ID, type: 'sendreceive', paused: true }]; });

    ['asWritten', 'asReceiver'].forEach((verdict) => {
      it(`has the volume judged where it is, and mounted while the folder stays so (${verdict})`, async () => {
        unpause = verdict;
        expect(await look.judge(ID, AT)).to.deep.equal({ whilePaused: true });
        expect(order).to.deep.equal([`paused ${ID} ${AT}`, `enqueue ${ID}`]);
      });
    });

    it('waits while that judge does', async () => {
      unpause = 'wait';
      expect(await look.judge(ID, AT)).to.deep.equal(waits);
    });

    it('asks it nothing of a volume that holds data', async () => {
      disk = { hasContent: true, readable: true };
      expect(await look.judge(ID, AT)).to.deep.equal(mounts);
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

  describe('a volume whose filesystem was repaired', () => {
    const HOLD = [`hold ${ID} volumeRepaired`, `enqueue ${ID}`, `receive ${ID}`, 'repaired false'];
    beforeEach(() => {
      repaired = true;
      disk = { hasContent: true, readable: true };
    });

    it('is held, its changes on record as its app\'s, and on record as repaired until its folder receives', async () => {
      expect(await look.judge(ID, AT)).to.deep.equal(held);
      expect(order).to.deep.equal(['the app\'s true', ...HOLD]);
    });

    [['was sending until its volume went', { heldWhileSending: true }, true], ['was ready', { restarted: true }, true], ['is joining', { restarted: false }, false], ['has no entry', undefined, false]].forEach(([what, entry, theApps]) => {
      it(`holds changes that are ${theApps ? '' : 'not '}its app's when its folder receives and the copy ${what}`, async () => {
        folders = [{ id: ID, type: 'receiveonly', paused: false }];
        if (entry) entries.set(ID, entry);
        await look.judge(ID, AT);
        expect(order).to.deep.equal(theApps ? ['the app\'s true', ...HOLD] : HOLD);
      });
    });

    it('is held as one without its data when it has none', async () => {
      disk = { hasContent: false, readable: true };
      expect(await look.judge(ID, AT)).to.deep.equal(held);
      expect(order).to.deep.equal([`hold ${ID}`, `enqueue ${ID}`, `receive ${ID}`, 'repaired false']);
    });

    it('is no concern of syncthing\'s when it has no folder for it', async () => {
      folders = [];
      expect(await look.judge(ID, AT)).to.deep.equal(mounts);
      expect(order).to.deep.equal(['repaired false']);
    });

    [['syncthing does not answer', () => { folders = new Error('connect ECONNREFUSED'); }],
      ['the hold is not stored', () => { stored = false; }],
      ['its folder is not set to receive', () => { received = { status: 'error', data: { httpStatus: null } }; }]].forEach(([why, arrange]) => {
      it(`waits, on record as repaired, while ${why}`, async () => {
        arrange();
        expect(await look.judge(ID, AT)).to.deep.equal(waits);
        expect(order).to.not.include('repaired false');
      });
    });

    it('is not judged while whether it was repaired cannot be read', async () => {
      repaired = new Error('database down');
      expect(await look.judge(ID, AT).then(() => 'judged', (error) => error.message)).to.equal('database down');
    });
  });

  describe('a volume this process finds mounted', () => {
    it('is judged as any other when its container does not run', async () => {
      expect(await look.judgeMounted(ID, AT)).to.deep.equal(held);
      expect(order[0]).to.equal(`hold ${ID}`);
    });

    [['runs', { reachable: true, running: true }], ['is frozen', { reachable: true, running: false, paused: true }]].forEach(([what, actual]) => {
      it(`is left alone when its container ${what}: what it lacks is the app's doing`, async () => {
        docker = actual;
        expect(await look.judgeMounted(ID, AT)).to.deep.equal(mounts);
        expect(order).to.deep.equal([]);
      });
    });

    [['does not answer', { reachable: false }], ['cannot say', { reachable: true, indeterminate: true }]].forEach(([what, actual]) => {
      it(`waits while docker ${what}`, async () => {
        docker = actual;
        expect(await look.judgeMounted(ID, AT)).to.deep.equal(waits);
      });
    });
  });
});
