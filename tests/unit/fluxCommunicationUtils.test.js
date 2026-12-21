const chai = require('chai');
const cacheManager = require('../../ZelBack/src/services/utils/cacheManager').default;
const networkStateService = require('../../ZelBack/src/services/networkStateService');
const fluxnodeAddressRecord = require('../../ZelBack/src/services/fluxnodeAddressRecord');
const sinon = require('sinon');

const { expect } = chai;
const fluxCommunicationUtils = require('../../ZelBack/src/services/fluxCommunicationUtils');

const { VerifyResult } = fluxCommunicationUtils;
const fluxCommunicationMessagesSender = require('../../ZelBack/src/services/fluxCommunicationMessagesSender');
const daemonServiceFluxnodeRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceFluxnodeRpcs');
const fluxList = require('./data/listfluxnodes.json');

describe('fluxCommunicationUtils tests', () => {
  describe('deterministicFluxList tests', () => {
    const deterministicFluxnodeListResponseBase = {
      data: [
        {
          collateral: 'COutPoint(38c04da72786b08adb309259cdd6d2128ea9059d0334afca127a5dc4e75bf174, 0)',
          txhash: '38c04da72786b08adb309259cdd6d2128ea9059d0334afca127a5dc4e75bf174',
          outidx: '0',
          ip: '47.199.51.61:16137',
          network: '',
          added_height: 1076533,
          confirmed_height: 1076535,
          last_confirmed_height: 1079888,
          last_paid_height: 1077653,
          tier: 'CUMULUS',
          payment_address: 't1Z6mWoCrFC2g3iTCFdFkYdTfwtG84E3y2o',
          pubkey: '04378c8585d45861c8783f9c8cd0c85478164c12ce3fd13af1b44ebc8fe1ad6c786e92b211cb9566c596b6e2454d394a06bc44f748afb3c9ee48caa096d704abac',
          activesince: '1647197272',
          lastpaid: '1647333786',
          amount: '1000.00',
          rank: 0,
        },
        {
          collateral: 'COutPoint(46c9ae0313fc128d0fb4327f5babc7868fe557035b58e0a7cb475cfd8819f8c7, 0)',
          txhash: '46c9ae0313fc128d0fb4327f5babc7868fe557035b58e0a7cb475cfd8819f8c7',
          outidx: '0',
          ip: '47.199.51.61:16147',
          network: '',
          added_height: 1079638,
          confirmed_height: 1079642,
          last_confirmed_height: 1079889,
          last_paid_height: 0,
          tier: 'CUMULUS',
          payment_address: 't1UHecy6WiSJXs4Zqt5UvVdRDF7PMbZJK7q',
          pubkey: '04d50620a31f045c61be42bad44b7a9424ffb6de37bf256b88f00e118e59736165255f2f4585b36c7e1f8f3e20db4fa4e55e61cc01dc7a5cd2b2ed0153627588dc',
          activesince: '1647572455',
          lastpaid: '1516980000',
          amount: '1000.00',
          rank: 1,
        },
        {
          collateral: 'COutPoint(43c9ae0313fc128d0fb4327f5babc7868fe557135b58e0a7cb475cdd8819f8c8, 0)',
          txhash: '43c9ae0313fc128d0fb4327f5babc7868fe557135b58e0a7cb475cdd8819f8c8',
          outidx: '0',
          ip: '44.192.51.11:16147',
          network: '',
          added_height: 123456,
          confirmed_height: 1234567,
          last_confirmed_height: 123456,
          last_paid_height: 0,
          tier: 'CUMULUS',
          payment_address: 't1UHecyqtF7PMb6WiSJXs4ZZJK7q5UvVdRD',
          pubkey: '04d50620a31f045c61be42bad44b7a9424ffb6de37bf256b88f00e118e59736165255f2f4585b36c7e1f8f3e20db4fa4e55e61cc01dc7a5cd2b2ed0153627588dc',
          activesince: '1647572455',
          lastpaid: '1516980000',
          amount: '2000.00',
          rank: 1,
        },
      ],
    };
    let daemonStub;
    let networkStateStub;
    let networkStateByPubkeyStub;

    beforeEach(() => {
      cacheManager.resetCaches();
      daemonStub = sinon.stub(daemonServiceFluxnodeRpcs, 'viewDeterministicFluxNodeList');
      sinon.stub(networkStateService, 'waitStarted').resolves();
      networkStateStub = sinon.stub(networkStateService, 'networkState');
      networkStateByPubkeyStub = sinon.stub(networkStateService, 'getFluxnodesByPubkey');
    });

    afterEach(() => {
      daemonStub.restore();
      sinon.restore();
    });

    it('should return the whole list if the filter was not provided', async () => {
      networkStateStub.returns(deterministicFluxnodeListResponseBase);

      const deterministicFluxListResult = await fluxCommunicationUtils.deterministicFluxList();

      expect(deterministicFluxListResult).to.eql(deterministicFluxnodeListResponseBase);
      sinon.assert.calledOnce(networkStateStub);
    });

    it('should return the list filtered by public key', async () => {
      const filteredPubKey = '04d50620a31f045c61be42bad44b7a9424ffb6de37bf256b88f00e118e59736165255f2f4585b36c7e1f8f3e20db4fa4e55e61cc01dc7a5cd2b2ed0153627588dc';
      const stateResult = new Map(
        [
          ['47.199.51.61:16147',
            {
              collateral: 'COutPoint(46c9ae0313fc128d0fb4327f5babc7868fe557035b58e0a7cb475cfd8819f8c7, 0)',
              txhash: '46c9ae0313fc128d0fb4327f5babc7868fe557035b58e0a7cb475cfd8819f8c7',
              outidx: '0',
              ip: '47.199.51.61:16147',
              network: '',
              added_height: 1079638,
              confirmed_height: 1079642,
              last_confirmed_height: 1079889,
              last_paid_height: 0,
              tier: 'CUMULUS',
              payment_address: 't1UHecy6WiSJXs4Zqt5UvVdRDF7PMbZJK7q',
              pubkey: '04d50620a31f045c61be42bad44b7a9424ffb6de37bf256b88f00e118e59736165255f2f4585b36c7e1f8f3e20db4fa4e55e61cc01dc7a5cd2b2ed0153627588dc',
              activesince: '1647572455',
              lastpaid: '1516980000',
              amount: '1000.00',
              rank: 1,
            }], ['44.192.51.11:16147',
            {
              collateral: 'COutPoint(43c9ae0313fc128d0fb4327f5babc7868fe557135b58e0a7cb475cdd8819f8c8, 0)',
              txhash: '43c9ae0313fc128d0fb4327f5babc7868fe557135b58e0a7cb475cdd8819f8c8',
              outidx: '0',
              ip: '44.192.51.11:16147',
              network: '',
              added_height: 123456,
              confirmed_height: 1234567,
              last_confirmed_height: 123456,
              last_paid_height: 0,
              tier: 'CUMULUS',
              payment_address: 't1UHecyqtF7PMb6WiSJXs4ZZJK7q5UvVdRD',
              pubkey: '04d50620a31f045c61be42bad44b7a9424ffb6de37bf256b88f00e118e59736165255f2f4585b36c7e1f8f3e20db4fa4e55e61cc01dc7a5cd2b2ed0153627588dc',
              activesince: '1647572455',
              lastpaid: '1516980000',
              amount: '2000.00',
              rank: 1,
            },
          ],
        ],
      );

      const expectedResult = [
        {
          collateral: 'COutPoint(46c9ae0313fc128d0fb4327f5babc7868fe557035b58e0a7cb475cfd8819f8c7, 0)',
          txhash: '46c9ae0313fc128d0fb4327f5babc7868fe557035b58e0a7cb475cfd8819f8c7',
          outidx: '0',
          ip: '47.199.51.61:16147',
          network: '',
          added_height: 1079638,
          confirmed_height: 1079642,
          last_confirmed_height: 1079889,
          last_paid_height: 0,
          tier: 'CUMULUS',
          payment_address: 't1UHecy6WiSJXs4Zqt5UvVdRDF7PMbZJK7q',
          pubkey: '04d50620a31f045c61be42bad44b7a9424ffb6de37bf256b88f00e118e59736165255f2f4585b36c7e1f8f3e20db4fa4e55e61cc01dc7a5cd2b2ed0153627588dc',
          activesince: '1647572455',
          lastpaid: '1516980000',
          amount: '1000.00',
          rank: 1,
        },
        {
          collateral: 'COutPoint(43c9ae0313fc128d0fb4327f5babc7868fe557135b58e0a7cb475cdd8819f8c8, 0)',
          txhash: '43c9ae0313fc128d0fb4327f5babc7868fe557135b58e0a7cb475cdd8819f8c8',
          outidx: '0',
          ip: '44.192.51.11:16147',
          network: '',
          added_height: 123456,
          confirmed_height: 1234567,
          last_confirmed_height: 123456,
          last_paid_height: 0,
          tier: 'CUMULUS',
          payment_address: 't1UHecyqtF7PMb6WiSJXs4ZZJK7q5UvVdRD',
          pubkey: '04d50620a31f045c61be42bad44b7a9424ffb6de37bf256b88f00e118e59736165255f2f4585b36c7e1f8f3e20db4fa4e55e61cc01dc7a5cd2b2ed0153627588dc',
          activesince: '1647572455',
          lastpaid: '1516980000',
          amount: '2000.00',
          rank: 1,
        },
      ];

      networkStateByPubkeyStub.resolves(stateResult);

      const deterministicFluxListResult = await fluxCommunicationUtils.deterministicFluxList({ filter: filteredPubKey });

      expect(deterministicFluxListResult).to.eql(expectedResult);
      sinon.assert.calledOnce(networkStateByPubkeyStub);
    });

    it('should return an array of socketAddresses if requested', async () => {
      const stateResult = [
        {
          collateral: 'COutPoint(46c9ae0313fc128d0fb4327f5babc7868fe557035b58e0a7cb475cfd8819f8c7, 0)',
          txhash: '46c9ae0313fc128d0fb4327f5babc7868fe557035b58e0a7cb475cfd8819f8c7',
          outidx: '0',
          ip: '47.199.51.61:16147',
          network: '',
          added_height: 1079638,
          confirmed_height: 1079642,
          last_confirmed_height: 1079889,
          last_paid_height: 0,
          tier: 'CUMULUS',
          payment_address: 't1UHecy6WiSJXs4Zqt5UvVdRDF7PMbZJK7q',
          pubkey: '04d50620a31f045c61be42bad44b7a9424ffb6de37bf256b88f00e118e59736165255f2f4585b36c7e1f8f3e20db4fa4e55e61cc01dc7a5cd2b2ed0153627588dc',
          activesince: '1647572455',
          lastpaid: '1516980000',
          amount: '1000.00',
          rank: 1,
        },
        {
          collateral: 'COutPoint(43c9ae0313fc128d0fb4327f5babc7868fe557135b58e0a7cb475cdd8819f8c8, 0)',
          txhash: '43c9ae0313fc128d0fb4327f5babc7868fe557135b58e0a7cb475cdd8819f8c8',
          outidx: '0',
          ip: '44.192.51.11:16147',
          network: '',
          added_height: 123456,
          confirmed_height: 1234567,
          last_confirmed_height: 123456,
          last_paid_height: 0,
          tier: 'CUMULUS',
          payment_address: 't1UHecyqtF7PMb6WiSJXs4ZZJK7q5UvVdRD',
          pubkey: '04d50620a31f045c61be42bad44b7a9424ffb6de37bf256b88f00e118e59736165255f2f4585b36c7e1f8f3e20db4fa4e55e61cc01dc7a5cd2b2ed0153627588dc',
          activesince: '1647572455',
          lastpaid: '1516980000',
          amount: '2000.00',
          rank: 1,
        },
      ];

      const expected = ['47.199.51.61:16147', '44.192.51.11:16147'];

      networkStateStub.returns(stateResult);

      const deterministicFluxListResult = await fluxCommunicationUtils.deterministicFluxList({ addressOnly: true });

      expect(deterministicFluxListResult).to.eql(expected);
      sinon.assert.calledOnce(networkStateStub);
    });

    it('should return an array of socketAddresses if requested', async () => {
      const stateResult = [
        {
          collateral: 'COutPoint(46c9ae0313fc128d0fb4327f5babc7868fe557035b58e0a7cb475cfd8819f8c7, 0)',
          txhash: '46c9ae0313fc128d0fb4327f5babc7868fe557035b58e0a7cb475cfd8819f8c7',
          outidx: '0',
          ip: '47.199.51.61:16147',
          network: '',
          added_height: 1079638,
          confirmed_height: 1079642,
          last_confirmed_height: 1079889,
          last_paid_height: 0,
          tier: 'CUMULUS',
          payment_address: 't1UHecy6WiSJXs4Zqt5UvVdRDF7PMbZJK7q',
          pubkey: '04d50620a31f045c61be42bad44b7a9424ffb6de37bf256b88f00e118e59736165255f2f4585b36c7e1f8f3e20db4fa4e55e61cc01dc7a5cd2b2ed0153627588dc',
          activesince: '1647572455',
          lastpaid: '1516980000',
          amount: '1000.00',
          rank: 1,
        },
        {
          collateral: 'COutPoint(43c9ae0313fc128d0fb4327f5babc7868fe557135b58e0a7cb475cdd8819f8c8, 0)',
          txhash: '43c9ae0313fc128d0fb4327f5babc7868fe557135b58e0a7cb475cdd8819f8c8',
          outidx: '0',
          ip: '44.192.51.11:16147',
          network: '',
          added_height: 123456,
          confirmed_height: 1234567,
          last_confirmed_height: 123456,
          last_paid_height: 0,
          tier: 'CUMULUS',
          payment_address: 't1UHecyqtF7PMb6WiSJXs4ZZJK7q5UvVdRD',
          pubkey: '04d50620a31f045c61be42bad44b7a9424ffb6de37bf256b88f00e118e59736165255f2f4585b36c7e1f8f3e20db4fa4e55e61cc01dc7a5cd2b2ed0153627588dc',
          activesince: '1647572455',
          lastpaid: '1516980000',
          amount: '2000.00',
          rank: 1,
        },
      ];

      const expected = ['47.199.51.61:16147', '44.192.51.11:16147'];

      networkStateStub.returns(stateResult);

      const deterministicFluxListResult = await fluxCommunicationUtils.deterministicFluxList({ addressOnly: true });

      expect(deterministicFluxListResult).to.eql(expected);
      sinon.assert.calledOnce(networkStateStub);
    });

    it('should return an empty list if the public key does not match', async () => {
      const filteredPubKey = '04d50620a31f045c61be42bad44b7a9424asdfde37bf256b88f00e118e59736165255f2f4585b36c7e1f8f3e20db4fa4e55e61cc01dc7a5cd2b2ed0153627588dc';
      const expectedResult = [];

      networkStateByPubkeyStub.resolves(null);

      const deterministicFluxListResult = await fluxCommunicationUtils.deterministicFluxList({ filter: filteredPubKey });

      expect(deterministicFluxListResult).to.eql(expectedResult);
      sinon.assert.calledOnce(networkStateByPubkeyStub);
    });
  });

  describe('verifyOriginalFluxBroadcast tests', () => {
    // Function extends the verifyFluxBroadcast function, only adding time verification.
    // Message can't be older than 5 minutes.
    const privKey = '5JTeg79dTLzzHXoJPALMWuoGDM8QmLj4n5f6MeFjx8dzsirvjAh';
    const pubKey = '0474eb4690689bb408139249eda7f361b7881c4254ccbe303d3b4d58c2b48897d0f070b44944941998551f9ea0e1befd96f13adf171c07c885e62d0c2af56d3dab';
    const data = {
      app: 'testapp',
      data: 'test',
      type: 'fluxapptestmessage',
    };
    const message = JSON.stringify(data);
    let networkStateByPubkeyStub;

    beforeEach(() => {
      networkStateByPubkeyStub = sinon.stub(networkStateService, 'getFluxnodesByPubkey');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return true if broadcast is verifiable, no current timestamp provided', async () => {
      const timestamp = Date.now();
      const version = 1;
      const messageToSign = version + message + timestamp;
      const signature = await fluxCommunicationMessagesSender.getFluxMessageSignature(messageToSign, privKey);
      const dataToSend = {
        version,
        pubKey,
        timestamp,
        data,
        signature,
      };

      const stateResult = new Map([['1.2.3.4:16127', { data: 'here' }]]);

      networkStateByPubkeyStub.resolves(stateResult);

      const isValid = await fluxCommunicationUtils.verifyOriginalFluxBroadcast(dataToSend);

      expect(isValid).to.equal(VerifyResult.OK);
    });

    it('should return false if the message has been sent more than 5 minutes ago, no current timestamp provided', async () => {
      const timeStamp = Date.now() - 340000;
      const version = 1;
      const messageToSign = version + message + timeStamp;
      const signature = await fluxCommunicationMessagesSender.getFluxMessageSignature(messageToSign, privKey);
      const dataToSend = {
        version,
        pubKey,
        timestamp: timeStamp,
        data,
        signature,
      };

      const isValid = await fluxCommunicationUtils.verifyOriginalFluxBroadcast(dataToSend, null, fluxList);

      expect(isValid).to.equal(VerifyResult.MALFORMED);
    });

    it('should return true if broadcast is verifiable, current timestamp provided', async () => {
      const timeStamp = Date.now();
      const version = 1;
      const messageToSign = version + message + timeStamp;
      const signature = await fluxCommunicationMessagesSender.getFluxMessageSignature(messageToSign, privKey);
      const dataToSend = {
        version,
        pubKey,
        timestamp: timeStamp,
        data,
        signature,
      };
      const providedTimestamp = Date.now() + 100;

      const stateResult = new Map([['1.2.3.4:16127', { data: 'here' }]]);

      networkStateByPubkeyStub.resolves(stateResult);

      const isValid = await fluxCommunicationUtils.verifyOriginalFluxBroadcast(dataToSend, providedTimestamp);

      expect(isValid).to.equal(VerifyResult.OK);
    });

    it('should return false if the message has been sent more than 5 minutes ago, current timestamp provided', async () => {
      const timeStamp = Date.now() - 340000;
      const version = 1;
      const messageToSign = version + message + timeStamp;
      const signature = await fluxCommunicationMessagesSender.getFluxMessageSignature(messageToSign, privKey);
      const dataToSend = {
        version,
        pubKey,
        timestamp: timeStamp,
        data,
        signature,
      };
      const providedTimestamp = Date.now() + 100;

      const isValid = await fluxCommunicationUtils.verifyOriginalFluxBroadcast(dataToSend, providedTimestamp);

      expect(isValid).to.equal(VerifyResult.MALFORMED);
    });
  });
  describe('verifyFluxBroadcast tests', () => {
    const privKey = '5JTeg79dTLzzHXoJPALMWuoGDM8QmLj4n5f6MeFjx8dzsirvjAh';
    const pubKey = '0474eb4690689bb408139249eda7f361b7881c4254ccbe303d3b4d58c2b48897d0f070b44944941998551f9ea0e1befd96f13adf171c07c885e62d0c2af56d3dab';
    const badPubKey = '074eb4690689bb408139249eda7f361b7881c4254ccbe303d3b4d58c2b48897d0f070b44944941998551f9ea0e1befd96f13adf171c07c885e62d0c2af56d3dab';
    const data = {
      app: 'testapp',
      data: 'test',
    };
    const message = JSON.stringify(data);

    afterEach(() => {
      sinon.restore();
    });

    it('should return false if public key is invalid', async () => {
      const timeStamp = Date.now();
      const version = 1;
      const messageToSign = version + message + timeStamp;
      const signature = await fluxCommunicationMessagesSender.getFluxMessageSignature(messageToSign, privKey);
      const dataToSend = {
        version,
        pubKey: badPubKey,
        timestamp: timeStamp,
        data,
        signature,
      };

      const isValid = await fluxCommunicationUtils.verifyFluxBroadcast(dataToSend, fluxList);

      expect(isValid).to.equal(VerifyResult.MALFORMED);
    });

    // Version 1 names its signer by a node key, in either form the node list holds;
    // anything else, a version 2 signer's `{from}` among them, is not one.
    describe('a version 1 signer that is not a node key', () => {
      const compressed = `02${'ab'.repeat(32)}`;
      const running = {
        type: 'fluxapprunning', version: 1, name: 'testapp', hash: 'ab'.repeat(32), ip: '1.2.3.4:16127', broadcastedAt: Date.now(), runningSince: Date.now(),
      };
      const sent = async (signerKey) => {
        const timeStamp = Date.now();
        const signature = await fluxCommunicationMessagesSender.getFluxMessageSignature(`1${JSON.stringify(running)}${timeStamp}`, privKey);
        return fluxCommunicationUtils.verifyFluxBroadcast({
          version: 1, pubKey: signerKey, timestamp: timeStamp, data: running, signature,
        }, fluxList);
      };

      it('is refused as malformed: a collateral shaped as a version 2 signer, a wrong prefix or a wrong length', async () => {
        const collateral = `${'cd'.repeat(32)}:0`;
        for (const signerKey of [{ from: collateral }, [pubKey], `05${'ab'.repeat(64)}`, `${compressed}00`, `03${'ab'.repeat(31)}`, `04${'zz'.repeat(64)}`]) {
          // eslint-disable-next-line no-await-in-loop
          expect(await sent(signerKey), JSON.stringify(signerKey)).to.equal(VerifyResult.MALFORMED);
        }
      });

      it('is a node key in either form: compressed and uncompressed pass the shape', async () => {
        expect(await sent(compressed)).to.not.equal(VerifyResult.MALFORMED);
        expect(await sent(pubKey)).to.not.equal(VerifyResult.MALFORMED);
      });
    });

    it('should return false if version is not 1', async () => {
      const timeStamp = Date.now();
      const version = 2;
      const messageToSign = version + message + timeStamp;
      const signature = await fluxCommunicationMessagesSender.getFluxMessageSignature(messageToSign, privKey);
      const dataToSend = {
        version,
        pubKey,
        timestamp: timeStamp,
        data,
        signature,
      };

      const isValid = await fluxCommunicationUtils.verifyFluxBroadcast(dataToSend, fluxList);

      expect(isValid).to.equal(VerifyResult.MALFORMED);
    });

    it('should return false if the message has timestamp greater than 120s in the future', async () => {
      const timeStamp = Date.now() + 240000;
      const version = 1;
      const messageToSign = version + message + timeStamp;
      const signature = await fluxCommunicationMessagesSender.getFluxMessageSignature(messageToSign, privKey);
      const dataToSend = {
        version,
        pubKey,
        timestamp: timeStamp,
        data,
        signature,
      };

      const isValid = await fluxCommunicationUtils.verifyFluxBroadcast(dataToSend, fluxList);

      expect(isValid).to.equal(VerifyResult.MALFORMED);
    });

    it('should return false if the signature is invalid', async () => {
      const timeStamp = Date.now();
      const version = 1;
      const dataToSend = {
        version,
        pubKey,
        timestamp: timeStamp,
        data,
        signature: 'test12341234567',
      };

      const isValid = await fluxCommunicationUtils.verifyFluxBroadcast(dataToSend, fluxList);

      expect(isValid).to.equal(VerifyResult.MALFORMED);
    });
  });

  describe('countResults', () => {
    it('counts each result by its own name, a refused move and a version not in force among them', () => {
      const { VerifyResult } = fluxCommunicationUtils;
      const verdicts = [VerifyResult.OK, VerifyResult.MOVE_REFUSED, VerifyResult.NODE_NOT_FOUND, VerifyResult.OK,
        VerifyResult.VERSION_NOT_IN_FORCE, VerifyResult.MISDATED].map((result) => ({ result }));

      expect(fluxCommunicationUtils.countResults(verdicts)).to.deep.equal({
        [VerifyResult.OK]: 2,
        [VerifyResult.MOVE_REFUSED]: 1,
        [VerifyResult.NODE_NOT_FOUND]: 1,
        [VerifyResult.VERSION_NOT_IN_FORCE]: 1,
        [VerifyResult.MISDATED]: 1,
      });
    });
  });

  describe('mayRelay tests', () => {
    it('relays a broadcast younger than the relay window, and none older though it is still taken', () => {
      const now = Date.now();
      const { BROADCAST_RELAY_MS, BROADCAST_ACCEPT_MS } = fluxCommunicationUtils;

      expect(fluxCommunicationUtils.mayRelay({ timestamp: now - BROADCAST_RELAY_MS + 1000 }, now)).to.equal(true);
      const tooOldToRelay = { timestamp: now - BROADCAST_RELAY_MS - 1000 };
      expect(fluxCommunicationUtils.mayRelay(tooOldToRelay, now)).to.equal(false);
      expect(fluxCommunicationUtils.verifyTimestampInFluxBroadcast(tooOldToRelay, now), 'taken').to.equal(true);
      expect(BROADCAST_RELAY_MS, 'relay window inside the accept window').to.be.below(BROADCAST_ACCEPT_MS);
    });

    it('relays no broadcast whose timestamp is not a number', () => {
      [String(Date.now()), null, undefined, NaN, 0].forEach((timestamp) => {
        expect(fluxCommunicationUtils.mayRelay({ timestamp })).to.equal(false);
      });
    });
  });

  describe('verifyTimestampInFluxBroadcast tests', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('should return true if message timestamp is now, no current timestamp provided', async () => {
      const timeStamp = Date.now();
      const data = {
        timestamp: timeStamp,
      };

      const isValid = fluxCommunicationUtils.verifyTimestampInFluxBroadcast(data);

      expect(isValid).to.equal(true);
    });

    it('should return true if message timestamp is now, timestamp provided', async () => {
      const timeStamp = Date.now();
      const providedTimestamp = Date.now() + 100;
      const data = {
        timestamp: timeStamp,
      };

      const isValid = fluxCommunicationUtils.verifyTimestampInFluxBroadcast(data, providedTimestamp);

      expect(isValid).to.equal(true);
    });

    it('should return false if message timestamp is more than 5 minutes ago, current timestamp provided', async () => {
      const timeStamp = Date.now() - 340000;
      const providedTimestamp = Date.now() + 100;
      const data = {
        timestamp: timeStamp,
      };

      const isValid = fluxCommunicationUtils.verifyTimestampInFluxBroadcast(data, providedTimestamp);

      expect(isValid).to.equal(false);
    });

    it('should return false if message timestamp is more than 5 minutes ago, no current timestamp provided', async () => {
      const timeStamp = Date.now() - 340000;
      const data = {
        timestamp: timeStamp,
      };

      const isValid = fluxCommunicationUtils.verifyTimestampInFluxBroadcast(data);

      expect(isValid).to.equal(false);
    });

    // The bound is arithmetic, and these are the types that make it something else.
    // Each is a year old and would read as fresh from a concatenation, so they fail
    // one way with the type checked and the opposite way without it.
    it('refuses a timestamp that is not a number, whatever it would compare as', async () => {
      const aYearAgo = Date.now() - 365 * 24 * 60 * 60 * 1000;

      [String(aYearAgo), [aYearAgo], `${aYearAgo}`.split(''), {}, null, undefined, NaN, 0, -1].forEach((timestamp) => {
        expect(fluxCommunicationUtils.verifyTimestampInFluxBroadcast({ timestamp })).to.equal(false);
      });
    });

    // A signed broadcast's preimage is version + message + timestamp joined as text,
    // so the number and its string are indistinguishable to the signature: without
    // the type, re-typing the field is a captured message that never expires.
    it('refuses a fresh timestamp sent as a string, which a signature cannot tell from the number', async () => {
      const now = Date.now();

      expect(fluxCommunicationUtils.verifyTimestampInFluxBroadcast({ timestamp: String(now) }, now)).to.equal(false);
      expect(fluxCommunicationUtils.verifyTimestampInFluxBroadcast({ timestamp: now }, now)).to.equal(true);
    });
  });

  describe('verifyFluxBroadcast fluxipchanged tests', () => {
    const privKey = '5JTeg79dTLzzHXoJPALMWuoGDM8QmLj4n5f6MeFjx8dzsirvjAh';
    const pubKey = '0474eb4690689bb408139249eda7f361b7881c4254ccbe303d3b4d58c2b48897d0f070b44944941998551f9ea0e1befd96f13adf171c07c885e62d0c2af56d3dab';
    const OLD = '72.89.45.236:16137';
    const NEW = '108.6.236.4:16137';
    let listedAt;

    const signed = async (data) => {
      const timestamp = Date.now();
      const signature = await fluxCommunicationMessagesSender.getFluxMessageSignature(1 + JSON.stringify(data) + timestamp, privKey);
      return {
        version: 1, pubKey, timestamp, data, signature,
      };
    };
    const move = () => signed({
      type: 'fluxipchanged', version: 1, oldIP: OLD, newIP: NEW, broadcastedAt: Date.now(),
    });

    let lastConfirmation;

    beforeEach(() => {
      listedAt = sinon.stub(networkStateService, 'getFluxnodeBySocketAddress').resolves(null);
      sinon.stub(fluxnodeAddressRecord, 'whenRecorded').resolves(true);
      // the chain has no record of the node unless a case says
      lastConfirmation = sinon.stub(fluxnodeAddressRecord, 'lastConfirmation').resolves(null);
    });

    afterEach(() => {
      sinon.restore();
    });

    describe('signed by the node the list shows at the address it left', () => {
      const atOld = {
        ip: OLD, pubkey: pubKey, txhash: 'ee'.repeat(32), outidx: '1', last_confirmed_height: 2100,
      };
      const moveAt = (broadcastedAt) => signed({
        type: 'fluxipchanged', version: 1, oldIP: OLD, newIP: NEW, broadcastedAt,
      });

      beforeEach(() => {
        listedAt.withArgs(OLD).resolves(atOld);
      });

      it('accepts a move made after the chain last confirmed the node there: its confirmation is on its way', async () => {
        const madeAt = Date.now() - 60_000;
        lastConfirmation.resolves({ ip: OLD, height: 2100, signedAt: Math.floor((madeAt - 600_000) / 1000) });

        expect(await fluxCommunicationUtils.verifyFluxBroadcast(await moveAt(madeAt))).to.equal(VerifyResult.OK);
        sinon.assert.calledWith(fluxnodeAddressRecord.lastConfirmation, `${'ee'.repeat(32)}:1`);
      });

      it('refuses a move the node signed a confirmation there after: the node went back', async () => {
        const madeAt = Date.now() - 600_000;
        lastConfirmation.resolves({ ip: OLD, height: 2100, signedAt: Math.floor((madeAt + 300_000) / 1000) });

        expect(await fluxCommunicationUtils.verifyFluxBroadcast(await moveAt(madeAt))).to.equal(VerifyResult.MOVE_REFUSED);
      });

      it('accepts a confirmation there signed inside the clock skew allowed after the move', async () => {
        const madeAt = Date.now() - 600_000;
        lastConfirmation.resolves({ ip: OLD, height: 2100, signedAt: Math.floor((madeAt + 60_000) / 1000) });

        expect(await fluxCommunicationUtils.verifyFluxBroadcast(await moveAt(madeAt))).to.equal(VerifyResult.OK);
      });

      it('accepts a move whose node signed its confirmation there before the move, however late it was mined', async () => {
        const madeAt = Date.now() - 600_000;
        lastConfirmation.resolves({ ip: OLD, height: 2140, signedAt: Math.floor((madeAt - 5_000) / 1000) });

        expect(await fluxCommunicationUtils.verifyFluxBroadcast(await moveAt(madeAt))).to.equal(VerifyResult.OK);
      });

      it('accepts a move whose node the record holds with no signing time', async () => {
        lastConfirmation.resolves({ ip: OLD, height: 2100 });

        expect(await fluxCommunicationUtils.verifyFluxBroadcast(await moveAt(Date.now() - 600_000))).to.equal(VerifyResult.OK);
      });

      it('waits for the record to hold the node\'s last confirmation, and defers the move while it cannot', async () => {
        fluxnodeAddressRecord.whenRecorded.resolves(false);

        expect(await fluxCommunicationUtils.verifyFluxBroadcast(await moveAt(Date.now()))).to.equal(VerifyResult.UNREADABLE);
        sinon.assert.calledWith(fluxnodeAddressRecord.whenRecorded, 2100);
      });
    });

    it('accepts a move signed by the node the list still shows at the address it left', async () => {
      listedAt.withArgs(OLD).resolves({ ip: OLD, pubkey: pubKey });

      expect(await fluxCommunicationUtils.verifyFluxBroadcast(await move())).to.equal(VerifyResult.OK);
    });

    it('refuses a move when the node listed at its new address holds another key', async () => {
      listedAt.withArgs(NEW).resolves({ ip: NEW, pubkey: 'anotherkey' });

      expect(await fluxCommunicationUtils.verifyFluxBroadcast(await move())).to.equal(VerifyResult.PUBKEY_MISMATCH);
    });

    it('refuses a move away from an address listed under another key, though the signer is listed at the new one', async () => {
      listedAt.withArgs(OLD).resolves({ ip: OLD, pubkey: 'anotherkey' });
      listedAt.withArgs(NEW).resolves({ ip: NEW, pubkey: pubKey });

      expect(await fluxCommunicationUtils.verifyFluxBroadcast(await move())).to.equal(VerifyResult.PUBKEY_MISMATCH);
    });

    it('accepts a move listed under the signer at both addresses', async () => {
      listedAt.withArgs(OLD).resolves({ ip: OLD, pubkey: pubKey });
      listedAt.withArgs(NEW).resolves({ ip: NEW, pubkey: pubKey });

      expect(await fluxCommunicationUtils.verifyFluxBroadcast(await move())).to.equal(VerifyResult.OK);
    });

    it('refuses a move when neither address is listed', async () => {
      expect(await fluxCommunicationUtils.verifyFluxBroadcast(await move())).to.equal(VerifyResult.NODE_NOT_FOUND);
    });

    it('still checks every other broadcast against its one address only', async () => {
      listedAt.withArgs(NEW).resolves({ ip: NEW, pubkey: pubKey });
      const sigterm = await signed({
        type: 'fluxnodesigterm', ip: OLD, broadcastedAt: Date.now(), version: 1, newIP: NEW,
      });

      expect(await fluxCommunicationUtils.verifyFluxBroadcast(sigterm)).to.equal(VerifyResult.NODE_NOT_FOUND);
    });
  });

  describe('verifyFluxBroadcast fluxnodesigterm tests', () => {
    const privKey = '5JTeg79dTLzzHXoJPALMWuoGDM8QmLj4n5f6MeFjx8dzsirvjAh';
    const pubKey = '0474eb4690689bb408139249eda7f361b7881c4254ccbe303d3b4d58c2b48897d0f070b44944941998551f9ea0e1befd96f13adf171c07c885e62d0c2af56d3dab';
    let networkStateStub;

    beforeEach(() => {
      networkStateStub = sinon.stub(networkStateService, 'getFluxnodeBySocketAddress');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return true for valid fluxnodesigterm message from known node', async () => {
      const nodeIp = '192.168.1.100:16127';
      const broadcastedAt = Date.now();
      const data = {
        type: 'fluxnodesigterm',
        ip: nodeIp,
        broadcastedAt,
        version: 1,
      };
      const message = JSON.stringify(data);
      const timestamp = Date.now();
      const version = 1;
      const messageToSign = version + message + timestamp;
      const signature = await fluxCommunicationMessagesSender.getFluxMessageSignature(messageToSign, privKey);
      const dataToSend = {
        version,
        pubKey,
        timestamp,
        data,
        signature,
      };

      // Mock that node exists in network state with matching pubkey
      networkStateStub.withArgs(nodeIp).resolves({ ip: nodeIp, tier: 'CUMULUS', pubkey: pubKey });

      const isValid = await fluxCommunicationUtils.verifyFluxBroadcast(dataToSend);

      expect(isValid).to.equal(VerifyResult.OK);
    });

    it('should return pubkeyMismatch for fluxnodesigterm message with wrong pubkey', async () => {
      const nodeIp = '192.168.1.100:16127';
      const broadcastedAt = Date.now();
      const data = {
        type: 'fluxnodesigterm',
        ip: nodeIp,
        broadcastedAt,
        version: 1,
      };
      const message = JSON.stringify(data);
      const timestamp = Date.now();
      const version = 1;
      const messageToSign = version + message + timestamp;
      const signature = await fluxCommunicationMessagesSender.getFluxMessageSignature(messageToSign, privKey);
      const dataToSend = {
        version,
        pubKey,
        timestamp,
        data,
        signature,
      };

      // Mock node exists but with a different pubkey
      networkStateStub.withArgs(nodeIp).resolves({ ip: nodeIp, tier: 'CUMULUS', pubkey: 'differentpubkey123' });

      const isValid = await fluxCommunicationUtils.verifyFluxBroadcast(dataToSend);

      expect(isValid).to.equal(VerifyResult.PUBKEY_MISMATCH);
    });

    it('should return false for fluxnodesigterm message from unknown node', async () => {
      const nodeIp = '192.168.1.100:16127';
      const broadcastedAt = Date.now();
      const data = {
        type: 'fluxnodesigterm',
        ip: nodeIp,
        broadcastedAt,
        version: 1,
      };
      const message = JSON.stringify(data);
      const timestamp = Date.now();
      const version = 1;
      const messageToSign = version + message + timestamp;
      const signature = await fluxCommunicationMessagesSender.getFluxMessageSignature(messageToSign, privKey);
      const dataToSend = {
        version,
        pubKey,
        timestamp,
        data,
        signature,
      };

      // Mock that node does NOT exist in network state
      networkStateStub.withArgs(nodeIp).resolves(null);

      const isValid = await fluxCommunicationUtils.verifyFluxBroadcast(dataToSend);

      expect(isValid).to.equal(VerifyResult.NODE_NOT_FOUND);
    });

    it('should return false for fluxnodesigterm message with invalid signature', async () => {
      const nodeIp = '192.168.1.100:16127';
      const broadcastedAt = Date.now();
      const data = {
        type: 'fluxnodesigterm',
        ip: nodeIp,
        broadcastedAt,
        version: 1,
      };
      const timestamp = Date.now();
      const version = 1;
      const dataToSend = {
        version,
        pubKey,
        timestamp,
        data,
        signature: 'invalidsignature12345',
      };

      networkStateStub.withArgs(nodeIp).resolves({ ip: nodeIp, tier: 'CUMULUS', pubkey: pubKey });

      const isValid = await fluxCommunicationUtils.verifyFluxBroadcast(dataToSend);

      expect(isValid).to.equal(VerifyResult.BAD_SIGNATURE);
    });

    it('should return false for fluxnodesigterm message from future', async () => {
      const nodeIp = '192.168.1.100:16127';
      const broadcastedAt = Date.now();
      const data = {
        type: 'fluxnodesigterm',
        ip: nodeIp,
        broadcastedAt,
        version: 1,
      };
      const message = JSON.stringify(data);
      const timestamp = Date.now() + 300000; // 5 minutes in future
      const version = 1;
      const messageToSign = version + message + timestamp;
      const signature = await fluxCommunicationMessagesSender.getFluxMessageSignature(messageToSign, privKey);
      const dataToSend = {
        version,
        pubKey,
        timestamp,
        data,
        signature,
      };

      networkStateStub.withArgs(nodeIp).resolves({ ip: nodeIp, tier: 'CUMULUS' });

      const isValid = await fluxCommunicationUtils.verifyFluxBroadcast(dataToSend);

      expect(isValid).to.equal(VerifyResult.MALFORMED);
    });

    [
      ['a number', (ms) => ms],
      ['a date string', (ms) => new Date(ms).toISOString()],
    ].forEach(([form, dated]) => {
      it(`should refuse, as misdated, a signed message whose broadcastedAt, ${form}, is past the clock skew ahead of now, its timestamp now`, async () => {
        const nodeIp = '192.168.1.100:16127';
        const data = {
          type: 'fluxnodesigterm',
          ip: nodeIp,
          broadcastedAt: dated(Date.now() + fluxCommunicationUtils.BROADCAST_CLOCK_SKEW_MS + 60000),
          version: 1,
        };
        const timestamp = Date.now();
        const version = 1;
        const signature = await fluxCommunicationMessagesSender.getFluxMessageSignature(version + JSON.stringify(data) + timestamp, privKey);
        networkStateStub.withArgs(nodeIp).resolves({ ip: nodeIp, tier: 'CUMULUS', pubkey: pubKey });

        const isValid = await fluxCommunicationUtils.verifyFluxBroadcast({
          version, pubKey, timestamp, data, signature,
        });

        expect(isValid).to.equal(VerifyResult.MISDATED);
      });
    });

    [
      ['past the largest date', 8.64e15 + 1],
      ['a string that names no date', 'soon'],
    ].forEach(([form, broadcastedAt]) => {
      it(`should refuse, as misdated, a signed message whose broadcastedAt is ${form}`, async () => {
        const nodeIp = '192.168.1.100:16127';
        const data = {
          type: 'fluxnodesigterm',
          ip: nodeIp,
          broadcastedAt,
          version: 1,
        };
        const timestamp = Date.now();
        const version = 1;
        const signature = await fluxCommunicationMessagesSender.getFluxMessageSignature(version + JSON.stringify(data) + timestamp, privKey);
        networkStateStub.withArgs(nodeIp).resolves({ ip: nodeIp, tier: 'CUMULUS', pubkey: pubKey });

        const isValid = await fluxCommunicationUtils.verifyFluxBroadcast({
          version, pubKey, timestamp, data, signature,
        });

        expect(isValid).to.equal(VerifyResult.MISDATED);
      });
    });

    // Misdated is the signer's refusal, kept from the relay; a date checked before the signature
    // would let a relay forge one free of charge.
    it('should refuse a misdated message whose signature fails as a bad signature', async () => {
      const nodeIp = '192.168.1.100:16127';
      const data = {
        type: 'fluxnodesigterm',
        ip: nodeIp,
        broadcastedAt: Date.now() + fluxCommunicationUtils.BROADCAST_CLOCK_SKEW_MS + 60000,
        version: 1,
      };
      const timestamp = Date.now();
      const version = 1;
      const signature = await fluxCommunicationMessagesSender.getFluxMessageSignature(`${version}${JSON.stringify({ ...data, ip: '10.0.0.1:16127' })}${timestamp}`, privKey);
      networkStateStub.withArgs(nodeIp).resolves({ ip: nodeIp, tier: 'CUMULUS', pubkey: pubKey });

      const isValid = await fluxCommunicationUtils.verifyFluxBroadcast({
        version, pubKey, timestamp, data, signature,
      });

      expect(isValid).to.equal(VerifyResult.BAD_SIGNATURE);
    });

    it('should take a message whose broadcastedAt is within the clock skew ahead of now', async () => {
      const nodeIp = '192.168.1.100:16127';
      const data = {
        type: 'fluxnodesigterm',
        ip: nodeIp,
        broadcastedAt: Date.now() + fluxCommunicationUtils.BROADCAST_CLOCK_SKEW_MS - 60000,
        version: 1,
      };
      const timestamp = Date.now();
      const version = 1;
      const signature = await fluxCommunicationMessagesSender.getFluxMessageSignature(version + JSON.stringify(data) + timestamp, privKey);
      networkStateStub.withArgs(nodeIp).resolves({ ip: nodeIp, tier: 'CUMULUS', pubkey: pubKey });

      const isValid = await fluxCommunicationUtils.verifyFluxBroadcast({
        version, pubKey, timestamp, data, signature,
      });

      expect(isValid).to.equal(VerifyResult.OK);
    });
  });
});
