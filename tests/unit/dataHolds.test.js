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

  it('lets a volume found without its data take over a repaired one, and a repair take over no loss', () => {
    [DataHold.RESTORE_UNFINISHED, DataHold.VOLUME_LOST_ITS_DATA].forEach((reason) => {
      expect(outranks(reason, DataHold.VOLUME_REPAIRED), `${reason} over a repair`).to.equal(true);
      expect(outranks(DataHold.VOLUME_REPAIRED, reason), `a repair over ${reason}`).to.equal(false);
    });
  });

  it('has a folder send under the hold that hands a copy over, and under no other', () => {
    expect(Object.fromEntries(Object.values(DataHold).map((reason) => [reason, HOLDS[reason].sends]))).to.deep.equal({
      [DataHold.RESTORE_UNFINISHED]: false,
      [DataHold.VOLUME_LOST_ITS_DATA]: false,
      [DataHold.HANDING_OVER]: true,
      [DataHold.VOLUME_REPAIRED]: false,
    });
  });

  it('lets every other hold take over a copy that is being handed over, and a hand-over take over none', () => {
    expect(outranks(DataHold.HANDING_OVER, null)).to.equal(true);
    [DataHold.RESTORE_UNFINISHED, DataHold.VOLUME_LOST_ITS_DATA, DataHold.VOLUME_REPAIRED].forEach((reason) => {
      expect(outranks(reason, DataHold.HANDING_OVER), `${reason} over a hand-over`).to.equal(true);
      expect(outranks(DataHold.HANDING_OVER, reason), `a hand-over over ${reason}`).to.equal(false);
    });
    expect(outranks(DataHold.HANDING_OVER, DataHold.HANDING_OVER)).to.equal(false);
  });
});
