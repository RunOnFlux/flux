const { expect } = require('chai');
const config = require('config');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const sessionStores = require('../../ZelBack/src/services/sessionGrants/sessionStores');
const { requireMongo, releaseMongo } = require('./dbTestHelper');

const WINDOW = 5 * 60 * 1000;
const local = () => dbHelper.databaseConnection().db(config.database.local.database);
const revocations = () => dbHelper.databaseConnection().db(config.database.appsglobal.database)
  .collection(config.database.appsglobal.collections.sessionRevocations);
const signed = (line) => ({ line, sig: `sig of ${line}` });

describe('session grant stores', () => {
  after(releaseMongo);

  before(requireMongo);

  beforeEach(async () => {
    await local().collection(config.database.local.collections.sessionReplay).deleteMany({});
    await revocations().deleteMany({});
  });

  it('accepts a nonce once, and refuses it again for the same key', async () => {
    const key = { key: 'K1', nonce: 'N1', issued: 1_700_000_000_000 };
    expect(await sessionStores.recordNonce(key, WINDOW)).to.equal(true);
    expect(await sessionStores.recordNonce(key, WINDOW)).to.equal(false);
    expect(await sessionStores.recordNonce({ ...key, key: 'K2' }, WINDOW)).to.equal(true);
  });

  it('accepts one of two copies of a request arriving together', async () => {
    const key = { key: 'K1', nonce: 'N2', issued: 1_700_000_000_000 };
    const answers = await Promise.all(Array.from({ length: 8 }, () => sessionStores.recordNonce(key, WINDOW)));
    expect(answers.filter(Boolean)).to.have.length(1);
  });

  it('holds a nonce for twice the window after its request was signed, and an approval until it expires', async () => {
    await sessionStores.recordNonce({ key: 'K', nonce: 'N', issued: 1_700_000_000_000 }, WINDOW);
    await sessionStores.recordApproval({ fluxid: 'T', id: 'A', expires: 1_700_000_900_000 });
    const rows = await local().collection(config.database.local.collections.sessionReplay).find().sort({ _id: 1 }).toArray();
    expect(rows.map((r) => [r._id, r.expireAt.getTime()])).to.deep.equal([
      ['approval T A', 1_700_000_900_000],
      ['nonce K N', 1_700_000_000_000 + 2 * WINDOW],
    ]);
    expect(await sessionStores.recordApproval({ fluxid: 'T', id: 'A', expires: 1_700_000_900_000 })).to.equal(false);
  });

  it('keeps the latest grant cutoff per Flux ID, with the line it was verified from', async () => {
    expect(await sessionStores.revocationCutoff('F')).to.equal(null);
    expect(await sessionStores.recordGrantRevocation('F', 2000, signed('at 2000'))).to.equal(true);
    expect(await sessionStores.recordGrantRevocation('F', 1000, signed('at 1000'))).to.equal(false);
    expect(await sessionStores.recordGrantRevocation('F', 2000, signed('at 2000'))).to.equal(false);
    expect(await sessionStores.revocationCutoff('F')).to.equal(2000);
    expect(await sessionStores.recordGrantRevocation('F', 3000, signed('at 3000'))).to.equal(true);
    expect(await sessionStores.revocationCutoff('F')).to.equal(3000);
    const row = await revocations().findOne({ _id: 'grant F' });
    expect(row.expireAt.getTime()).to.equal(3000 + 24 * 60 * 60 * 1000);
    expect(row.line).to.equal('at 3000');
    expect(row.receivedAt).to.be.instanceOf(Date);
  });

  it('answers a Flux ID\'s latest grant revocation as it was received, and null for one it holds none for', async () => {
    expect(await sessionStores.grantRevocation('F')).to.equal(null);
    await sessionStores.recordGrantRevocation('F', 1000, signed('at 1000'));
    await sessionStores.recordGrantRevocation('F', 2000, signed('at 2000'));
    expect(await sessionStores.grantRevocation('F')).to.deep.equal(signed('at 2000'));
    expect(await sessionStores.grantRevocation('G')).to.equal(null);
  });

  it('records a delegation revocation once and answers it until it expires', async () => {
    expect(await sessionStores.isDelegationRevoked('O', 'D')).to.equal(false);
    expect(await sessionStores.recordDelegationRevocation('O', 'D', 5000, 1000, signed('revoke D'))).to.equal(true);
    expect(await sessionStores.recordDelegationRevocation('O', 'D', 5000, 1000, signed('revoke D'))).to.equal(false);
    expect(await sessionStores.isDelegationRevoked('O', 'D')).to.equal(true);
    expect(await sessionStores.isDelegationRevoked('O', 'E')).to.equal(false);
    const row = await revocations().findOne({ _id: 'delegation O D' });
    expect(row.expireAt.getTime()).to.equal(5000);
    expect(row.line).to.equal('revoke D');
  });

  it('keeps the earliest revocation of a delegation, whatever order they arrive in, and answers its date', async () => {
    expect(await sessionStores.delegationRevokedAt('O', 'D')).to.equal(null);
    expect(await sessionStores.recordDelegationRevocation('O', 'D', 9000, 3000, signed('at 3000'))).to.equal(true);
    expect(await sessionStores.recordDelegationRevocation('O', 'D', 9000, 2000, signed('at 2000'))).to.equal(true);
    expect(await sessionStores.recordDelegationRevocation('O', 'D', 9000, 2500, signed('at 2500'))).to.equal(false);
    expect(await sessionStores.delegationRevokedAt('O', 'D')).to.equal(2000);
    expect((await revocations().findOne({ _id: 'delegation O D' })).line).to.equal('at 2000');
  });

  it('keeps a Flux ID\'s grant cutoff and a delegation of the same name apart', async () => {
    await sessionStores.recordGrantRevocation('O', 2000, signed('grant O'));
    await sessionStores.recordDelegationRevocation('O', 'D', 5000, 1000, signed('delegation O D'));
    expect(await sessionStores.revocationCutoff('O')).to.equal(2000);
    expect(await sessionStores.isDelegationRevoked('O', 'D')).to.equal(true);
  });
});
