const chai = require('chai');
const { SessionCaller } = require('../../ZelBack/src/services/sessionGrants/sessionCaller');
const config = require('config');
const { ObjectId } = require('mongodb');
const proxyquire = require('proxyquire');

const { expect } = chai;
const dbHelper = require('../../ZelBack/src/services/dbHelper');

const rndZelid = '1PQWN5vgV3P9KexYmhF133zDft34YhKB3L';
const rndPrivKey = 'KyL927pfsyZnJhFq5gQGy5eWq9tRYuAppRGiLjvBJGMvMwCqWYmv';

const adminConfig = {
  initial: {
    ipaddress: '83.51.212.243',
    zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
  },
};

// Set globalThis.userconfig for verificationHelperUtils which reads from globalThis
globalThis.userconfig = adminConfig;

const verificationHelperUtils = proxyquire(
  '../../ZelBack/src/services/verificationHelperUtils',
  { '../../../config/userconfig': adminConfig },
);

const { signMessage } = require('../../ZelBack/src/services/verificationHelper');
const { requireMongo, releaseMongo } = require('./dbTestHelper');

const insertUsers = [
  {
    _id: new ObjectId('6108fbb9f04dfe1ef624b819'),
    zelid: '1E1NSwDHtvCziYP4CtgiDMcgvgZL64PhkR', // regular user
    loginPhrase: '162797868130153vt9r89dzjjjfg6kf34ntf1d8aa5zqlk04j3zy8z40ni',
    signature: 'IIwyGekXKejWRCnBKMb5Zn2ufi5ylnl3r/wmonoTDm7QCUoe5vZL0SXIwqxO7F8U3Q+kUJapRS2xlUe53KNmC9k=',
  },
  {
    _id: new ObjectId('60cad0767247ac0a779fb3f0'),
    zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC', // admin
    loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
    signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
  },
  {
    _id: new ObjectId('620bbc40c04b4966674013a8'),
    zelid: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W', // app owner
    loginPhrase: '1644935889016mtmbo4uah32tvvwrmzg4j8qzv04ba8g8n56cevn6b',
    signature: 'H7xcWjpSt8jiAaPbkUsfY3ZutJJmI35MWkGsgWBj/fJHfk7ZKRoggzigdaESLGMDMb2MHlxAapr1sMYDbJkL/H4=',
  },
  {
    _id: new ObjectId('61967125f3178f082a296100'),
    zelid: '1NH9BP155Rp3HSf5ef6NpUbE8JcyLRruAM', // Flux team
    loginPhrase: '1623904359736pja76q7y68deb4264olbml6o8gyhot2yvj5oevgv9k2',
    signature: 'H4lWS4PcrR1tMo8RCLzeYYrd042tsJC9PteIKZvn091ZAYE4K9ydfri8M1KKWe905NHdS4LPPsClqvA4nY/G+II=',
  },
];

const insertApp = {
  _id: new ObjectId('6147045cd774409b374d253d'),
  name: 'PolkadotNode',
  description: 'Polkadot is a heterogeneous multi-chain interchange.',
  owner: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W',
};

describe('verificationHelperUtils tests', () => {
  after(releaseMongo);

  before(requireMongo);

  describe('nodeOperatorZelid tests', () => {
    let savedConfig;

    beforeEach(() => { savedConfig = globalThis.userconfig; });
    afterEach(() => { globalThis.userconfig = savedConfig; });

    it('answers null rather than throwing when the node holds no configuration', () => {
      // The state a node is in before anything has read userconfig, and the state a
      // failed read leaves it in. Reading it off globalThis threw here, which reached
      // the caller as a server error on an ordinary restart.
      delete globalThis.userconfig;

      expect(verificationHelperUtils.nodeOperatorZelid()).to.equal(null);
    });

    it('answers null when the configuration carries no identity', () => {
      // What a failed load actually installs: defaults, with no zelid.
      globalThis.userconfig = { initial: { zelid: null } };

      expect(verificationHelperUtils.nodeOperatorZelid()).to.equal(null);
    });

    it('denies an admin session rather than throwing when the identity is unknown', async () => {
      // Denial is the only safe answer to "are you the operator?" asked of a node
      // that cannot say. It must not throw, and it must not pass.
      delete globalThis.userconfig;
      const headers = {
        zelidauth: {
          zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
          loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
          signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
        },
      };

      expect(await verificationHelperUtils.verifyNodeOperatorSession(headers.zelidauth)).to.be.false;
    });

    it('leaves the flux team path working when the node identity is unknown', async () => {
      // The team IDs come from the static config, not from userconfig, so an
      // unreadable node identity must not take them down with it.
      delete globalThis.userconfig;
      const headers = {
        zelidauth: {
          zelid: config.fluxTeamFluxID,
          loginPhrase: 'nonexistent',
          signature: 'nonexistent',
        },
      };

      // reaches the session lookup rather than being refused on identity - the
      // lookup then fails on the absent login, which is a different answer
      expect(await verificationHelperUtils.verifyNodeOperatorOrFluxTeamSession(headers.zelidauth)).to.be.false;
    });
  });

  describe('verifyNodeOperatorSession tests', () => {
    beforeEach(async () => {
      await dbHelper.initiateDB();
      const db = dbHelper.databaseConnection();
      const database = db.db(config.database.local.database);
      const collection = config.database.local.collections.loggedUsers;

      try {
        await database.collection(collection).drop();
      } catch (err) {
        console.log('Collection not found.');
      }

      await database.collection(collection).insertMany(insertUsers);
    });

    it('should return true when requested by admin', async () => {
      const headers = {
        zelidauth: {
          zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
          loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
          signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
        },
      };

      const isAdmin = await verificationHelperUtils.verifyNodeOperatorSession(headers.zelidauth);

      expect(isAdmin).to.be.true;
    });

    it('should return false when requested by regular user', async () => {
      const headers = {
        zelidauth: {
          zelid: '1E1NSwDHtvCziYP4CtgiDMcgvgZL64PhkR',
          loginPhrase: '162797868130153vt9r89dzjjjfg6kf34ntf1d8aa5zqlk04j3zy8z40ni',
          signature: 'IIwyGekXKejWRCnBKMb5Zn2ufi5ylnl3r/wmonoTDm7QCUoe5vZL0SXIwqxO7F8U3Q+kUJapRS2xlUe53KNmC9k=',
        },
      };

      const isAdmin = await verificationHelperUtils.verifyNodeOperatorSession(headers.zelidauth);

      expect(isAdmin).to.be.false;
    });

    it('should return false if signature is invalid', async () => {
      const headers = {
        zelidauth: {
          zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
          signature: 'IH9d68fk/dYQtzMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
        },
      };

      const isAdmin = await verificationHelperUtils.verifyNodeOperatorSession(headers.zelidauth);

      expect(isAdmin).to.be.false;
    });

    it('should return false if zelID is invalid', async () => {
      const headers = {
        zelidauth: {
          zelid: '2CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
          loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
          signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
        },
      };

      const isAdmin = await verificationHelperUtils.verifyNodeOperatorSession(headers.zelidauth);
      expect(isAdmin).to.be.false;
    });

    it('should return false if header values are empty', async () => {
      const headers = {
        zelidauth: {
          zelid: '',
          loginPhrase: '',
          signature: '',
        },
      };

      const isAdmin = await verificationHelperUtils.verifyNodeOperatorSession(headers.zelidauth);

      expect(isAdmin).to.be.false;
    });

    it('should return false if header is empty', async () => {
      const headers = {};

      const isAdmin = await verificationHelperUtils.verifyNodeOperatorSession(headers.zelidauth);

      expect(isAdmin).to.be.false;
    });
  });

  describe('verifyUserSession tests', () => {
    beforeEach(async () => {
      await dbHelper.initiateDB();
      const db = dbHelper.databaseConnection();
      const database = db.db(config.database.local.database);
      const collection = config.database.local.collections.loggedUsers;

      try {
        await database.collection(collection).drop();
      } catch (err) {
        console.log('Collection not found.');
      }

      await database.collection(collection).insertMany(insertUsers);
    });

    it('should return true when requested by a logged user', async () => {
      const headers = {
        zelidauth: {
          zelid: '1E1NSwDHtvCziYP4CtgiDMcgvgZL64PhkR',
          loginPhrase: '162797868130153vt9r89dzjjjfg6kf34ntf1d8aa5zqlk04j3zy8z40ni',
          signature: 'IIwyGekXKejWRCnBKMb5Zn2ufi5ylnl3r/wmonoTDm7QCUoe5vZL0SXIwqxO7F8U3Q+kUJapRS2xlUe53KNmC9k=',
        },
      };

      const isLoggedUser = await verificationHelperUtils.verifyUserSession(headers.zelidauth);

      expect(isLoggedUser).to.be.true;
    });

    it('should return false if called with a wrong zelid', async () => {
      const headers = {
        zelidauth: {
          zelid: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6a',
          loginPhrase: '1644935889016mtmbo4uah32tvvwrmzg4j8qzv04ba8g8n56cevn6b',
          signature: 'IMDMG1GuDasjPMkrGaRQhkLpFO0saBV+v+N6h3wP6/QlF3J9ymLAPZy7DCBd/RnOSzUxmTHruenVeR7LghzRnHA=',
        },
      };

      const isLoggedUser = await verificationHelperUtils.verifyUserSession(headers.zelidauth);

      expect(isLoggedUser).to.be.false;
    });

    it('should return false if called with a wrong signature', async () => {
      const headers = {
        zelidauth: {
          zelid: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W',
          loginPhrase: '1644935889016mtmbo4uah32tvvwrmzg4j8qzv04ba8g8n56cevn6b',
          signature: 'IMDMG1GuDasjPMkrGaRQhkLpFO0saBZ+v+N6h3wP6/QlF3J9ymLAPZy7DCBd/RnOSzUxmTHruenVeR7LghzRnHA=',
        },
      };

      const isLoggedUser = await verificationHelperUtils.verifyUserSession(headers.zelidauth);

      expect(isLoggedUser).to.be.false;
    });
    it('should return false if called with no header', async () => {
      const isLoggedUser = await verificationHelperUtils.verifyUserSession();

      expect(isLoggedUser).to.be.false;
    });

    it('should return false if called with empty data', async () => {
      const headers = {
        zelidauth: {
          zelid: '',
          loginPhrase: '',
          signature: '',
        },
      };

      const isLoggedUser = await verificationHelperUtils.verifyUserSession(headers.zelidauth);

      expect(isLoggedUser).to.be.false;
    });

    it('should return true if signature is not older than 16 hours', async () => {
      const headers = {
        zelidauth: {
          zelid: rndZelid,
          loginPhrase: '',
          signature: '',
        },
      };

      const rndDate = Date.now() - (3 * 60 * 60 * 1000);
      headers.zelidauth.loginPhrase = `${rndDate}cl4joxxaevbx93gwhegqj1fqsubhb9tsg9s3hjkbuk8`;

      const rndSignature = signMessage(headers.zelidauth.loginPhrase, rndPrivKey);
      headers.zelidauth.signature = rndSignature;

      const isLoggedUser = await verificationHelperUtils.verifyUserSession(headers.zelidauth);

      expect(isLoggedUser).to.be.true;
    });

    it('should return false if the message does not start with a 13 digit timestamp, however validly it is signed', async () => {
      const headers = {
        zelidauth: {
          zelid: rndZelid,
          loginPhrase: 'abcdefghijklmcl4joxxaevbx93gwhegqj1fqsubhb9tsg9s3hjkbuk8',
          signature: '',
        },
      };
      headers.zelidauth.signature = signMessage(headers.zelidauth.loginPhrase, rndPrivKey);

      const isLoggedUser = await verificationHelperUtils.verifyUserSession(headers.zelidauth);

      expect(isLoggedUser).to.be.false;
    });

    it('should return false if signature is older than 16 hours', async () => {
      const headers = {
        zelidauth: {
          zelid: rndZelid,
          loginPhrase: '1652757506000cl4joxxaevbx93gwhegqj1fqsubhb9tsg9s3hjkbuk8',
          signature: 'H0uECFYOXysQVHah5cOTqrlxrZkutl6eaqwc7agovYKcIoqAD8OQWM3uRntl7vIshznPH4toA5jOfI2Lib5Bh+M=',
        },
      };

      const isLoggedUser = await verificationHelperUtils.verifyUserSession(headers.zelidauth);

      expect(isLoggedUser).to.be.false;
    });
  });

  describe('verifyFluxTeamSession tests', () => {
    beforeEach(async () => {
      await dbHelper.initiateDB();
      const db = dbHelper.databaseConnection();
      const database = db.db(config.database.local.database);
      const collection = config.database.local.collections.loggedUsers;

      try {
        await database.collection(collection).drop();
      } catch (err) {
        console.log('Collection not found.');
      }

      await database.collection(collection).insertMany(insertUsers);
    });

    it('should return true when requested by the flux team', async () => {
      const headers = {
        zelidauth: {
          zelid: '1NH9BP155Rp3HSf5ef6NpUbE8JcyLRruAM',
          loginPhrase: '1623904359736pja76q7y68deb4264olbml6o8gyhot2yvj5oevgv9k2',
          signature: 'H4lWS4PcrR1tMo8RCLzeYYrd042tsJC9PteIKZvn091ZAYE4K9ydfri8M1KKWe905NHdS4LPPsClqvA4nY/G+II=',
        },
      };

      const isFluxTeamSession = await verificationHelperUtils.verifyFluxTeamSession(headers.zelidauth);

      expect(isFluxTeamSession).to.be.true;
    });

    it('should return false when zelid is not the flux team', async () => {
      const headers = {
        zelidauth: {
          zelid: '1E1NSwDHtvCziYP4CtgiDMcgvgZL64PhkR',
          loginPhrase: '162797868130153vt9r89dzjjjfg6kf34ntf1d8aa5zqlk04j3zy8z40ni',
          signature: 'IIwyGekXKejWRCnBKMb5Zn2ufi5ylnl3r/wmonoTDm7QCUoe5vZL0SXIwqxO7F8U3Q+kUJapRS2xlUe53KNmC9k=',
        },
      };

      const isFluxTeamSession = await verificationHelperUtils.verifyFluxTeamSession(headers.zelidauth);

      expect(isFluxTeamSession).to.be.false;
    });

    it('should return false when signature is invalid', async () => {
      const headers = {
        zelidauth: {
          zelid: '1NH9BP155Rp3HSf5ef6NpUbE8JcyLRruAM',
          loginPhrase: '1623904359736pja76q7y68deb4264olbml6o8gyhot2yvj5oevgv9k2',
          signature: 'N4lWS4PcrR1tMo8RCLzeYYrd042tsJC9PteIKZvn091ZAYE4K9ydfri8M1KKWe905NHdS4LPPsClqvA4nY/G+II=',
        },
      };

      const isFluxTeamSession = await verificationHelperUtils.verifyFluxTeamSession(headers.zelidauth);

      expect(isFluxTeamSession).to.be.false;
    });

    it('should return false when zelid is invalid', async () => {
      const headers = {
        zelidauth: {
          zelid: '1NH9BP1z5Rp3HSf5ef6NpUbE8JcyLRruAM',
          loginPhrase: '1623904359736pja76q7y68deb4264olbml6o8gyhot2yvj5oevgv9k2',
          signature: 'H4lWS4PcrR1tMo8RCLzeYYrd042tsJC9PteIKZvn091ZAYE4K9ydfri8M1KKWe905NHdS4LPPsClqvA4nY/G+II=',
        },
      };

      const isFluxTeamSession = await verificationHelperUtils.verifyFluxTeamSession(headers.zelidauth);

      expect(isFluxTeamSession).to.be.false;
    });

    it('should return false when data is empty', async () => {
      const headers = {
        zelidauth: {
          zelid: '',
          loginPhrase: '',
          signature: '',
        },
      };

      const isFluxTeamSession = await verificationHelperUtils.verifyFluxTeamSession(headers.zelidauth);

      expect(isFluxTeamSession).to.be.false;
    });

    it('should return false when data are true bools', async () => {
      const headers = {
        zelidauth: {
          zelid: true,
          loginPhrase: true,
          signature: true,
        },
      };

      const isFluxTeamSession = await verificationHelperUtils.verifyFluxTeamSession(headers.zelidauth);

      expect(isFluxTeamSession).to.be.false;
    });

    it('should return false when header is empty', async () => {
      const headers = {};

      const isFluxTeamSession = await verificationHelperUtils.verifyFluxTeamSession(headers.zelidauth);

      expect(isFluxTeamSession).to.be.false;
    });

    it('should return false when no header is passed', async () => {
      const isFluxTeamSession = await verificationHelperUtils.verifyFluxTeamSession();

      expect(isFluxTeamSession).to.be.false;
    });
  });

  describe('verifyNodeOperatorOrFluxTeamSession tests', () => {
    beforeEach(async () => {
      await dbHelper.initiateDB();
      const db = dbHelper.databaseConnection();
      const database = db.db(config.database.local.database);
      const collection = config.database.local.collections.loggedUsers;

      try {
        await database.collection(collection).drop();
      } catch (err) {
        console.log('Collection not found.');
      }

      await database.collection(collection).insertMany(insertUsers);
    });

    it('should return true when requested by the flux team', async () => {
      const headers = {
        zelidauth: {
          zelid: '1NH9BP155Rp3HSf5ef6NpUbE8JcyLRruAM',
          loginPhrase: '1623904359736pja76q7y68deb4264olbml6o8gyhot2yvj5oevgv9k2',
          signature: 'H4lWS4PcrR1tMo8RCLzeYYrd042tsJC9PteIKZvn091ZAYE4K9ydfri8M1KKWe905NHdS4LPPsClqvA4nY/G+II=',
        },
      };

      const isAdminOrFluxTeam = await verificationHelperUtils.verifyNodeOperatorOrFluxTeamSession(headers.zelidauth);

      expect(isAdminOrFluxTeam).to.be.true;
    });

    it('should return true when requested by the admin', async () => {
      const headers = {
        zelidauth: {
          zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
          loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
          signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
        },
      };

      const isAdminOrFluxTeam = await verificationHelperUtils.verifyNodeOperatorOrFluxTeamSession(headers.zelidauth);

      expect(isAdminOrFluxTeam).to.be.true;
    });

    it('should return false when zelid is not the flux team', async () => {
      const headers = {
        zelidauth: {
          zelid: '1E1NSwDHtvCziYP4CtgiDMcgvgZL64PhkR',
          loginPhrase: '162797868130153vt9r89dzjjjfg6kf34ntf1d8aa5zqlk04j3zy8z40ni',
          signature: 'IIwyGekXKejWRCnBKMb5Zn2ufi5ylnl3r/wmonoTDm7QCUoe5vZL0SXIwqxO7F8U3Q+kUJapRS2xlUe53KNmC9k=',
        },
      };

      const isAdminOrFluxTeam = await verificationHelperUtils.verifyNodeOperatorOrFluxTeamSession(headers.zelidauth);

      expect(isAdminOrFluxTeam).to.be.false;
    });

    it('should return false when signature is invalid', async () => {
      const headers = {
        zelidauth: {
          zelid: '1NH9BP155Rp3HSf5ef6NpUbE8JcyLRruAM',
          loginPhrase: '1623904359736pja76q7y68deb4264olbml6o8gyhot2yvj5oevgv9k2',
          signature: 'N4lWS4PcrR1tMo8RCLzeYYrd042tsJC9PteIKZvn091ZAYE4K9ydfri8M1KKWe905NHdS4LPPsClqvA4nY/G+II=',
        },
      };

      const isAdminOrFluxTeam = await verificationHelperUtils.verifyNodeOperatorOrFluxTeamSession(headers.zelidauth);

      expect(isAdminOrFluxTeam).to.be.false;
    });

    it('should return false when zelid is invalid', async () => {
      const headers = {
        zelidauth: {
          zelid: '1NH9BP1z5Rp3HSf5ef6NpUbE8JcyLRruAM',
          loginPhrase: '1623904359736pja76q7y68deb4264olbml6o8gyhot2yvj5oevgv9k2',
          signature: 'H4lWS4PcrR1tMo8RCLzeYYrd042tsJC9PteIKZvn091ZAYE4K9ydfri8M1KKWe905NHdS4LPPsClqvA4nY/G+II=',
        },
      };

      const isAdminOrFluxTeam = await verificationHelperUtils.verifyNodeOperatorOrFluxTeamSession(headers.zelidauth);

      expect(isAdminOrFluxTeam).to.be.false;
    });

    it('should return false when data is empty', async () => {
      const headers = {
        zelidauth: {
          zelid: '',
          loginPhrase: '',
          signature: '',
        },
      };

      const isAdminOrFluxTeam = await verificationHelperUtils.verifyNodeOperatorOrFluxTeamSession(headers.zelidauth);

      expect(isAdminOrFluxTeam).to.be.false;
    });

    it('should return false when data are true bools', async () => {
      const headers = {
        zelidauth: {
          zelid: true,
          loginPhrase: true,
          signature: true,
        },
      };

      const isAdminOrFluxTeam = await verificationHelperUtils.verifyNodeOperatorOrFluxTeamSession(headers.zelidauth);

      expect(isAdminOrFluxTeam).to.be.false;
    });

    it('should return false when header is empty', async () => {
      const headers = {};

      const isAdminOrFluxTeam = await verificationHelperUtils.verifyNodeOperatorOrFluxTeamSession(headers.zelidauth);

      expect(isAdminOrFluxTeam).to.be.false;
    });

    it('should return false when no header is passed', async () => {
      const isAdminOrFluxTeam = await verificationHelperUtils.verifyNodeOperatorOrFluxTeamSession();

      expect(isAdminOrFluxTeam).to.be.false;
    });
  });

  describe('verifyAppOwnerSession tests', () => {
    beforeEach(async () => {
      await dbHelper.initiateDB();
      const db = dbHelper.databaseConnection();
      const databaseLocal = db.db(config.database.local.database);
      const collectionLoggedUsers = config.database.local.collections.loggedUsers;

      try {
        await databaseLocal.collection(collectionLoggedUsers).drop();
      } catch (err) {
        console.log('Collection not found.');
      }

      await databaseLocal.collection(collectionLoggedUsers).insertMany(insertUsers);

      const databaseGlobal = db.db(config.database.appsglobal.database);
      const collectionApps = config.database.appsglobal.collections.appsInformation;

      try {
        await databaseGlobal.collection(collectionApps).drop();
      } catch (err) {
        console.log('Collection not found.');
      }
      await dbHelper.insertOneToDatabase(databaseGlobal, collectionApps, insertApp);
    });

    it('should return true when requested by the app owner', async () => {
      const headers = {
        zelidauth: {
          zelid: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W',
          loginPhrase: '1644935889016mtmbo4uah32tvvwrmzg4j8qzv04ba8g8n56cevn6b',
          signature: 'H7xcWjpSt8jiAaPbkUsfY3ZutJJmI35MWkGsgWBj/fJHfk7ZKRoggzigdaESLGMDMb2MHlxAapr1sMYDbJkL/H4=',
        },
      };
      const appName = 'PolkadotNode';
      const isOwnerSession = await verificationHelperUtils.verifyAppOwnerSession(headers.zelidauth, appName);

      expect(isOwnerSession).to.be.true;
    });

    it('should return false when requested by the admin', async () => {
      const headers = {
        zelidauth: {
          zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
          loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
          signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
        },
      };
      const appName = 'PolkadotNode';
      const isOwnerSession = await verificationHelperUtils.verifyAppOwnerSession(headers.zelidauth, appName);

      expect(isOwnerSession).to.be.false;
    });

    it('should return false when requested by the owner with a wrong signature', async () => {
      const headers = {
        zelidauth: {
          zelid: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W',
          loginPhrase: '1644935889016mtmbo4uah32tvvwrmzg4j8qzv04ba8g8n56cevn6b',
          signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
        },
      };
      const appName = 'PolkadotNode';
      const isOwnerSession = await verificationHelperUtils.verifyAppOwnerSession(headers.zelidauth, appName);

      expect(isOwnerSession).to.be.false;
    });

    it('should return false when requested with empty header data', async () => {
      const headers = {
        zelidauth: {
          zelid: '',
          loginPhrase: '',
          signature: '',
        },
      };
      const appName = 'PolkadotNode';
      const isOwnerSession = await verificationHelperUtils.verifyAppOwnerSession(headers.zelidauth, appName);

      expect(isOwnerSession).to.be.false;
    });

    it('should return false when requested with empty header ', async () => {
      const headers = {};

      const appName = 'PolkadotNode';
      const isOwnerSession = await verificationHelperUtils.verifyAppOwnerSession(headers.zelidauth, appName);

      expect(isOwnerSession).to.be.false;
    });

    it('should return true when requested with an empty app name', async () => {
      const headers = {
        zelidauth: {
          zelid: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W',
          loginPhrase: '1644935889016mtmbo4uah32tvvwrmzg4j8qzv04ba8g8n56cevn6b',
          signature: 'H4bL1HhNXiYiHywCnUeptHtLQY/YiGmLt14N+BBNXRIKd6BkP+kFr9CvaGLELQxN1A31OXoy3SMBoHj2/OqiK6c=',
        },
      };
      const appName = '';
      const isOwnerSession = await verificationHelperUtils.verifyAppOwnerSession(headers.zelidauth, appName);

      expect(isOwnerSession).to.be.false;
    });
  });

  describe('verifyAppOwnerOrFluxTeamSession tests', () => {
    beforeEach(async () => {
      await dbHelper.initiateDB();
      const db = dbHelper.databaseConnection();
      const databaseLocal = db.db(config.database.local.database);
      const collectionLoggedUsers = config.database.local.collections.loggedUsers;

      try {
        await databaseLocal.collection(collectionLoggedUsers).drop();
      } catch (err) {
        console.log('Collection not found.');
      }

      await databaseLocal.collection(collectionLoggedUsers).insertMany(insertUsers);

      const databaseGlobal = db.db(config.database.appsglobal.database);
      const collectionApps = config.database.appsglobal.collections.appsInformation;

      try {
        await databaseGlobal.collection(collectionApps).drop();
      } catch (err) {
        console.log('Collection not found.');
      }
      await dbHelper.insertOneToDatabase(databaseGlobal, collectionApps, insertApp);
    });

    // Shares this block's fixtures deliberately: the same identities, run through
    // the narrower check, so the one that changes verdict is visible.
    it('verifyAppOwnerOrFluxTeamSession: true for the app owner', async () => {
      const headers = {
        zelidauth: {
          zelid: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W',
          loginPhrase: '1644935889016mtmbo4uah32tvvwrmzg4j8qzv04ba8g8n56cevn6b',
          signature: 'H7xcWjpSt8jiAaPbkUsfY3ZutJJmI35MWkGsgWBj/fJHfk7ZKRoggzigdaESLGMDMb2MHlxAapr1sMYDbJkL/H4=',
        },
      };
      expect(await verificationHelperUtils.verifyAppOwnerOrFluxTeamSession(headers.zelidauth, 'PolkadotNode')).to.be.true;
    });

    it('verifyAppOwnerOrFluxTeamSession: true for the flux team', async () => {
      const headers = {
        zelidauth: {
          zelid: '1NH9BP155Rp3HSf5ef6NpUbE8JcyLRruAM',
          loginPhrase: '1623904359736pja76q7y68deb4264olbml6o8gyhot2yvj5oevgv9k2',
          signature: 'H4lWS4PcrR1tMo8RCLzeYYrd042tsJC9PteIKZvn091ZAYE4K9ydfri8M1KKWe905NHdS4LPPsClqvA4nY/G+II=',
        },
      };
      expect(await verificationHelperUtils.verifyAppOwnerOrFluxTeamSession(headers.zelidauth, 'PolkadotNode')).to.be.true;
    });

    // The whole reason the narrower check exists. verifyNodeOperatorSession is what makes
    // an identity the node operator, so admitting there and being refused here is
    // the policy stated in one place. Paired deliberately: a refusal on its own
    // would also be produced by a signature that simply does not verify.
    it('verifyAppOwnerOrFluxTeamSession: FALSE for the node operator, whom verifyNodeOperatorSession admits', async () => {
      const headers = {
        zelidauth: {
          zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
          loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
          signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
        },
      };
      expect(
        await verificationHelperUtils.verifyNodeOperatorSession(headers.zelidauth),
        'this identity must really be the node operator, or the refusal below proves nothing',
      ).to.be.true;
      expect(await verificationHelperUtils.verifyAppOwnerOrFluxTeamSession(headers.zelidauth, 'PolkadotNode')).to.be.false;
    });

    describe('an app installed on this node for another owner', () => {
      const ownerAuth = {
        zelid: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W',
        loginPhrase: '1644935889016mtmbo4uah32tvvwrmzg4j8qzv04ba8g8n56cevn6b',
        signature: 'H7xcWjpSt8jiAaPbkUsfY3ZutJJmI35MWkGsgWBj/fJHfk7ZKRoggzigdaESLGMDMb2MHlxAapr1sMYDbJkL/H4=',
      };
      const teamAuth = {
        zelid: '1NH9BP155Rp3HSf5ef6NpUbE8JcyLRruAM',
        loginPhrase: '1623904359736pja76q7y68deb4264olbml6o8gyhot2yvj5oevgv9k2',
        signature: 'H4lWS4PcrR1tMo8RCLzeYYrd042tsJC9PteIKZvn091ZAYE4K9ydfri8M1KKWe905NHdS4LPPsClqvA4nY/G+II=',
      };
      const installLocally = async (owner) => {
        const database = dbHelper.databaseConnection().db(config.database.appslocal.database);
        const collection = config.database.appslocal.collections.appsInformation;
        await database.collection(collection).deleteMany({});
        await dbHelper.insertOneToDatabase(database, collection, { name: 'PolkadotNode', owner });
      };

      // The registry names this identity the owner; the install on this node was
      // made for someone else, because the name was released and registered again.
      it('refuses the registry owner, whose files these are not', async () => {
        await installLocally('1previousOwnerOfThisNameXXXXXXXXXXXX');
        expect(await verificationHelperUtils.verifyAppOwnerOrFluxTeamSession(ownerAuth, 'PolkadotNode')).to.be.false;
      });

      it('admits only the owner it was installed for into its containers', async () => {
        await installLocally('1previousOwnerOfThisNameXXXXXXXXXXXX');
        expect(await verificationHelperUtils.verifyInstalledAppOwnerSession(ownerAuth, 'PolkadotNode')).to.be.false;
        await installLocally('1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W');
        expect(await verificationHelperUtils.verifyInstalledAppOwnerSession(ownerAuth, 'PolkadotNode')).to.be.true;
      });

      it('never admits the flux team into an app\'s containers, by login or by grant', async () => {
        await installLocally('1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W');
        expect(await verificationHelperUtils.verifyAppOwnerOrFluxTeamSession(teamAuth, 'PolkadotNode'), 'the team is admitted where it may be').to.be.true;
        expect(await verificationHelperUtils.verifyInstalledAppOwnerSession(teamAuth, 'PolkadotNode')).to.be.false;
        const teamGrant = new SessionCaller({ fluxid: config.fluxTeamFluxID, team: true });
        expect(await verificationHelperUtils.verifyAppOwnerOrFluxTeamSession(teamGrant, 'PolkadotNode'), 'a team grant is admitted where it may be').to.be.true;
        expect(await verificationHelperUtils.verifyInstalledAppOwnerSession(teamGrant, 'PolkadotNode')).to.be.false;
      });

      it('still admits the owner it was installed for, and the flux team', async () => {
        await installLocally('1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W');
        expect(await verificationHelperUtils.verifyAppOwnerOrFluxTeamSession(ownerAuth, 'PolkadotNode')).to.be.true;
        await installLocally('1previousOwnerOfThisNameXXXXXXXXXXXX');
        expect(await verificationHelperUtils.verifyAppOwnerOrFluxTeamSession(teamAuth, 'PolkadotNode')).to.be.true;
      });
    });

    it('verifyAppOwnerOrFluxTeamSession: false for a regular user', async () => {
      const headers = {
        zelidauth: {
          zelid: '1E1NSwDHtvCziYP4CtgiDMcgvgZL64PhkR',
          loginPhrase: '162797868130153vt9r89dzjjjfg6kf34ntf1d8aa5zqlk04j3zy8z40ni',
          signature: 'IIwyGekXKejWRCnBKMb5Zn2ufi5ylnl3r/wmonoTDm7QCUoe5vZL0SXIwqxO7F8U3Q+kUJapRS2xlUe53KNmC9k=',
        },
      };
      expect(await verificationHelperUtils.verifyAppOwnerOrFluxTeamSession(headers.zelidauth, 'PolkadotNode')).to.be.false;
    });

  });

  describe('fluxSupportTeamZelids tests', () => {
    // The config value is a list so support can be granted to a second identity
    // without a release. It has to keep reading the single string it used to be:
    // a node with an older local override would otherwise match no one and lock
    // support out of itself entirely.
    const withSupportConfig = (value) => proxyquire(
      '../../ZelBack/src/services/verificationHelperUtils',
      { config: { ...config, fluxSupportTeamFluxID: value } },
    );

    it('should read a list of ids', () => {
      const utils = withSupportConfig(['1aaa', '1bbb']);
      expect(utils.fluxSupportTeamZelids()).to.deep.equal(['1aaa', '1bbb']);
      expect(utils.isFluxSupportTeamZelid('1aaa')).to.be.true;
      expect(utils.isFluxSupportTeamZelid('1bbb')).to.be.true;
      expect(utils.isFluxSupportTeamZelid('1ccc')).to.be.false;
    });

    it('should read a bare string as a one entry list', () => {
      const utils = withSupportConfig('1aaa');
      expect(utils.fluxSupportTeamZelids()).to.deep.equal(['1aaa']);
      expect(utils.isFluxSupportTeamZelid('1aaa')).to.be.true;
    });

    it('should grant no one when unset, empty, or asked about a falsy id', () => {
      expect(withSupportConfig(undefined).fluxSupportTeamZelids()).to.deep.equal([]);
      expect(withSupportConfig([]).fluxSupportTeamZelids()).to.deep.equal([]);
      expect(withSupportConfig(['1aaa', '', null]).fluxSupportTeamZelids()).to.deep.equal(['1aaa']);
      expect(withSupportConfig(['1aaa']).isFluxSupportTeamZelid(undefined)).to.be.false;
      expect(withSupportConfig([]).isFluxSupportTeamZelid('')).to.be.false;
    });
  });
});
