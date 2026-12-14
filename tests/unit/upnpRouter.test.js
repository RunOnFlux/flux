const { expect } = require('chai');
const natUpnp = require('@runonflux/nat-upnp');
const sinon = require('sinon');
const upnpMappingRecord = require('../../ZelBack/src/services/upnpMappingRecord');
const routerCuts = require('../../ZelBack/src/services/routerCuts');
const {
  client, mayStillBeThisNodes, mapProtocol, leaseFor, routerLeases,
} = require('../../ZelBack/src/services/upnpRouter');

describe('upnpRouter tests', () => {
  describe('the router client keeps the mapping record', () => {
    let order;

    beforeEach(() => {
      order = [];
      sinon.stub(upnpMappingRecord, 'mapping').callsFake(async (port, protocol) => { order.push(`record ${port}/${protocol}`); });
      sinon.stub(upnpMappingRecord, 'removed').callsFake(async (port, protocol) => { order.push(`clear ${port}/${protocol}`); });
    });

    afterEach(() => {
      sinon.restore();
    });

    it('records an add before it is sent', async () => {
      sinon.stub(natUpnp.Client.prototype, 'createMapping').callsFake(async () => { order.push('add'); });

      await client.createMapping({ public: 31000, private: 31000, protocol: 'UDP', description: 'Flux_App_web' });

      expect(order).to.deep.equal(['record 31000/UDP', 'add']);
      sinon.assert.calledOnceWithExactly(upnpMappingRecord.mapping, 31000, 'UDP', 'Flux_App_web', 0);
    });

    it('records the lease an add asks for', async () => {
      sinon.stub(natUpnp.Client.prototype, 'createMapping').resolves();

      await client.createMapping({ public: 31000, private: 31000, protocol: 'TCP', ttl: 2100, description: 'Flux_App_web' });

      sinon.assert.calledOnceWithExactly(upnpMappingRecord.mapping, 31000, 'TCP', 'Flux_App_web', 2100);
    });

    it('records an add the router refuses, and leaves it for the start\'s cleanup', async () => {
      sinon.stub(natUpnp.Client.prototype, 'createMapping').rejects(new natUpnp.UpnpError(718, 'ConflictInMappingEntry', 'AddPortMapping'));

      const error = await client.createMapping({ public: { port: 31000 }, description: 'Flux_App_web' }).catch((e) => e);

      expect(error.code).to.equal(718);
      expect(order).to.deep.equal(['record 31000/TCP']);
    });

    it('ends the record of a mapping the router removed', async () => {
      sinon.stub(natUpnp.Client.prototype, 'removeMapping').callsFake(async () => { order.push('remove'); });

      await client.removeMapping({ public: { host: '', port: 31000 }, protocol: 'UDP' });

      expect(order).to.deep.equal(['remove', 'clear 31000/UDP']);
    });

    [
      [714, 'NoSuchEntryInArray', 'holds no such entry'],
      [606, 'Action not authorized', 'refuses to remove a mapping that is not this node\'s'],
    ].forEach(([code, name, what]) => {
      it(`ends the record when the router ${what}, and still throws`, async () => {
        sinon.stub(natUpnp.Client.prototype, 'removeMapping').rejects(new natUpnp.UpnpError(code, name, 'DeletePortMapping'));

        const error = await client.removeMapping({ public: 31000 }).catch((e) => e);

        expect(error.code).to.equal(code);
        expect(order).to.deep.equal(['clear 31000/TCP']);
      });
    });

    it('keeps the record when the router refuses for a reason of its own', async () => {
      sinon.stub(natUpnp.Client.prototype, 'removeMapping').rejects(new natUpnp.UpnpError(501, 'ActionFailed', 'DeletePortMapping'));

      const error = await client.removeMapping({ public: 31000 }).catch((e) => e);

      expect(error.code).to.equal(501);
      expect(order).to.deep.equal([]);
    });

    it('keeps the record when the router does not answer', async () => {
      sinon.stub(natUpnp.Client.prototype, 'removeMapping').rejects(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));

      const error = await client.removeMapping({ public: 31000 }).catch((e) => e);

      expect(error.message).to.equal('socket hang up');
      expect(order).to.deep.equal([]);
    });
  });
  // Whether a mapping this node made may still be its own: its lease, then the
  // router's answer, which can only end it.
  describe('mayStillBeThisNodes', () => {
    const NOW = Date.parse('2026-10-31T12:00:00Z');
    const leased = (secondsAgo, lease = 2100) => ({ at: new Date(NOW - secondsAgo * 1000), lease });
    const permanent = { at: new Date(NOW - 86400 * 1000), lease: 0 };
    const answer = (host, local) => ({
      public: { host: '', port: 31000 }, private: { host, port: 31000 }, protocol: 'tcp', enabled: true, description: 'Flux_App_web', ttl: 0, local,
    });
    let routerClient;
    const ask = (added) => mayStillBeThisNodes(routerClient, 31000, 'TCP', added, NOW);

    beforeEach(() => {
      routerClient = { getMapping: sinon.stub() };
    });

    it('ends a leased mapping once its lease has run out, asking the router nothing', async () => {
      expect(await ask(leased(2100))).to.equal(false);
      sinon.assert.notCalled(routerClient.getMapping);
    });

    [
      ['a leased mapping inside its lease', leased(2099)],
      ['a permanent mapping', permanent],
      ['a mapping with no add on record', null],
    ].forEach(([what, added]) => {
      it(`keeps ${what} the router maps to this node`, async () => {
        routerClient.getMapping.resolves(answer('192.168.1.10', true));

        expect(await ask(added)).to.equal(true);
        sinon.assert.calledOnceWithExactly(routerClient.getMapping, { public: 31000, protocol: 'TCP' });
      });

      it(`ends ${what} the router maps to another machine`, async () => {
        routerClient.getMapping.resolves(answer('192.168.1.20', false));

        expect(await ask(added)).to.equal(false);
      });

      it(`ends ${what} the router holds no entry for`, async () => {
        routerClient.getMapping.resolves(null);

        expect(await ask(added)).to.equal(false);
      });

      it(`keeps ${what} the router answers with an empty entry`, async () => {
        routerClient.getMapping.resolves(answer('', false));

        expect(await ask(added)).to.equal(true);
      });

      it(`keeps ${what} the router answers with a fault or not at all`, async () => {
        routerClient.getMapping.rejects(new natUpnp.UpnpError(501, 'ActionFailed', 'GetSpecificPortMappingEntry'));
        expect(await ask(added)).to.equal(true);
        routerClient.getMapping.rejects(new Error('timeout of 10000ms exceeded'));
        expect(await ask(added)).to.equal(true);
      });
    });
  });

  describe('a router that cuts connections when a held mapping is added again', () => {
    const PORT = 31000;
    const APP = 'Flux_App_web';
    const held = (over = {}) => ({
      local: true, enabled: true, private: { port: PORT }, description: APP, ttl: 0, ...over,
    });
    let create;
    let lookup;

    beforeEach(() => {
      sinon.stub(upnpMappingRecord, 'mapping').resolves();
      sinon.stub(routerLeases, 'renews').value(true);
      sinon.stub(routerCuts, 'cutsConnections').returns(true);
      create = sinon.stub(natUpnp.Client.prototype, 'createMapping').resolves();
      lookup = sinon.stub(natUpnp.Client.prototype, 'getMapping').resolves(held());
    });

    afterEach(() => {
      sinon.restore();
    });

    it('is asked for long-lived mappings with no lease, though it renews one', () => {
      expect(leaseFor(APP)).to.equal(0);
      routerCuts.cutsConnections.returns(false);
      expect(leaseFor(APP)).to.be.above(0);
    });

    it('is sent nothing for a permanent mapping it holds', async () => {
      expect((await mapProtocol(PORT, 'TCP', APP)).mapped).to.equal(true);
      sinon.assert.notCalled(create);
    });

    it('is sent nothing for a mapping it holds for a long lease of its own', async () => {
      lookup.resolves(held({ ttl: 604000 }));
      await mapProtocol(PORT, 'TCP', APP);
      sinon.assert.notCalled(create);
    });

    [
      ['it holds none', null],
      ['its lease is about to end', held({ ttl: 2100 })],
      ['it is another machine\'s', held({ local: false })],
      ['it is disabled', held({ enabled: false })],
      ['it leads to another port', held({ private: { port: PORT + 1 } })],
      ['it is under another description', held({ description: 'Flux_App_other' })],
    ].forEach(([what, entry]) => {
      it(`is sent the mapping, with no lease, when ${what}`, async () => {
        lookup.resolves(entry);
        await mapProtocol(PORT, 'TCP', APP);
        sinon.assert.calledOnce(create);
        expect(create.firstCall.args[0]).to.include({ public: PORT, ttl: 0 });
      });
    });

    it('is sent the mapping when it answers the lookup with a fault', async () => {
      lookup.rejects(new natUpnp.UpnpError(501, 'ActionFailed', 'GetSpecificPortMappingEntry'));
      await mapProtocol(PORT, 'TCP', APP);
      sinon.assert.calledOnce(create);
    });

    it('is sent nothing when it does not answer the lookup, and the port counts as unanswered', async () => {
      lookup.rejects(new Error('timeout'));
      const result = await mapProtocol(PORT, 'TCP', APP);
      expect(result).to.include({ mapped: false, code: null, routerWide: true });
      sinon.assert.notCalled(create);
    });

    it('is not looked at first for a test\'s mapping', async () => {
      await mapProtocol(PORT, 'TCP', 'Flux_Test_App');
      sinon.assert.calledOnce(create);
      sinon.assert.notCalled(lookup);
    });

    it('is told apart from every other: one that does not cut is sent the mapping with no lookup', async () => {
      routerCuts.cutsConnections.returns(false);
      await mapProtocol(PORT, 'TCP', APP);
      sinon.assert.calledOnce(create);
      sinon.assert.notCalled(lookup);
    });

    it('reports an add over a held mapping, and not a first one', async () => {
      const readded = sinon.stub(routerCuts, 'readded');
      const lastAdd = sinon.stub(upnpMappingRecord, 'lastAdd').returns(null);
      await client.createMapping({ public: 16127, private: 16127, protocol: 'TCP' });
      sinon.assert.notCalled(readded);
      lastAdd.returns({ at: new Date(), lease: 0 });
      await client.createMapping({ public: 16127, private: 16127, protocol: 'TCP' });
      sinon.assert.calledOnce(readded);
      expect(readded.firstCall.args[0]).to.include({ port: 16127, protocol: 'TCP' });
    });
  });
});
