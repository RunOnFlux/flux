// A version 2 broadcast, signed by a runtime key under a real certificate, stored by the writers
// that keep it and read back the ways it is read: as a holder of an app (signedHoldersOf), and
// as state sync sends it on, through the verifier a receiving node runs.
const crypto = require('node:crypto');
const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const messageStore = require('../../ZelBack/src/services/appMessaging/messageStore');
const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
const fluxCommunicationUtils = require('../../ZelBack/src/services/fluxCommunicationUtils');

const networkStateService = require('../../ZelBack/src/services/networkStateService');
const bitcoinMessage = require('../../ZelBack/src/services/utils/bitcoinMessage');
const { specHash } = require('./fixtures/specHash');
const { requireMongo, releaseMongo } = require('./dbTestHelper');

const { VerifyResult } = fluxCommunicationUtils;

// fluxd's regtest vectors (runtimeCertificate.test.js): the runtime key is SHA256("a runtime
// key"), certified for COLLATERAL until NOT_AFTER by the node key SHA256("a node key").
const TXHASH = `${'aa'.repeat(31)}01`;
const COLLATERAL = `${TXHASH}:3`;
const NODE_KEY = '026dcbb0065476a4db0b89d45903a9f1cf4acf1d7c1d37ed59899523c179dcbdb4';
const CERT = 'ANJJayB4rLiO9TcZvpMuSKHUyncReWTSx34i19dnaxZAEqddAlGCe+cxmpBvSn9c8/5Xw5Wiieti9fdocJeQB3eujB+x';
const NOT_AFTER_MS = 1800000000 * 1000;
const RUNTIME_SECRET = crypto.createHash('sha256').update('a runtime key').digest();
const IP = '10.20.30.40:16127';
const NODE = {
  ip: IP, pubkey: NODE_KEY, txhash: TXHASH, outidx: '3',
};

/** A version 2 frame of `data`, signed by the runtime key the certificate names. */
function frameOf(data, timestamp) {
  const signature = bitcoinMessage.sign(`2${COLLATERAL}${JSON.stringify(data)}${timestamp}`, RUNTIME_SECRET, true, crypto.randomBytes(32)).toString('base64');
  return {
    version: 2, timestamp, from: COLLATERAL, cert: CERT, signature, data,
  };
}

describe('stored version 2 broadcasts', () => {
  before(requireMongo);
  after(releaseMongo);

  let database;
  let now;
  const events = config.database.appsglobal.collections.appStateEvents;
  const installing = config.database.appsglobal.collections.appsInstallingBroadcasts;
  const installErrors = config.database.appsglobal.collections.appsInstallingErrorsBroadcasts;

  beforeEach(async () => {
    // inside the certificate's life
    now = NOT_AFTER_MS - 30 * 24 * 3600 * 1000;
    sinon.useFakeTimers({ now, toFake: ['Date'] });
    await dbHelper.initiateDB();
    database = dbHelper.databaseConnection().db(config.database.appsglobal.database);
    await Promise.all([events, installing, installErrors].map((name) => database.collection(name).deleteMany({})));
    sinon.stub(networkStateService, 'getFluxnodeByCollateral').callsFake(async (collateral) => (collateral === COLLATERAL ? NODE : null));
    sinon.stub(networkStateService, 'getFluxnodeBySocketAddress').callsFake(async (address) => (address === IP ? NODE : null));
    sinon.stub(networkStateService, 'nodeCount').returns(1);
  });

  afterEach(() => {
    sinon.restore();
  });

  // What state sync sends of a stored row, and what the receiver verifies of it.
  const sentRow = (collection, query) => database.collection(collection).findOne(query, { projection: { _id: 0, expireAt: 0 } });

  it('keeps a running announcement\'s collateral and certificate: it counts as a holder, and verifies as sync sends it', async () => {
    const data = {
      type: 'fluxapprunning',
      version: 2,
      ip: IP,
      broadcastedAt: now,
      osUptime: 1000,
      staticIp: false,
      apps: [{ name: 'TestApp', hash: specHash('h'), runningSince: new Date(now - 60000).toISOString() }],
    };
    await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.APPRUNNING, { signedBroadcast: frameOf(data, now) });

    const row = await sentRow(events, { ip: IP, type: 'apprunning' });
    expect(row.envelope).to.have.keys(['version', 'timestamp', 'from', 'cert', 'signature']);
    const holders = await registryManager.signedHoldersOf('TestApp', now + 1000, async (address) => (address === IP ? NODE : null));
    expect(holders.map((holder) => holder.collateral)).to.eql([COLLATERAL]);
    const [verdict] = await fluxCommunicationUtils.verifyBroadcasts([{ ...row.envelope, data: row.data }]);
    expect(verdict).to.eql({ result: VerifyResult.OK });
  });

  [
    ['an installing broadcast', installing, () => ({
      type: 'fluxappinstalling', ip: IP, name: 'TestApp', broadcastedAt: now,
    }), (frame) => messageStore.storeSignedAppInstallingBroadcast(frame)],
    ['an installing error broadcast', installErrors, () => ({
      type: 'fluxappinstallingerror', ip: IP, name: 'TestApp', hash: specHash('h'), error: 'pull refused', broadcastedAt: now,
    }), (frame) => messageStore.storeSignedAppInstallingErrorBroadcast(frame)],
  ].forEach(([what, collection, dataOf, store]) => {
    it(`keeps ${what}'s collateral and certificate, and it verifies as sync sends it`, async () => {
      await store(frameOf(dataOf(), now));

      const row = await sentRow(collection, { 'data.ip': IP });
      expect(row).to.include.keys(['version', 'timestamp', 'from', 'cert', 'signature', 'data']);
      expect(row).to.not.have.property('pubKey');
      const [verdict] = await fluxCommunicationUtils.verifyBroadcasts([row]);
      expect(verdict).to.eql({ result: VerifyResult.OK });
    });

    it(`replaces a version 1 row of ${what} whole, leaving no public key beside the collateral`, async () => {
      await database.collection(collection).insertOne({
        version: 1, timestamp: now - 5000, pubKey: NODE_KEY, signature: 'old', data: { ...dataOf(), broadcastedAt: now - 5000 },
      });

      await store(frameOf(dataOf(), now));

      const rows = await database.collection(collection).find({ 'data.ip': IP }).toArray();
      expect(rows).to.have.length(1);
      expect(rows[0]).to.not.have.property('pubKey');
      expect(rows[0]).to.include({ version: 2, from: COLLATERAL, cert: CERT });
    });
  });
});
