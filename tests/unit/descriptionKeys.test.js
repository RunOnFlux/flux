const { expect } = require('chai');
const descriptionKeys = require('../../ZelBack/src/services/utils/descriptionKeys');

describe('descriptionKeys', () => {
  describe('stopTimeoutIn', () => {
    [
      ['stopTimeout:40', 40],
      ['db cluster; stopTimeout = 35; quorum:true', 35],
      ['STOPTIMEOUT:40s', 40],
      ['stopTimeout:40, waitHealthy:true', 40],
      ['A database. stopTimeout:40.', 40],
      ['stopTimeout:1', 1],
      ['stopTimeout:45', 45],
      ['stopTimeout:46', 45],
      ['stopTimeout:99999999999999999999', 45],
      ['stopTimeout:0', null],
      ['stopTimeout:-5', null],
      ['stopTimeout:2.5', null],
      ['stopTimeout:60m', null],
      ['stopTimeout:true', null],
      ['stopTimeout', null],
      ['nostopTimeout:60', null],
      ['', null],
      [undefined, null],
    ].forEach(([description, seconds]) => {
      it(`reads ${seconds} from ${JSON.stringify(description)}`, () => {
        expect(descriptionKeys.stopTimeoutIn({ description })).to.equal(seconds);
      });
    });

    it('reads nothing where there is no description', () => {
      expect(descriptionKeys.stopTimeoutIn(null)).to.equal(null);
      expect(descriptionKeys.stopTimeoutIn(undefined)).to.equal(null);
    });
  });

  describe('the time of each container', () => {
    const app = (description, ...components) => ({
      version: 8, description, compose: components.map((each, i) => ({ name: `c${i}`, description: each })),
    });

    it('is its component\'s own, or else the app\'s', () => {
      expect(descriptionKeys.stopTimeoutsOf(app('stopTimeout:20', 'a database, stopTimeout:40', 'a proxy'))).to.deep.equal([40, 20]);
      expect(descriptionKeys.stopTimeoutsOf(app('an app', 'stopTimeout:40', 'a proxy'))).to.deep.equal([40, null]);
      expect(descriptionKeys.stopTimeoutsOf(app('an app', 'a proxy'))).to.deep.equal([null]);
    });

    it('is the app\'s own before components', () => {
      expect(descriptionKeys.stopTimeoutsOf({ version: 3, description: 'stopTimeout:40' })).to.deep.equal([40]);
    });

    it('makes the app as much longer to stop as each may take beyond Docker\'s 10 seconds', () => {
      expect(descriptionKeys.extraStopMs(app('stopTimeout:20', 'stopTimeout:40', 'a proxy'))).to.equal(40000);
      expect(descriptionKeys.extraStopMs(app('stopTimeout:5', 'a proxy'))).to.equal(0);
      expect(descriptionKeys.extraStopMs(app('an app', 'a proxy'))).to.equal(0);
    });
  });
});
