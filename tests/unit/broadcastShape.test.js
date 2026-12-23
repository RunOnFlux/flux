const { expect } = require('chai');
const { wellFormed, isAppRunningEntry, FIXED_SIZE_MAX_BYTES } = require('../../ZelBack/src/services/utils/broadcastShape');

const without = (data, field) => Object.fromEntries(Object.entries(data).filter(([key]) => key !== field));

const HASH = 'a'.repeat(64);

describe('broadcastShape', () => {
  const broadcastedAt = 1793960000000;
  const ip = '1.2.3.4:16127';
  const running = {
    type: 'fluxapprunning', version: 2, ip, broadcastedAt, osUptime: 10, staticIp: true, apps: [{ name: 'a', hash: HASH, runningSince: '2026-11-01T00:00:00.000Z' }],
  };
  const shapes = {
    running,
    installing: {
      type: 'fluxappinstalling', version: 1, ip, broadcastedAt, name: 'a',
    },
    'install error': {
      type: 'fluxappinstallingerror', version: 1, ip, broadcastedAt, name: 'a', hash: 'h', error: 'failed',
    },
    removed: {
      type: 'fluxappremoved', version: 1, ip, broadcastedAt, appName: 'a',
    },
    'removed together': {
      type: 'fluxappremoved', version: 2, ip, broadcastedAt, apps: ['a', 'b'],
    },
    sigterm: {
      type: 'fluxnodesigterm', version: 1, ip, broadcastedAt,
    },
    'ip changed': {
      type: 'fluxipchanged', version: 1, oldIP: ip, newIP: '1.2.3.5:16127', broadcastedAt,
    },
    'session revocation': {
      type: 'fluxsessionrevoke', version: 1, line: 'flux-session-revoke v1 network=mainnet fluxid=F before=1', sig: 'sig', broadcastedAt,
    },
    'app instruction': {
      type: 'fluxappinstruction', version: 1, line: 'flux-app-instruction v1 ...', sig: 'sig', broadcastedAt,
    },
    'delegate\'s app instruction': {
      type: 'fluxappinstruction', version: 1, line: 'flux-app-instruction v1 ...', sig: 'sig', delegation: 'flux-delegation v1 ...', 'delegation-sig': 'dsig', broadcastedAt,
    },
    'node operator': {
      type: 'fluxnodeoperator', version: 1, socketAddress: ip, operator: '1Cpzm1R1s8NCBtMr1aUqwfbXDH67BC3dYv', broadcastedAt,
    },
    'node operator naming an Ethereum address': {
      type: 'fluxnodeoperator', version: 1, socketAddress: ip, operator: '0x52908400098527886E0F7030069857D2E4169EE7', broadcastedAt,
    },
    'node operator naming none': {
      type: 'fluxnodeoperator', version: 1, socketAddress: ip, operator: null, broadcastedAt,
    },
  };

  const instruction = shapes['app instruction'];
  [
    ['a delegation without its signature', { ...instruction, delegation: 'flux-delegation v1 ...' }],
    ['a delegation signature without its delegation', { ...instruction, 'delegation-sig': 'dsig' }],
    ['a field no instruction carries', { ...instruction, owner: 'F' }],
    ['a signature that is not text', { ...instruction, sig: { $ne: '' } }],
    ['more than an instruction and a delegation can be', { ...instruction, line: 'x'.repeat(4096) }],
  ].forEach(([name, data]) => {
    it(`refuses an app instruction with ${name}`, () => {
      expect(wellFormed(data)).to.equal(false);
    });
  });

  describe('a node operator announcement', () => {
    const operator = shapes['node operator'];
    [
      ['an operator that is not a signing identity', { ...operator, operator: 'not-a-flux-id' }],
      ['an operator whose checksum fails', { ...operator, operator: '1Cpzm1R1s8NCBtMr1aUqwfbXDH67BC3dYw' }],
      ['an operator left out', without(operator, 'operator')],
      ['an address that is not a socket address', { ...operator, socketAddress: 'node.example' }],
      ['an ip in place of a socketAddress', { ...without(operator, 'socketAddress'), ip }],
      ['a field it does not carry', { ...operator, apps: [] }],
      ['a version it does not know', { ...operator, version: 2 }],
    ].forEach(([name, data]) => {
      it(`refuses ${name}`, () => {
        expect(wellFormed(data)).to.equal(false);
      });
    });
  });

  it('refuses a version 1 running message, which names one app', () => {
    expect(wellFormed({
      type: 'fluxapprunning', version: 1, ip, broadcastedAt, name: 'a', hash: 'h',
    })).to.equal(false);
  });

  Object.entries(shapes).forEach(([name, data]) => {
    it(`takes a ${name} message`, () => {
      expect(wellFormed(data)).to.equal(true);
    });

    it(`refuses a ${name} message whose time is not a number`, () => {
      expect(wellFormed({ ...data, broadcastedAt: { $add: [1, 2] } })).to.equal(false);
    });
  });

  [
    ['an address that is not text', { ...running, ip: { $ne: '' } }],
    ['an uptime that is not a number', { ...running, osUptime: { $add: [1, 2] } }],
    ['a static flag that is not a flag', { ...running, staticIp: '$ip' }],
    ['a running message with a field no running message carries', { ...running, runningSince: '2026-11-01T00:00:00.000Z' }],
    ['a running message without its uptime', without(running, 'osUptime')],
    ['a running message without its static flag', without(running, 'staticIp')],
    ['an app whose running time is not text', { ...running, apps: [{ name: 'a', hash: HASH, runningSince: 5 }] }],
    ['an app without a hash', { ...running, apps: [...running.apps, { name: 'b', runningSince: '2026-11-01T00:00:00.000Z' }] }],
    ['an app with an empty hash', { ...running, apps: [{ ...running.apps[0], hash: '' }] }],
    ['an app with a field no app carries', { ...running, apps: [{ ...running.apps[0], extra: 1 }] }],
    ['an app that is not an object', { ...running, apps: [...running.apps, 'b'] }],
    ['a running message naming more apps than a node may hold', { ...running, apps: Array.from({ length: 201 }, () => running.apps[0]) }],
    ['a version 1 removal with a field no removal carries', { ...shapes.removed, apps: 'x' }],
    ['a version 1 removal naming its app as a list', { ...shapes.removed, apps: ['a'] }],
    ['a version 2 removal with a field no removal carries', { ...shapes['removed together'], appName: 'a' }],
    ['a removal of an unknown version', { ...shapes.removed, version: 3 }],
    ['an app whose name is not an app\'s name', { ...running, apps: [{ ...running.apps[0], name: 'bad name' }] }],
    ['an app whose name is longer than an app\'s may be', { ...running, apps: [{ ...running.apps[0], name: 'a'.repeat(64) }] }],
    ['an app whose hash is not a specification\'s hash', { ...running, apps: [{ ...running.apps[0], hash: 'h' }] }],
    ['an app whose running time is not as toISOString writes it', { ...running, apps: [{ ...running.apps[0], runningSince: '2026-11-01' }] }],
    ['a running message from an address that is not a node\'s', { ...running, ip: 'x'.repeat(2000) }],
    ['a removal naming an app by a name no app may have', { ...shapes.removed, appName: '-a' }],
    ['a removal together naming an app by a name no app may have', { ...shapes['removed together'], apps: ['a', 'a'.repeat(64)] }],
    ['a removal from an address that is not a node\'s', { ...shapes['removed together'], ip: 'not an address' }],
    ['apps that are not a list', { ...running, apps: {} }],
    ['an unknown version', { ...running, version: 3 }],
    ['an install error that is not text', { ...shapes['install error'], error: { $add: [1, 2] } }],
    ['a removal naming no app', { ...shapes['removed together'], apps: [] }],
    ['a removal naming an app that is not text', { ...shapes['removed together'], apps: ['a', { $ne: '' }] }],
    ['a removal naming more apps than a node may hold', { ...shapes['removed together'], apps: Array.from({ length: 201 }, (_, i) => `app${i}`) }],
  ].forEach(([name, data]) => {
    it(`refuses ${name}`, () => {
      expect(wellFormed(data)).to.equal(false);
    });
  });

  it('takes an app\'s name of the longest an app\'s may be', () => {
    expect(wellFormed({ ...running, apps: [{ ...running.apps[0], name: 'a'.repeat(63) }] })).to.equal(true);
    expect(wellFormed({ ...shapes['removed together'], apps: ['a'.repeat(63), 'b-c'] })).to.equal(true);
  });

  it('takes an app entry that is a name, a hash and a running time, and no field it does not know', () => {
    expect(isAppRunningEntry(running.apps[0])).to.equal(true);
    expect(isAppRunningEntry({ name: 'a', hash: HASH })).to.equal(false);
    expect(isAppRunningEntry({ ...running.apps[0], state: 'active' })).to.equal(false);
    expect(isAppRunningEntry(null)).to.equal(false);
    expect(isAppRunningEntry(['a', 'h', 't'])).to.equal(false);
  });

  describe('what a node reports of an app\'s instructions', () => {
    const entry = running.apps[0];

    it('takes each field alone and all of them together', () => {
      expect(isAppRunningEntry({ ...entry, instructionsApplied: 1796119200000 })).to.equal(true);
      expect(isAppRunningEntry({ ...entry, instructionsOverridden: 1796119500000 })).to.equal(true);
      expect(isAppRunningEntry({ ...entry, ownerStopped: ['web', 'db'] })).to.equal(true);
      expect(wellFormed({
        ...running,
        apps: [{
          ...entry, instructionsApplied: 1796119200000, instructionsOverridden: 1796119500000, ownerStopped: ['web'],
        }],
      })).to.equal(true);
    });

    [
      ['a date that is not a whole number', { instructionsApplied: 1.5 }],
      ['a date given as text', { instructionsApplied: '1796119200000' }],
      ['a date of zero', { instructionsOverridden: 0 }],
      ['no stopped components', { ownerStopped: [] }],
      ['a stopped component named twice', { ownerStopped: ['web', 'web'] }],
      ['a stopped component that is not a name', { ownerStopped: ['web', { $ne: '' }] }],
      ['more stopped components than an app has', { ownerStopped: Array.from({ length: 11 }, (_, i) => `c${i}`) }],
    ].forEach(([name, fields]) => {
      it(`refuses ${name}`, () => {
        expect(isAppRunningEntry({ ...entry, ...fields })).to.equal(false);
      });
    });
  });

  ['sigterm', 'ip changed'].forEach((name) => {
    it(`refuses a ${name} message over the fixed size, and takes one at it`, () => {
      const data = shapes[name];
      const room = FIXED_SIZE_MAX_BYTES - JSON.stringify({ ...data, padding: '' }).length;
      expect(wellFormed({ ...data, padding: 'x'.repeat(room) })).to.equal(true);
      expect(wellFormed({ ...data, padding: 'x'.repeat(room + 1) })).to.equal(false);
    });
  });

  describe('a session revocation', () => {
    const revocation = shapes['session revocation'];

    it('refuses one with a field missing, a field more, an empty line or signature, or another version', () => {
      expect(wellFormed(without(revocation, 'sig'))).to.equal(false);
      expect(wellFormed({ ...revocation, extra: 1 })).to.equal(false);
      expect(wellFormed({ ...revocation, line: '' })).to.equal(false);
      expect(wellFormed({ ...revocation, sig: 7 })).to.equal(false);
      expect(wellFormed({ ...revocation, version: 2 })).to.equal(false);
    });

    it('refuses one over the fixed size, and takes one at it', () => {
      const room = FIXED_SIZE_MAX_BYTES - JSON.stringify({ ...revocation, line: '' }).length;
      expect(wellFormed({ ...revocation, line: 'x'.repeat(room) })).to.equal(true);
      expect(wellFormed({ ...revocation, line: 'x'.repeat(room + 1) })).to.equal(false);
    });
  });

  describe('an app message', () => {
    const appMessage = {
      type: 'fluxappregister', version: 1, appSpecifications: { name: 'a' }, hash: 'a'.repeat(64), timestamp: broadcastedAt, signature: 'sig',
    };

    it('takes one, which carries no time of its own', () => {
      expect(wellFormed(appMessage)).to.equal(true);
      ['zelappregister', 'zelappupdate', 'fluxappupdate'].forEach((type) => expect(wellFormed({ ...appMessage, type }), type).to.equal(true));
    });

    [
      ['a hash that is a query', { hash: { $regex: '(a+)+$' } }],
      ['no hash', { hash: undefined }],
      ['a signature that is not text', { signature: { $ne: null } }],
      ['a version that is not a number', { version: '1' }],
      ['a time that is not a number', { timestamp: { $add: [1, 2] } }],
      ['no specification', { appSpecifications: null }],
    ].forEach(([name, change]) => {
      it(`refuses one with ${name}`, () => {
        expect(wellFormed({ ...appMessage, ...change })).to.equal(false);
      });
    });
  });

  it('holds no opinion of a type it does not know', () => {
    expect(wellFormed({ type: 'fluxapprequest', version: 1, hash: 'h' })).to.equal(true);
    expect(wellFormed({ type: 'constructor' })).to.equal(true);
  });
});
