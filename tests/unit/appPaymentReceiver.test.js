const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');

const explorerService = require('../../ZelBack/src/services/explorerService');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const chainUtilities = require('../../ZelBack/src/services/utils/chainUtilities');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');

const { fluxapps } = config;
const newest = fluxapps.addressMultisigC;
const gate = fluxapps.multisigCAddressChange;

const toHex = (text) => Buffer.from(text).toString('hex');

function payment(to, height, { from = 't1Sender', message = 'a'.repeat(64) } = {}) {
  return {
    txid: 'paymentTx',
    version: 4,
    height,
    vin: [{ address: from }],
    vout: [
      { valueSat: 500000000, scriptPubKey: { addresses: [to], asm: '' } },
      { valueSat: 0, scriptPubKey: { asm: `OP_RETURN ${toHex(message)}` } },
    ],
  };
}

describe('the newest app payment receiver', () => {
  beforeEach(() => {
    sinon.stub(chainUtilities, 'getChainParamsPriceUpdates').resolves([{ height: -1, minPrice: 0.01 }]);
  });

  afterEach(() => {
    sinon.restore();
  });

  [[gate - 1, false], [gate, true]].forEach(([height, paid]) => {
    const verb = paid ? 'records' : 'does not record';

    it(`${verb} a payment the bootstrap reads at height ${height}`, () => {
      const batch = [];
      explorerService.processBootstrapTx(payment(newest, height), [{ height: -1, minPrice: 0.01 }], new Set(), batch, 0);
      expect(batch).to.have.lengthOf(paid ? 1 : 0);
    });

    it(`${verb} a payment the block scan reads at height ${height}`, async () => {
      const publish = sinon.stub(fluxEventBus, 'publish');
      sinon.stub(dbHelper, 'updateOneInDatabase').resolves({ upsertedCount: 1 });
      sinon.stub(dbHelper, 'findOneInDatabase').resolves(null);
      sinon.stub(dbHelper, 'insertOneToDatabase').resolves({});
      sinon.stub(dbHelper, 'replaceOneInDatabase').resolves({});

      await explorerService.processInsight({ height, tx: [payment(newest, height)] }, {});

      expect(publish.calledWith('explorer:appPayment')).to.equal(paid);
    });
  });

  describe('soft forks', () => {
    const height = gate + 1000;
    const message = 'p_1_2_3_4';
    let write;

    beforeEach(() => {
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
      write = sinon.stub(dbHelper, 'updateOneInDatabase').resolves({});
    });

    const scan = (from, to) => explorerService.processInsight(
      { height, tx: [payment(to, height, { from, message })] },
      {},
    );

    it('takes one from a multisig that signs them', async () => {
      await scan(fluxapps.addressMultisigB, fluxapps.addressMultisigB);
      expect(write.called).to.equal(true);
    });

    [
      ['sent to itself', newest, newest],
      ['sent to a signer', newest, fluxapps.addressMultisigB],
      ['sent to it by a signer', fluxapps.addressMultisigB, newest],
    ].forEach(([which, from, to]) => {
      it(`takes none from the newest receiver ${which}`, async () => {
        await scan(from, to);
        expect(write.called).to.equal(false);
      });
    });

    it('does not ask the bootstrap for the newest receiver', async () => {
      const call = sinon.stub(daemonServiceUtils, 'executeCall').resolves({ status: 'success', data: [] });

      await explorerService.bootstrapSoftForks(height);

      expect(call.firstCall.args[1][0].addresses).to.deep.equal([fluxapps.addressMultisig, fluxapps.addressMultisigB]);
    });
  });
});
