const { expect } = require('chai');
const config = require('config');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const sessionStores = require('../../ZelBack/src/services/sessionGrants/sessionStores');
const { requireMongo, releaseMongo } = require('./dbTestHelper');

const WINDOW = 5 * 60 * 1000;
const local = () => dbHelper.databaseConnection().db(config.database.local.database);
const signed = (line) => ({ line, sig: `sig of ${line}` });

describe('session grant stores', () => {
  after(releaseMongo);

  before(requireMongo);

  beforeEach(async () => {
    const { collections } = config.database.local;
    await Promise.all(['sessionReplay', 'sessionRevocations', 'delegationRevocations']
      .map((name) => local().collection(collections[name]).deleteMany({})));
  });

  it('accepts a nonce once, and refuses it again for the same key', async () => {
    const key = { key: 'K1', nonce: 'N1', created: 1_700_000_000 };
    expect(await sessionStores.recordNonce(key, WINDOW)).to.equal(true);
    expect(await sessionStores.recordNonce(key, WINDOW)).to.equal(false);
    expect(await sessionStores.recordNonce({ ...key, key: 'K2' }, WINDOW)).to.equal(true);
  });

  it('accepts one of two copies of a request arriving together', async () => {
    const key = { key: 'K1', nonce: 'N2', created: 1_700_000_000 };
    const answers = await Promise.all(Array.from({ length: 8 }, () => sessionStores.recordNonce(key, WINDOW)));
    expect(answers.filter(Boolean)).to.have.length(1);
  });

  it('holds a nonce for twice the window after its request was signed, and an approval until it expires', async () => {
    await sessionStores.recordNonce({ key: 'K', nonce: 'N', created: 1_700_000_000 }, WINDOW);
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
    const row = await local().collection(config.database.local.collections.sessionRevocations).findOne({ _id: 'F' });
    expect(row.expireAt.getTime()).to.equal(3000 + 24 * 60 * 60 * 1000);
    expect(row.line).to.equal('at 3000');
  });

  it('records a delegation revocation once and answers it until it expires', async () => {
    expect(await sessionStores.isDelegationRevoked('O', 'D')).to.equal(false);
    expect(await sessionStores.recordDelegationRevocation('O', 'D', 5000, signed('revoke D'))).to.equal(true);
    expect(await sessionStores.recordDelegationRevocation('O', 'D', 5000, signed('revoke D'))).to.equal(false);
    expect(await sessionStores.isDelegationRevoked('O', 'D')).to.equal(true);
    expect(await sessionStores.isDelegationRevoked('O', 'E')).to.equal(false);
  });

  it('lists the revocations in force as their signed lines', async () => {
    await sessionStores.recordGrantRevocation('F', 10_000, signed('grant F'));
    await sessionStores.recordGrantRevocation('G', 1, signed('grant G'));
    await sessionStores.recordDelegationRevocation('O', 'D', 10_000 + 24 * 60 * 60 * 1000, signed('delegation D'));
    const live = await sessionStores.revocationsInForce(10_000 + 24 * 60 * 60 * 1000 - 1);
    expect(live.grants).to.deep.equal([signed('grant F')]);
    expect(live.delegations).to.deep.equal([signed('delegation D')]);
  });
});
