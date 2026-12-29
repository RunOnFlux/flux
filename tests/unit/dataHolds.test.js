const { expect } = require('chai');
const { DataHold, HOLDS, outranks } = require('../../ZelBack/src/services/appManagement/dataHolds');

describe('dataHolds', () => {
  it('says what every hold is, in each voice, and gives it a counter and a rank of its own', () => {
    const reasons = Object.values(DataHold);
    expect(Object.keys(HOLDS).sort()).to.deep.equal([...reasons].sort());
    reasons.forEach((reason) => {
      const hold = HOLDS[reason];
      expect(hold.told, reason).to.be.a('string').and.not.equal('');
      expect(hold.ownerTold, reason).to.include(hold.told);
      expect(hold.backup('web, db'), reason).to.include('web, db').and.to.match(/^Refused: /);
      expect(hold.counter, reason).to.match(/^syncthing:/);
    });
    expect(new Set(reasons.map((reason) => HOLDS[reason].rank)).size, 'ranks').to.equal(reasons.length);
    expect(new Set(reasons.map((reason) => HOLDS[reason].counter)).size, 'counters').to.equal(reasons.length);
  });

  it('lets a hold take over where nothing holds, and a restore take over a lost volume, never the reverse or itself', () => {
    expect(outranks(DataHold.VOLUME_LOST_ITS_DATA, null)).to.equal(true);
    expect(outranks(DataHold.VOLUME_LOST_ITS_DATA, undefined)).to.equal(true);
    expect(outranks(DataHold.RESTORE_UNFINISHED, DataHold.VOLUME_LOST_ITS_DATA)).to.equal(true);
    expect(outranks(DataHold.VOLUME_LOST_ITS_DATA, DataHold.RESTORE_UNFINISHED)).to.equal(false);
    expect(outranks(DataHold.VOLUME_LOST_ITS_DATA, DataHold.VOLUME_LOST_ITS_DATA)).to.equal(false);
  });
});
