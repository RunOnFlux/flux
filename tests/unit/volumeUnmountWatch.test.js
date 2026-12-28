const { expect } = require('chai');
const sinon = require('sinon');
const { EventEmitter } = require('node:events');
const proxyquire = require('proxyquire').noCallThru();

describe('volumeUnmountWatch tests', () => {
  const unmount = (target) => `ACTION="umount" TARGET="${target}"`;
  let clock;
  let children;
  let spawn;
  let unmountWatch;
  let callbacks;

  beforeEach(() => {
    clock = sinon.useFakeTimers();
    children = [];
    spawn = sinon.stub().callsFake(() => {
      const child = new EventEmitter();
      child.stdout = Object.assign(new EventEmitter(), { setEncoding: sinon.stub() });
      child.kill = sinon.stub();
      children.push(child);
      return child;
    });
    callbacks = { onUnmount: sinon.stub(), onRestarted: sinon.stub() };
    unmountWatch = proxyquire('../../ZelBack/src/services/utils/volumeUnmountWatch', {
      'node:child_process': { spawn },
      '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      './appConstants': { appsFolderPath: '/apps' },
    });
    unmountWatch.start(callbacks);
  });

  afterEach(() => {
    unmountWatch.stop();
    clock.restore();
    sinon.restore();
  });

  const latest = () => children[children.length - 1];
  const says = (text) => latest().stdout.emit('data', text);

  it('watches the whole mount table with one process', () => {
    unmountWatch.start(callbacks);
    sinon.assert.calledOnce(spawn);
    expect(spawn.firstCall.args.slice(0, 2)).to.deep.equal(['findmnt', ['--poll=umount', '--pairs', '--output', 'ACTION,TARGET']]);
  });

  // One short of memory throws its error; one short of files emits it, with no output to read.
  [
    ['throws', () => { throw new Error('spawn ENOMEM'); }],
    ['has no output', () => { const child = Object.assign(new EventEmitter(), { kill: sinon.stub() }); Promise.resolve().then(() => child.emit('error', new Error('spawn EMFILE'))); return child; }],
  ].forEach(([how, unstartable]) => {
    it(`watches once it can when the process that watches ${how} as it starts`, async () => {
      unmountWatch.stop();
      const watches = spawn.callCount;
      spawn.onCall(watches).callsFake(unstartable);

      unmountWatch.start(callbacks);
      await Promise.resolve();
      sinon.assert.callCount(spawn, watches + 1);
      clock.tick(1000);

      sinon.assert.callCount(spawn, watches + 2);
      says(unmount('/apps/fluxdb_App'));
      sinon.assert.calledOnceWithExactly(callbacks.onUnmount, 'fluxdb_App');
    });
  });

  it('tells of each volume unmounted, with or without a newline after each', () => {
    says(unmount('/apps/fluxdb_App'));
    says(`${unmount('/apps/fluxweb_App')}\n${unmount('/apps/fluxApp2')}\n`);
    expect(callbacks.onUnmount.args).to.deep.equal([['fluxdb_App'], ['fluxweb_App'], ['fluxApp2']]);
  });

  it('tells once of a change that arrives in two pieces', () => {
    const text = unmount('/apps/fluxdb_App');
    says(text.slice(0, 25));
    sinon.assert.notCalled(callbacks.onUnmount);
    says(text.slice(25));
    says(unmount('/other'));
    sinon.assert.calledOnceWithExactly(callbacks.onUnmount, 'fluxdb_App');
  });

  it('takes nothing from mounts that are not a volume\'s', () => {
    ['/dat', '/apps', '/apps/fluxdb_App/appdata', '/elsewhere/fluxdb_App'].forEach((target) => says(unmount(target)));
    sinon.assert.notCalled(callbacks.onUnmount);
  });

  it('is set again when its process ends, and tells its caller of the gap', () => {
    latest().emit('spawn');
    sinon.assert.notCalled(callbacks.onRestarted);
    latest().emit('exit', null, 'SIGKILL');
    clock.tick(999);
    sinon.assert.calledOnce(spawn);
    clock.tick(1);
    sinon.assert.calledTwice(spawn);
    sinon.assert.notCalled(callbacks.onRestarted);
    latest().emit('spawn');
    sinon.assert.calledOnce(callbacks.onRestarted);
    says(unmount('/apps/fluxdb_App'));
    sinon.assert.calledOnceWithExactly(callbacks.onUnmount, 'fluxdb_App');
  });

  it('is set again once for a process that both fails and ends', () => {
    latest().emit('error', new Error('ENOENT'));
    latest().emit('exit', 1, null);
    clock.tick(60000);
    sinon.assert.calledTwice(spawn);
  });

  it('is set again ever later, up to five minutes, until it has told of something', () => {
    const delays = [1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300];
    delays.forEach((seconds, k) => {
      latest().emit('exit', 1, null);
      clock.tick(seconds * 1000 - 1);
      expect(spawn.callCount, `start ${k + 2}, before ${seconds} s`).to.equal(k + 1);
      clock.tick(1);
      expect(spawn.callCount, `start ${k + 2}, at ${seconds} s`).to.equal(k + 2);
    });
    says(unmount('/dat'));
    latest().emit('exit', 1, null);
    clock.tick(1000);
    expect(spawn.callCount).to.equal(delays.length + 2);
  });

  it('ends its process when stopped, and starts no other', () => {
    const only = latest();
    unmountWatch.stop();
    sinon.assert.calledOnce(only.kill);
    only.emit('exit', null, 'SIGTERM');
    clock.tick(600000);
    sinon.assert.calledOnce(spawn);
  });

  it('starts no other when stopped while it waits to', () => {
    latest().emit('exit', 1, null);
    unmountWatch.stop();
    clock.tick(600000);
    sinon.assert.calledOnce(spawn);
  });
});
