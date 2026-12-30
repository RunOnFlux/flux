const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

const ID = 'fluxweb_app1';
const AT = '/test/look/fluxweb_app1';

describe('volumeLook', () => {
  let look;
  let folders;
  let disk;
  let lines;
  let stored;
  let paused;
  let order;
  let linesUsed;
  let repaired;
  let replicates;
  let unpause;
  let docker;
  let entries;

  beforeEach(() => {
    folders = [{ id: ID, type: 'sendreceive', paused: false }];
    disk = { hasContent: false, readable: true };
    lines = ['/lost+found', '/backup'];
    stored = true;
    repaired = false;
    replicates = null;
    unpause = 'asReceiver';
    docker = { reachable: true, running: false };
    entries = new Map();
    paused = { status: 'success' };
    order = [];
    linesUsed = [];
    look = proxyquire('../../ZelBack/src/services/appMonitoring/volumeLook', {
      '../../lib/log': { info: () => {}, warn: () => {}, error: () => {} },
      '../syncthingService': { getConfigFolders: async () => { if (folders instanceof Error) throw folders; return folders; } },
      '../appLifecycle/primaryRole': {
        // as the write does: the folder receives and is paused, and its record says whether it was sending
        pauseForVolumeAway: async (id) => {
          order.push(`pause ${id}`);
          if (paused.status === 'success') {
            const folder = folders.find((held) => held.id === id);
            entries.set(id, { numberOfExecutions: 0, heldWhileSending: folder.type === 'sendreceive' || entries.get(id)?.heldWhileSending === true });
            Object.assign(folder, { type: 'receiveonly', paused: true });
          }
          return paused;
        },
      },
      '../appManagement/appsRuntimeState': {
        holdData: async (id, reason) => { order.push(`hold ${id} ${reason}`); return stored; },
        isFilesystemRepaired: async () => { if (repaired instanceof Error) throw repaired; return repaired; },
        setFilesystemRepaired: async (id, value) => { order.push(`repaired ${value}`); },
        setChangesAreTheApps: async (id, value) => { order.push(`the app's ${value}`); },
      },
      '../appManagement/dataHolds': { DataHold: { VOLUME_REPAIRED: 'volumeRepaired' } },
      '../utils/globalState': { receiveOnlySyncthingAppsCache: { get: (id) => entries.get(id) } },
      '../appQuery/appQueryService': { replicates: async () => replicates },
      './appReconciler': {
        enqueue: (id) => order.push(`enqueue ${id}`),
        dockerActual: async () => docker,
        setControllerDesired: (id, state) => order.push(`${state} ${id}`),
      },
      './syncthingFolderWrites': {
        Unpause: { AS_WRITTEN: 'asWritten', AS_RECEIVER: 'asReceiver', WAIT: 'wait' },
        judgePausedVolume: async (id, { at }) => { order.push(`judge ${id} ${at}`); return unpause; },
        exclusive: async (ids, work) => { order.push(`holding ${ids}`); return work(); },
      },
      './volumeContents': {
        linesOnVolume: async (at) => (at === AT ? lines : undefined),
        checkDirectoryHasSyncScopedContent: async (at, given) => { linesUsed.push(given); return at === AT ? disk : null; },
      },
    });
  });

  const mounts = {};
  const whilePaused = { whilePaused: true };
  const heldWhilePaused = { whilePaused: true, held: true };
  const waits = { wait: true };
  const PAUSE = [`pause ${ID}`, `stopped ${ID}`];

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

  it('pauses the folder of a volume without data and has its component stopped, then has it judged, and is mounted while the folder stays paused', async () => {
    expect(await look.judge(ID, AT)).to.deep.equal(heldWhilePaused);
    expect(order).to.deep.equal([...PAUSE, `judge ${ID} ${AT}`, `enqueue ${ID}`]);
  });

  it('judges the volume by the ignore lines it carries', async () => {
    await look.judge(ID, AT);
    expect(linesUsed).to.deep.equal([['/lost+found', '/backup']]);
  });

  describe('mounts, and touches no folder,', () => {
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
    itIs('a volume that holds data and whose folder is paused', () => {
      disk = { hasContent: true, readable: true };
      folders = [{ id: ID, type: 'sendreceive', paused: true }];
    });
    itIs('a volume that cannot be read', () => { disk = { hasContent: false, readable: false }; });
    itIs('a volume whose ignore lines cannot be read', () => { lines = null; });
    itIs('a volume syncthing has no folder for', () => { folders = []; });
  });

  describe('waits', () => {
    it('while syncthing does not answer, and touches no folder', async () => {
      folders = new Error('connect ECONNREFUSED');
      expect(await look.judge(ID, AT)).to.deep.equal(waits);
      expect(order).to.deep.equal([]);
    });

    it('while the folder cannot be paused, and has nothing judged or stopped', async () => {
      paused = { status: 'error', data: { message: 'no answer' } };
      expect(await look.judge(ID, AT)).to.deep.equal(waits);
      expect(order).to.deep.equal([`pause ${ID}`]);
    });

    it('while the judge of the paused folder does: what was found is not stored, or docker does not say', async () => {
      unpause = 'wait';
      expect(await look.judge(ID, AT)).to.deep.equal(waits);
      expect(order).to.deep.equal([...PAUSE, `judge ${ID} ${AT}`]);
    });
  });

  describe('with the folder paused already', () => {
    beforeEach(() => { folders = [{ id: ID, type: 'sendreceive', paused: true }]; });

    it('has the volume judged where it is, pausing and stopping nothing again', async () => {
      expect(await look.judge(ID, AT)).to.deep.equal(heldWhilePaused);
      expect(order).to.deep.equal([`judge ${ID} ${AT}`, `enqueue ${ID}`]);
    });

    it('waits while that judge does', async () => {
      unpause = 'wait';
      expect(await look.judge(ID, AT)).to.deep.equal(waits);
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
    const HOLD = [`hold ${ID} volumeRepaired`, `enqueue ${ID}`, 'repaired false'];
    beforeEach(() => {
      repaired = true;
      disk = { hasContent: true, readable: true };
    });

    it('has its folder paused though it holds data, is held with its changes on record as its app\'s, and is mounted while the folder stays paused', async () => {
      expect(await look.judge(ID, AT)).to.deep.equal(whilePaused);
      expect(order).to.deep.equal([...PAUSE, 'the app\'s true', ...HOLD]);
    });

    [
      ['was sending until its volume went', { type: 'receiveonly', paused: true }, { heldWhileSending: true }, true],
      ['was ready', { type: 'receiveonly', paused: true }, { restarted: true }, true],
      ['sends, paused since its node started', { type: 'sendreceive', paused: true }, undefined, true],
      ['is joining', { type: 'receiveonly', paused: true }, { restarted: false }, false],
      ['receives and has no record', { type: 'receiveonly', paused: true }, undefined, false],
      ['receives, and is paused by this look', { type: 'receiveonly', paused: false }, undefined, false],
    ].forEach(([what, folder, entry, theApps]) => {
      it(`holds changes that are ${theApps ? '' : 'not '}its app's when the copy ${what}`, async () => {
        folders = [{ id: ID, ...folder }];
        if (entry) entries.set(ID, entry);
        await look.judge(ID, AT);
        expect(order.filter((step) => !PAUSE.includes(step))).to.deep.equal(theApps ? ['the app\'s true', ...HOLD] : HOLD);
      });
    });

    it('is held as one without its data, and not as a repaired one, when it has none', async () => {
      disk = { hasContent: false, readable: true };
      expect(await look.judge(ID, AT)).to.deep.equal(heldWhilePaused);
      expect(order).to.deep.equal([...PAUSE, `judge ${ID} ${AT}`, `enqueue ${ID}`, 'repaired false']);
    });

    it('is no concern of syncthing\'s when it has no folder for it', async () => {
      folders = [];
      expect(await look.judge(ID, AT)).to.deep.equal(mounts);
      expect(order).to.deep.equal(['repaired false']);
    });

    [['syncthing does not answer', () => { folders = new Error('connect ECONNREFUSED'); }],
      ['its folder cannot be paused', () => { paused = { status: 'error', data: { message: 'no answer' } }; }],
      ['the hold is not stored', () => { stored = false; }]].forEach(([why, arrange]) => {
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
      expect(await look.judgeMounted(ID, AT)).to.deep.equal(heldWhilePaused);
      expect(order).to.deep.equal([...PAUSE, `judge ${ID} ${AT}`, `enqueue ${ID}`]);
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
