const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');
const { APP_INSTRUCTION_LINE, DELEGATION_LINE, buildLine } = require('@runonflux/flux-spec');
const { newNonce } = require('@runonflux/flux-spec-crypto');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const verificationHelperUtils = require('../../ZelBack/src/services/verificationHelperUtils');
const appInstructionStore = require('../../ZelBack/src/services/appInstructions/appInstructionStore');
const { requireMongo, releaseMongo } = require('./dbTestHelper');

const REGISTRATION = 'a'.repeat(64);
const OTHER_REGISTRATION = 'b'.repeat(64);
const OWNER = '0x2cfd8a12c3c2f71cf05ebdee6a8e57f99f4e6393';
const NEW_OWNER = '0x1111111111111111111111111111111111111111';
const DELEGATE = '0x2222222222222222222222222222222222222222';
const TEAM = '0x3333333333333333333333333333333333333333';
const APP = { name: 'MyApp', owner: OWNER };

const records = () => dbHelper.databaseConnection().db(config.database.appsglobal.database)
  .collection(config.database.appsglobal.collections.appInstructions);

/** A verified instruction as verifyAppInstruction answers, and the signed form it came from. */
function instruction({
  change = 'stopped', date = 1000, component = null, signer = OWNER, force = false,
  registration = REGISTRATION, sig = `sig ${change} ${date}`, delegation,
} = {}) {
  const verified = {
    ok: true, signer, app: 'myapp', registration, component, change, force, date,
  };
  const line = buildLine(APP_INSTRUCTION_LINE, {
    network: 'mainnet', fluxid: signer, app: 'myapp', registration, component: component ?? undefined, change, force, date,
  });
  const signed = { line, sig, ...(delegation ? { delegation, 'delegation-sig': `dsig ${delegation}` } : {}) };
  return [verified, signed];
}

const record = (...args) => appInstructionStore.recordInstruction(...instruction(...args), APP);

describe('app instruction store', () => {
  after(releaseMongo);

  before(async () => {
    await requireMongo();
    await records().createIndex({ name: 1 }, { unique: true });
  });

  beforeEach(async () => {
    await records().deleteMany({});
    sinon.stub(verificationHelperUtils, 'fluxSupportTeamZelids').returns([TEAM]);
  });

  afterEach(() => {
    sinon.restore();
  });

  it('keeps each app\'s newest run state, for the whole app and for each component, as the signed instruction and its date', async () => {
    expect(await record({ change: 'stopped', date: 1000, force: true })).to.equal('recorded');
    expect(await record({ change: 'running', date: 1500, component: 'web' })).to.equal('recorded');
    const held = await appInstructionStore.instructionRecord('MyApp');
    expect(held).to.include({ name: 'MyApp', registration: REGISTRATION, owner: OWNER });
    const [, stop] = instruction({ change: 'stopped', date: 1000, force: true });
    expect(held.app.runState).to.deep.equal({ date: 1000, line: stop.line, sig: stop.sig });
    expect(held.components.web.runState.date).to.equal(1500);
    expect(held.receivedAt).to.be.instanceOf(Date);
  });

  it('replaces an instruction only with one dated later, whatever order they arrive in', async () => {
    expect(await record({ change: 'running', date: 2000 })).to.equal('recorded');
    expect(await record({ change: 'stopped', date: 1000 })).to.equal('held');
    expect(await record({ change: 'running', date: 2000 })).to.equal('held');
    expect((await appInstructionStore.instructionRecord('MyApp')).app.runState.date).to.equal(2000);
    expect(await record({ change: 'stopped', date: 3000 })).to.equal('recorded');
    expect((await appInstructionStore.instructionRecord('MyApp')).app.runState.date).to.equal(3000);
  });

  it('settles two instructions at the same millisecond by the greater signature, in either order', async () => {
    const low = { change: 'running', date: 5000, sig: 'AAA' };
    const high = { change: 'stopped', date: 5000, sig: 'BBB' };
    expect(await record(low)).to.equal('recorded');
    expect(await record(high)).to.equal('recorded');
    expect(await record(low)).to.equal('held');
    await records().deleteMany({});
    expect(await record(high)).to.equal('recorded');
    expect(await record(low)).to.equal('held');
    expect((await appInstructionStore.instructionRecord('MyApp')).app.runState.sig).to.equal('BBB');
  });

  it('keeps one of each one-off beside the run state, ordered on its own', async () => {
    await record({ change: 'stopped', date: 1000 });
    expect(await record({ change: 'restart', date: 900 })).to.equal('recorded');
    expect(await record({ change: 'redeploy', date: 1100 })).to.equal('recorded');
    expect(await record({ change: 'bounce', date: 1200 })).to.equal('recorded');
    expect(await record({ change: 'reinstall', date: 1300 })).to.equal('recorded');
    expect(await record({ change: 'remove', date: 1400 })).to.equal('recorded');
    expect(await record({ change: 'restart', date: 800 })).to.equal('held');
    const held = await appInstructionStore.instructionRecord('MyApp');
    expect(appInstructionStore.current(held.app)).to.have.all.keys('runState', 'restart', 'redeploy', 'bounce', 'reinstall', 'remove');
    expect(held.app.runState.date).to.equal(1000);
    expect(held.app.restart.date).to.equal(900);
    expect(held.app.redeploy.date).to.equal(1100);
    expect(held.app.bounce.date).to.equal(1200);
    expect(held.app.reinstall.date).to.equal(1300);
    expect(held.app.remove.date).to.equal(1400);
  });

  it('keeps a delegate\'s delegation with its instruction', async () => {
    await record({ signer: DELEGATE, delegation: 'flux-delegation v1 ...' });
    const [, signed] = instruction({ signer: DELEGATE });
    expect((await appInstructionStore.instructionRecord('MyApp')).app.runState).to.deep.equal({
      date: 1000, line: signed.line, sig: signed.sig, delegation: 'flux-delegation v1 ...', 'delegation-sig': 'dsig flux-delegation v1 ...',
    });
  });

  it('gives every instruction a record holds as signed, for the whole app and each component', async () => {
    await record({ change: 'stopped', date: 1000 });
    await record({ change: 'restart', date: 1100 });
    await record({
      change: 'running', date: 1200, component: 'web', signer: DELEGATE, delegation: 'd',
    });
    const signed = appInstructionStore.signedInstructions(await appInstructionStore.instructionRecord('MyApp'));
    expect(signed).to.deep.equal([
      instruction({ change: 'stopped', date: 1000 })[1],
      instruction({ change: 'restart', date: 1100 })[1],
      instruction({
        change: 'running', date: 1200, component: 'web', signer: DELEGATE, delegation: 'd',
      })[1],
    ]);
  });

  describe('a delegate\'s instructions', () => {
    const ID = newNonce();
    const OTHER_ID = newNonce();
    const delegationLine = (id) => buildLine(DELEGATION_LINE, {
      network: 'mainnet', fluxid: OWNER, to: DELEGATE, app: 'myapp', scope: 'control', id, issued: 100, expires: 100000,
    });
    const byDelegate = (fields, id = ID) => ({ signer: DELEGATE, delegation: delegationLine(id), ...fields });
    const runStates = async () => (await appInstructionStore.instructionRecord('MyApp')).app.held.runState.map((each) => each.date);

    it('are held beside the owner\'s newest, and the newest of them all is current', async () => {
      await record({ change: 'stopped', date: 1000 });
      expect(await record(byDelegate({ change: 'running', date: 2000 }))).to.equal('recorded');
      expect(await runStates()).to.have.members([1000, 2000]);
      expect((await appInstructionStore.instructionRecord('MyApp')).app.runState.date).to.equal(2000);
    });

    it('older than the owner\'s newest are not held', async () => {
      await record({ change: 'stopped', date: 3000 });
      expect(await record(byDelegate({ change: 'running', date: 2000 }))).to.equal('held');
      expect(await runStates()).to.deep.equal([3000]);
    });

    it('are let go once the owner gives a newer one', async () => {
      await record({ change: 'stopped', date: 1000 });
      await record(byDelegate({ change: 'running', date: 2000 }));
      await record({ change: 'stopped', date: 3000 });
      expect(await runStates()).to.deep.equal([3000]);
    });

    it('dated from a revocation\'s cut are dropped, and the owner\'s is current again', async () => {
      await record({ change: 'stopped', date: 1000 });
      await record(byDelegate({ change: 'running', date: 2000 }));
      expect(await appInstructionStore.dropDelegation(OWNER, ID, 2000)).to.deep.equal(['MyApp']);
      const held = await appInstructionStore.instructionRecord('MyApp');
      expect(held.app.runState.date).to.equal(1000);
      expect(held.app.held.runState.map((each) => each.date)).to.deep.equal([1000]);
    });

    it('dated before the cut, or under another delegation, stay', async () => {
      await record({ change: 'stopped', date: 1000 });
      await record(byDelegate({ change: 'running', date: 2000 }));
      await record(byDelegate({ change: 'restart', date: 2500 }, OTHER_ID));
      expect(await appInstructionStore.dropDelegation(OWNER, ID, 2001)).to.deep.equal([]);
      expect(await appInstructionStore.dropDelegation(OWNER, newNonce(), 0)).to.deep.equal([]);
      const held = await appInstructionStore.instructionRecord('MyApp');
      expect(held.app.runState.date).to.equal(2000);
      expect(held.app.restart.date).to.equal(2500);
    });

    it('that were the only ones of their kind leave the kind empty when dropped', async () => {
      await record(byDelegate({ change: 'redeploy', date: 2000 }));
      await appInstructionStore.dropDelegation(OWNER, ID, 0);
      expect(appInstructionStore.current((await appInstructionStore.instructionRecord('MyApp')).app)).to.deep.equal({});
    });

    it('are given to a peer catching up with the owner\'s they follow', async () => {
      await record({ change: 'stopped', date: 1000 });
      await record(byDelegate({ change: 'running', date: 2000 }));
      const signed = appInstructionStore.signedInstructions(await appInstructionStore.instructionRecord('MyApp'));
      expect(signed.map((each) => each.sig)).to.have.members([instruction({ change: 'stopped', date: 1000 })[1].sig, instruction(byDelegate({ change: 'running', date: 2000 }))[1].sig]);
    });
  });

  it('replaces a record held for another registration of the app', async () => {
    await record({ change: 'stopped', date: 9000, registration: OTHER_REGISTRATION });
    expect(await record({ change: 'running', date: 1000 })).to.equal('recorded');
    const held = await appInstructionStore.instructionRecord('MyApp');
    expect(held.registration).to.equal(REGISTRATION);
    expect(held.app.runState.date).to.equal(1000);
  });

  it('records nothing for an owner other than the one the record is held for', async () => {
    await record({ change: 'stopped', date: 1000 });
    const [verified, signed] = instruction({ change: 'running', date: 2000, signer: NEW_OWNER });
    expect(await appInstructionStore.recordInstruction(verified, signed, { name: 'MyApp', owner: NEW_OWNER })).to.equal('held');
    expect((await appInstructionStore.instructionRecord('MyApp')).app.runState.date).to.equal(1000);
  });

  it('a transfer keeps only the instructions signed by a Flux ID in the team list, and the record is then the new owner\'s', async () => {
    await record({ change: 'stopped', date: 1000, signer: TEAM });
    await record({ change: 'restart', date: 1100 });
    await record({ change: 'running', date: 1200, component: 'web', signer: DELEGATE, delegation: 'd' });
    await record({ change: 'bounce', date: 1300, component: 'web', signer: TEAM });
    await appInstructionStore.appChanged('MyApp', { registration: REGISTRATION, owner: NEW_OWNER });
    const held = await appInstructionStore.instructionRecord('MyApp');
    expect(held.owner).to.equal(NEW_OWNER);
    expect(appInstructionStore.current(held.app)).to.have.all.keys('runState');
    expect(held.app.runState.date).to.equal(1000);
    expect(appInstructionStore.current(held.components.web)).to.have.all.keys('bounce');
    const [verified, signed] = instruction({ change: 'running', date: 2000, signer: NEW_OWNER });
    expect(await appInstructionStore.recordInstruction(verified, signed, { name: 'MyApp', owner: NEW_OWNER })).to.equal('recorded');
  });

  it('a transfer drops the instructions of a Flux ID no longer in the team list', async () => {
    await record({ change: 'stopped', date: 1000, signer: TEAM });
    verificationHelperUtils.fluxSupportTeamZelids.returns([]);
    await appInstructionStore.appChanged('MyApp', { registration: REGISTRATION, owner: NEW_OWNER });
    expect(appInstructionStore.current((await appInstructionStore.instructionRecord('MyApp')).app)).to.deep.equal({});
  });

  it('an update by the same owner changes nothing, and a registration of the name again ends the record', async () => {
    await record({ change: 'stopped', date: 1000 });
    await appInstructionStore.appChanged('MyApp', { registration: REGISTRATION, owner: OWNER });
    expect((await appInstructionStore.instructionRecord('MyApp')).app.runState.date).to.equal(1000);
    await appInstructionStore.appChanged('MyApp', { registration: OTHER_REGISTRATION, owner: OWNER });
    expect(await appInstructionStore.instructionRecord('MyApp')).to.equal(null);
  });

  it('ends the record when the app expires', async () => {
    await record({ change: 'stopped', date: 1000 });
    await appInstructionStore.appEnded('MyApp');
    expect(await appInstructionStore.instructionRecord('MyApp')).to.equal(null);
  });

  it('after a rebuild, ends the records of apps the registry no longer holds and settles the rest', async () => {
    await record({ change: 'stopped', date: 1000 });
    await appInstructionStore.recordInstruction(...instruction({ change: 'stopped', date: 1000 }), { name: 'Gone', owner: OWNER });
    await appInstructionStore.recordInstruction(...instruction({ change: 'stopped', date: 1000 }), { name: 'Moved', owner: OWNER });
    const registry = {
      MyApp: { registration: REGISTRATION, owner: OWNER },
      Moved: { registration: REGISTRATION, owner: NEW_OWNER },
    };
    await appInstructionStore.settleWithRegistry(async (name) => registry[name] ?? null);
    expect((await appInstructionStore.instructionRecord('MyApp')).app.runState.date).to.equal(1000);
    expect(await appInstructionStore.instructionRecord('Gone')).to.equal(null);
    const moved = await appInstructionStore.instructionRecord('Moved');
    expect(moved.owner).to.equal(NEW_OWNER);
    expect(appInstructionStore.current(moved.app)).to.deep.equal({});
  });
});
