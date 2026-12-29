const chai = require('chai');
const { HolderTable, isEntry } = require('../../ZelBack/src/services/appNeighbours/holderTable');

const { expect } = chai;

const APP = 'tableapp';
const H1 = `${'34'.repeat(32)}:0`;
const H2 = `${'34'.repeat(32)}:1`;
const UP = { state: 'up', op: null, operation: null };
const DOWN = { state: 'down', op: 'short', operation: 'hash1' };

describe('holderTable tests', () => {
  describe('isEntry', () => {
    it('takes up with no operation, announced shrinks, and down for a short operation or a shrink', () => {
      expect(isEntry(UP)).to.equal(true);
      expect(isEntry(DOWN)).to.equal(true);
      expect(isEntry({ state: 'down', op: 'shrink', operation: 'hash1' })).to.equal(true);
      expect(isEntry({ state: 'announced', op: 'shrink', operation: 'hash1' })).to.equal(true);
    });

    it('refuses an unknown state or operation kind, up with an operation, and a short operation announced', () => {
      expect(isEntry({ state: 'gone', op: null, operation: null })).to.equal(false);
      expect(isEntry({ state: 'down', op: 'long', operation: 'hash1' })).to.equal(false);
      expect(isEntry({ state: 'up', op: 'short', operation: 'hash1' })).to.equal(false);
      expect(isEntry({ state: 'announced', op: 'short', operation: 'hash1' })).to.equal(false);
    });

    it('refuses down with no operation, or one longer than 128 characters', () => {
      expect(isEntry({ state: 'down', op: 'short', operation: '' })).to.equal(false);
      expect(isEntry({ state: 'down', op: 'short', operation: 'x'.repeat(129) })).to.equal(false);
    });
  });

  describe('HolderTable', () => {
    it('takes a holder\'s newer entry and refuses an older or equal one', () => {
      const table = new HolderTable();
      expect(table.take(APP, H1, DOWN, 100, 1000)).to.equal(true);
      expect(table.take(APP, H1, UP, 100, 1001)).to.equal(false);
      expect(table.take(APP, H1, UP, 99, 1002)).to.equal(false);
      expect(table.entriesOf(APP)).to.deep.equal([{
        holder: H1, signedAt: 100, ...DOWN, since: 1000,
      }]);
      expect(table.take(APP, H1, UP, 101, 1003)).to.equal(true);
      expect(table.entriesOf(APP)[0]).to.include({ state: 'up', since: 1003 });
    });

    it('keeps the time a state was first seen when a later entry repeats it for the same operation', () => {
      const table = new HolderTable();
      table.take(APP, H1, DOWN, 100, 1000);
      table.take(APP, H1, DOWN, 500, 9000);
      expect(table.entriesOf(APP)[0]).to.include({ signedAt: 500, since: 1000 });
    });

    it('starts the time again for another operation', () => {
      const table = new HolderTable();
      table.take(APP, H1, DOWN, 100, 1000);
      table.take(APP, H1, { ...DOWN, operation: 'hash2' }, 500, 9000);
      expect(table.entriesOf(APP)[0]).to.include({ operation: 'hash2', since: 9000 });
    });

    it('times a state by this node\'s clock, not the entry\'s', () => {
      const table = new HolderTable();
      table.take(APP, H1, DOWN, 1, 5000);
      expect(table.entriesOf(APP)[0].since).to.equal(5000);
    });

    it('refuses an entry whose fields a holder may not send', () => {
      const table = new HolderTable();
      expect(table.take(APP, H1, { state: 'down', op: 'long', operation: 'x' }, 100, 1000)).to.equal(false);
      expect(table.entriesOf(APP)).to.deep.equal([]);
    });

    it('keeps holders and apps apart', () => {
      const table = new HolderTable();
      table.take(APP, H1, DOWN, 100, 1000);
      table.take(APP, H2, UP, 50, 1000);
      table.take('otherapp', H1, UP, 200, 1000);
      expect(table.entriesOf(APP).map((e) => [e.holder, e.state])).to.have.deep.members([[H1, 'down'], [H2, 'up']]);
      expect(table.entriesOf('otherapp').map((e) => e.state)).to.deep.equal(['up']);
    });

    it('keeps the frame each entry came in, to pass on', () => {
      const table = new HolderTable();
      table.take(APP, H1, DOWN, 100, 1000, { signature: 'a' });
      table.take(APP, H2, UP, 100, 1000);
      table.take(APP, H1, UP, 50, 1000, { signature: 'old' });
      expect(table.framesOf(APP)).to.deep.equal([{ signature: 'a' }]);
    });

    it('forgets an app, and the holders not kept', () => {
      const table = new HolderTable();
      table.take(APP, H1, DOWN, 100, 1000);
      table.take(APP, H2, UP, 100, 1000);
      table.keepOnly(APP, new Set([H2]));
      expect(table.entriesOf(APP).map((e) => e.holder)).to.deep.equal([H2]);
      table.forget(APP);
      expect(table.entriesOf(APP)).to.deep.equal([]);
    });
  });
});
