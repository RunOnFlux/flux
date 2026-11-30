// The explorer reset covers chain data only. Its apps flag would drop the app
// messages, which come from the network rather than the chain, and the
// registry, which has its own rebuild; it is refused.

const { expect } = require('chai');
const sinon = require('sinon');

const dbHelper = require('../../ZelBack/src/services/dbHelper');

const explorerService = require('../../ZelBack/src/services/explorerService');

describe('the explorer reset\'s apps flag', () => {
  let writes;

  beforeEach(() => {
    writes = [
      sinon.stub(dbHelper, 'dropCollection').resolves(true),
      sinon.stub(dbHelper, 'updateOneInDatabase').resolves(true),
      sinon.stub(dbHelper, 'findOneInDatabase').resolves({ generalScannedHeight: 1000 }),
    ];
  });

  afterEach(() => {
    sinon.restore();
  });

  const response = () => {
    const res = { json: sinon.stub() };
    res.status = sinon.stub().returns(res);
    return res;
  };

  [
    { name: 'explorer reindex', handler: () => explorerService.reindexExplorer, params: { reindexapps: 'true' } },
    { name: 'explorer rescan', handler: () => explorerService.rescanExplorer, params: { blockheight: '100', rescanapps: 'true' } },
  ].forEach(({ name, handler, params }) => {
    it(`${name} refuses the apps flag with a 400 naming the registry rebuild, and touches nothing`, async () => {
      const res = response();
      await handler()({ params, headers: { zelidauth: 'team' } }, res);

      expect(res.status.calledOnceWithExactly(400)).to.equal(true);
      expect(res.json.firstCall.args[0].data.message).to.include('/apps/reindexglobalappsinformation');
      writes.forEach((write) => sinon.assert.notCalled(write));
    });
  });
});
