const { expect } = require('chai');
const config = require('config');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const appInstructionStore = require('../../ZelBack/src/services/appInstructions/appInstructionStore');
const { requireMongo, releaseMongo } = require('./dbTestHelper');

const REGISTRATION = 'a'.repeat(64);
const OTHER_REGISTRATION = 'b'.repeat(64);
const OWNER = '1OwnerFluxId';
const NEW_OWNER = '1NewOwnerFluxId';
const APP = { name: 'MyApp', owner: OWNER };

const records = () => dbHelper.databaseConnection().db(config.database.appsglobal.database)
  .collection(config.database.appsglobal.collections.appInstructions);

/** A verified instruction as verifyAppInstruction answers, and the signed form it came from. */
function instruction({
  change = 'stopped', date = 1000, component = null, role = 'owner', signer = OWNER, force = false, hard = false,
  registration = REGISTRATION, sig = `sig ${change} ${date}`, delegation,
} = {}) {
  const verified = {
    ok: true, signer, role, app: 'myapp', registration, component, change, force, hard, date,
  };
  const signed = { line: `line ${change} ${date}`, sig, ...(delegation ? { delegation, 'delegation-sig': `dsig ${delegation}` } : {}) };
  return [verified, signed];
}

const record = (...args) => appInstructionStore.recordInstruction(...instruction(...args), APP);

describe('app instruction store', () => {
  after(releaseMongo);

  before(requireMongo);

  beforeEach(async () => {
    await records().deleteMany({});
  });

  it('keeps each app\'s newest run state, for the whole app and for each component, with the line it was verified from', async () => {
    expect(await record({ change: 'stopped', date: 1000, force: true })).to.equal('recorded');
    expect(await record({ change: 'running', date: 1500, component: 'web' })).to.equal('recorded');
    const held = await appInstructionStore.instructionRecord('myapp');
    expect(held).to.include({ _id: 'myapp', app: 'MyApp', registration: REGISTRATION, owner: OWNER });
    expect(held.whole.state).to.deep.equal({
      date: 1000, role: 'owner', signer: OWNER, value: 'stopped', force: true, signed: { line: 'line stopped 1000', sig: 'sig stopped 1000' },
    });
    expect(held.components.web.state).to.include({ value: 'running', date: 1500, force: false });
    expect(held.receivedAt).to.be.instanceOf(Date);
  });

  it('replaces an instruction only with one dated later, whatever order they arrive in', async () => {
    expect(await record({ change: 'running', date: 2000 })).to.equal('recorded');
    expect(await record({ change: 'stopped', date: 1000 })).to.equal('held');
    expect(await record({ change: 'running', date: 2000 })).to.equal('held');
    expect((await appInstructionStore.instructionRecord('myapp')).whole.state).to.include({ value: 'running', date: 2000 });
    expect(await record({ change: 'stopped', date: 3000 })).to.equal('recorded');
    expect((await appInstructionStore.instructionRecord('myapp')).whole.state).to.include({ value: 'stopped', date: 3000 });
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
    expect((await appInstructionStore.instructionRecord('myapp')).whole.state).to.include({ value: 'stopped', date: 5000 });
  });

  it('keeps one of each one-off beside the run state, ordered on its own', async () => {
    await record({ change: 'stopped', date: 1000 });
    expect(await record({ change: 'restart', date: 900 })).to.equal('recorded');
    expect(await record({ change: 'redeploy', date: 1100, hard: true })).to.equal('recorded');
    expect(await record({ change: 'bounce', date: 1200 })).to.equal('recorded');
    expect(await record({ change: 'reinstall', date: 1300 })).to.equal('recorded');
    expect(await record({ change: 'restart', date: 800 })).to.equal('held');
    const held = await appInstructionStore.instructionRecord('myapp');
    expect(held.whole.state).to.include({ value: 'stopped', date: 1000 });
    expect(held.whole.restart).to.include({ date: 900 }).and.not.have.property('value');
    expect(held.whole.redeploy).to.include({ date: 1100, hard: true });
    expect(held.whole.bounce.date).to.equal(1200);
    expect(held.whole.reinstall.date).to.equal(1300);
  });

  it('keeps a delegate\'s delegation with its instruction', async () => {
    await record({ role: 'delegate', signer: '1Delegate', delegation: 'flux-delegation v1 ...' });
    expect((await appInstructionStore.instructionRecord('myapp')).whole.state.signed).to.deep.equal({
      line: 'line stopped 1000', sig: 'sig stopped 1000', delegation: 'flux-delegation v1 ...', 'delegation-sig': 'dsig flux-delegation v1 ...',
    });
  });

  it('replaces a record held for another registration of the app', async () => {
    await record({ change: 'stopped', date: 9000, registration: OTHER_REGISTRATION });
    expect(await record({ change: 'running', date: 1000 })).to.equal('recorded');
    const held = await appInstructionStore.instructionRecord('myapp');
    expect(held.registration).to.equal(REGISTRATION);
    expect(held.whole.state).to.include({ value: 'running', date: 1000 });
  });

  it('records nothing for an owner other than the one the record is held for', async () => {
    await record({ change: 'stopped', date: 1000 });
    const [verified, signed] = instruction({ change: 'running', date: 2000, signer: NEW_OWNER });
    expect(await appInstructionStore.recordInstruction(verified, signed, { name: 'MyApp', owner: NEW_OWNER })).to.equal('held');
    expect((await appInstructionStore.instructionRecord('myapp')).whole.state).to.include({ value: 'stopped' });
  });

  it('a transfer keeps only the flux team\'s instructions, and the record is then the new owner\'s', async () => {
    await record({ change: 'stopped', date: 1000, role: 'team', signer: '1Team' });
    await record({ change: 'restart', date: 1100 });
    await record({ change: 'running', date: 1200, component: 'web', role: 'delegate', signer: '1Delegate', delegation: 'd' });
    await record({ change: 'bounce', date: 1300, component: 'web', role: 'team', signer: '1Team' });
    await appInstructionStore.appChanged('MyApp', { registration: REGISTRATION, owner: NEW_OWNER });
    const held = await appInstructionStore.instructionRecord('myapp');
    expect(held.owner).to.equal(NEW_OWNER);
    expect(held.whole).to.have.all.keys('state');
    expect(held.whole.state.role).to.equal('team');
    expect(held.components.web).to.have.all.keys('bounce');
    const [verified, signed] = instruction({ change: 'running', date: 2000, signer: NEW_OWNER });
    expect(await appInstructionStore.recordInstruction(verified, signed, { name: 'MyApp', owner: NEW_OWNER })).to.equal('recorded');
  });

  it('an update by the same owner changes nothing, and a registration of the name again ends the record', async () => {
    await record({ change: 'stopped', date: 1000 });
    await appInstructionStore.appChanged('MyApp', { registration: REGISTRATION, owner: OWNER });
    expect((await appInstructionStore.instructionRecord('myapp')).whole.state).to.include({ value: 'stopped' });
    await appInstructionStore.appChanged('MyApp', { registration: OTHER_REGISTRATION, owner: OWNER });
    expect(await appInstructionStore.instructionRecord('myapp')).to.equal(null);
  });

  it('ends the record when the app expires', async () => {
    await record({ change: 'stopped', date: 1000 });
    await appInstructionStore.appEnded('MyApp');
    expect(await appInstructionStore.instructionRecord('myapp')).to.equal(null);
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
    expect((await appInstructionStore.instructionRecord('myapp')).whole.state).to.include({ value: 'stopped' });
    expect(await appInstructionStore.instructionRecord('gone')).to.equal(null);
    const moved = await appInstructionStore.instructionRecord('moved');
    expect(moved.owner).to.equal(NEW_OWNER);
    expect(moved.whole).to.deep.equal({});
  });
});
