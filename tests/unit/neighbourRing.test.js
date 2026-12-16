const chai = require('chai');
const crypto = require('crypto');
const neighbourRing = require('../../ZelBack/src/services/appNeighbours/neighbourRing');

const { expect } = chai;

const APP = 'ringapp';
const holders = (n) => Array.from({ length: n }, (unused, i) => `${'ab'.repeat(32)}:${i}`);

describe('neighbourRing tests', () => {
  it('places a holder at sha256 of the app name and its collateral', () => {
    const collateral = holders(1)[0];
    const expected = crypto.createHash('sha256').update(`${APP}|${collateral}`).digest('hex');
    expect(neighbourRing.placeOf(APP, collateral)).to.equal(expected);
  });

  it('orders the ring by place, each holder once, whatever order the list has', () => {
    const list = holders(6);
    const ring = neighbourRing.ringOf(APP, [...list].reverse().concat(list[2]));
    const byPlace = [...list].sort((a, b) => neighbourRing.placeOf(APP, a).localeCompare(neighbourRing.placeOf(APP, b)));
    expect(ring).to.deep.equal(byPlace);
  });

  it('gives another app another ring from the same holders', () => {
    const list = holders(8);
    expect(neighbourRing.ringOf(APP, list)).to.not.deep.equal(neighbourRing.ringOf('otherapp', list));
  });

  it('chooses the nearest holders on each side', () => {
    const ring = neighbourRing.ringOf(APP, holders(10));
    const own = ring[0];
    const chosen = neighbourRing.neighboursOf(APP, holders(10), own, 3);
    expect(chosen).to.have.members([ring[1], ring[2], ring[3], ring[9], ring[8], ring[7]]);
  });

  it('places a holder its own list misses on the ring by its own place', () => {
    const list = holders(10);
    const ring = neighbourRing.ringOf(APP, list);
    const own = ring[4];
    const chosen = neighbourRing.neighboursOf(APP, list.filter((c) => c !== own), own, 1);
    expect(chosen).to.have.members([ring[3], ring[5]]);
  });

  it('passes over a holder that did not answer for the next one along the ring that way', () => {
    const list = holders(10);
    const ring = neighbourRing.ringOf(APP, list);
    const own = ring[0];
    const chosen = neighbourRing.neighboursOf(APP, list, own, 2, new Set([ring[1], ring[9]]));
    expect(chosen).to.have.members([ring[2], ring[3], ring[8], ring[7]]);
  });

  it('chooses every other holder, each once, when there are too few to fill both sides', () => {
    const list = holders(4);
    const ring = neighbourRing.ringOf(APP, list);
    const chosen = neighbourRing.neighboursOf(APP, list, ring[0], 3);
    expect(chosen).to.have.length(3);
    expect(chosen).to.have.members(ring.slice(1));
  });

  it('chooses nobody for the only holder', () => {
    const [own] = holders(1);
    expect(neighbourRing.neighboursOf(APP, [own], own, 3)).to.deep.equal([]);
  });
});
