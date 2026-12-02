const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const chai = require('chai');
const sinon = require('sinon');

const upnpd = require('../../ZelBack/src/services/upnpd');

const { expect } = chai;

/**
 * A stand-in flux-upnpd on a socket in `dir`, answering as flux-upnpd does: /events starts with
 * the state and stays open, /map answers a ticket, /desired an empty object. What it was asked is
 * kept in order.
 */
function standIn(dir) {
  const fake = {
    requests: [],
    desired: [],
    maps: [],
    streams: [],
    state: {
      identity: 'tx:0', upnp: true, apiPort: 16127, mapping: true, mappings: [],
    },
    nextTicket: 1,
    // a stream opened gives no state, as a flux-upnpd still starting
    withholdState: false,
    // a stream ends right after its state
    endAfterState: false,
    // a stream is refused, as a flux-upnpd that is stopping
    refuseEvents: false,
    // called with the ticket of each /map; the answer waits for what it returns
    onMap: null,
    send(event) {
      fake.streams.forEach((stream) => stream.write(`${JSON.stringify(event)}\n`));
    },
    // ends every stream, as flux-upnpd cutting off a reader does
    cut() {
      fake.streams.splice(0).forEach((stream) => stream.end());
    },
  };
  fake.server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      fake.requests.push(`${req.method} ${req.url}`);
      if (req.method === 'GET' && req.url === '/events') {
        if (fake.refuseEvents) {
          res.statusCode = 503;
          res.end('{"error":"the service is stopping"}');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        if (!fake.withholdState) res.write(`${JSON.stringify({ type: 'state', ...fake.state })}\n`);
        if (fake.endAfterState) {
          res.end();
          return;
        }
        fake.streams.push(res);
        return;
      }
      if (req.method === 'PUT' && req.url === '/desired') {
        fake.desired.push(JSON.parse(body).ports);
        res.end('{}');
        return;
      }
      if (req.method === 'POST' && req.url === '/map') {
        const ticket = fake.nextTicket;
        fake.nextTicket += 1;
        fake.maps.push({ ticket, ...JSON.parse(body) });
        Promise.resolve(fake.onMap?.(ticket)).then(() => res.end(JSON.stringify({ ticket })));
        return;
      }
      res.statusCode = 404;
      res.end('{"error":"no such resource"}');
    });
  });
  fake.listen = () => new Promise((resolve) => { fake.server.listen(path.join(dir, 'api.sock'), resolve); });
  fake.close = () => new Promise((resolve) => {
    fake.server.closeAllConnections();
    fake.server.close(() => resolve());
  });
  return fake;
}

/** Resolves once `condition` holds, looked at as each pending I/O settles. */
async function until(condition, label) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setImmediate(resolve); });
  }
}

describe('upnpd tests', () => {
  let root;
  let dir;
  let socket;
  let fake;
  let desired;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'upnpd-'));
    dir = path.join(root, 'flux-upnpd');
    fs.mkdirSync(dir);
    socket = path.join(dir, 'api.sock');
    fake = standIn(dir);
    desired = [];
  });

  afterEach(async () => {
    upnpd.stop();
    await fake.close();
    fs.rmSync(root, { recursive: true, force: true });
    sinon.restore();
  });

  const start = () => upnpd.start({ socket, desired: () => desired });

  describe('reconnect tests', () => {
    let clock;
    const streamsAsked = () => fake.requests.filter((r) => r === 'GET /events').length;

    beforeEach(() => {
      sinon.stub(Math, 'random').returns(0.5);
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'hrtime'] });
    });

    afterEach(() => {
      clock.restore();
    });

    it('should space the attempts of streams that keep ending, 1 s and then 1.6 times longer', async () => {
      fake.endAfterState = true;
      await fake.listen();
      await start();
      await until(() => streamsAsked() === 1 && clock.countTimers() === 1, 'the first stream ended, the next attempt timed');

      await clock.tickAsync(999);
      expect(streamsAsked()).to.equal(1);
      await clock.tickAsync(1);
      await until(() => streamsAsked() === 2 && clock.countTimers() === 1, 'the second attempt ended, the next timed');

      await clock.tickAsync(1599);
      expect(streamsAsked()).to.equal(2);
      await clock.tickAsync(1);
      await until(() => streamsAsked() === 3, 'the third attempt');
    });

    it('should end an attempt that has no state in 10 s, and open the stream once flux-upnpd gives one', async () => {
      fake.withholdState = true;
      await fake.listen();
      const first = start();
      await until(() => streamsAsked() === 1, 'the first attempt');

      await clock.tickAsync(9999);
      expect(clock.countTimers(), 'the attempt still waiting').to.equal(1);
      await clock.tickAsync(1);
      expect(await first, 'the first attempt opened no stream').to.equal(false);
      await until(() => clock.countTimers() === 1 && streamsAsked() === 1, 'the next attempt timed');

      fake.withholdState = false;
      await clock.tickAsync(1000);
      await until(() => streamsAsked() === 2, 'the next attempt');
      await upnpd.whenStated();
      expect(upnpd.upnpOn()).to.equal(true);
    });

    it('should answer a map and send no set while a socket takes the connection and never answers, and wait no longer than an attempt', async () => {
      const taken = new Set();
      const silent = net.createServer((connection) => { taken.add(connection); });
      await new Promise((resolve) => { silent.listen(socket, resolve); });
      try {
        const first = start();
        const mapped = upnpd.map(31000, 'Flux_App_x', ['tcp']);
        const opened = upnpd.openDesired();

        await clock.tickAsync(10_000);

        expect(await first, 'the attempt opened no stream').to.equal(false);
        expect(await mapped).to.include({ ok: false, failure: 'stopped' });
        await opened;
      } finally {
        upnpd.stop();
        taken.forEach((connection) => connection.destroy());
        await new Promise((resolve) => { silent.close(resolve); });
      }
    });

    it('should open a stream again at once after one that lived, and start the backoff again', async () => {
      await fake.listen();
      await start();
      await upnpd.whenStated();
      await clock.tickAsync(30_000);

      fake.cut();
      await until(() => clock.countTimers() === 1, 'the stream ended, the next attempt timed');
      await clock.tickAsync(0);
      await until(() => streamsAsked() === 2, 'a stream at once');

      await until(() => fake.streams.length === 1, 'the second stream open');
      fake.cut();
      await until(() => clock.countTimers() === 1, 'the second stream ended, the next attempt timed');
      await clock.tickAsync(999);
      expect(streamsAsked()).to.equal(2);
      await clock.tickAsync(1);
      await until(() => streamsAsked() === 3, 'the backoff begun again');
    });

    it('should try again after a refused attempt', async () => {
      fake.refuseEvents = true;
      await fake.listen();
      expect(await start()).to.equal(false);
      await until(() => clock.countTimers() === 1, 'the next attempt timed');

      fake.refuseEvents = false;
      await clock.tickAsync(1000);
      await until(() => streamsAsked() === 2, 'the attempt after the refusal');
      await upnpd.whenStated();
    });
  });

  describe('connection tests', () => {
    afterEach(() => {
      delete process.env.FLUXUPNPD_CONNECTION;
    });

    it('should name the socket FLUXUPNPD_CONNECTION names', () => {
      process.env.FLUXUPNPD_CONNECTION = 'unix:///run/flux-upnpd/api.sock';
      expect(upnpd.connection()).to.equal('/run/flux-upnpd/api.sock');
    });

    it('should name none without it', () => {
      expect(upnpd.connection()).to.equal(null);
    });

    it('should refuse a connection that is not a socket', () => {
      process.env.FLUXUPNPD_CONNECTION = 'http://127.0.0.1:1234';
      expect(() => upnpd.connection()).to.throw('FLUXUPNPD_CONNECTION must be unix:///<socket path>');
    });
  });

  describe('map tests', () => {
    it('should answer a map with its ticket\'s mapped', async () => {
      await fake.listen();
      expect(await start()).to.equal(true);
      fake.onMap = (ticket) => setImmediate(() => fake.send({
        type: 'mapped', ticket, port: 31000, ok: true,
      }));
      const result = await upnpd.map(31000, 'Flux_App_example1', ['tcp', 'udp']);
      expect(result).to.deep.equal({ ok: true });
      expect(fake.maps).to.deep.equal([{
        ticket: 1, port: 31000, description: 'Flux_App_example1', protocols: ['tcp', 'udp'],
      }]);
    });

    it('should answer a failed map with its structured failure', async () => {
      await fake.listen();
      await start();
      fake.onMap = (ticket) => setImmediate(() => fake.send({
        type: 'mapped', ticket, port: 31000, ok: false, protocol: 'udp', failure: 'held', holder: '192.168.1.50',
      }));
      const result = await upnpd.map(31000, 'Flux_App_example1', ['tcp', 'udp']);
      expect(result).to.deep.equal({
        ok: false, protocol: 'udp', failure: 'held', holder: '192.168.1.50', reason: null,
      });
    });

    it('should answer a map whose mapped arrives before its ticket', async () => {
      await fake.listen();
      await start();
      // the ticket is answered once the stream has been read past its mapped
      fake.onMap = (ticket) => {
        const read = new Promise((resolve) => { upnpd.events.once('mappingState', resolve); });
        fake.send({
          type: 'mapped', ticket, port: 31000, ok: false, protocol: 'tcp', failure: 'refused', reason: 'ConflictInMappingEntry',
        });
        fake.send({
          type: 'mappingState', port: 31000, protocol: 'tcp', state: 'failing', failure: 'refused', reason: 'ConflictInMappingEntry',
        });
        return read;
      };
      const result = await upnpd.map(31000, 'Flux_App_example1', ['tcp']);
      expect(result).to.include({ ok: false, failure: 'refused', reason: 'ConflictInMappingEntry' });
    });

    it('should answer a map with no flux-upnpd running as stopped, asking nothing', async () => {
      expect(await start()).to.equal(false);
      const result = await upnpd.map(31000, 'Flux_App_example1', ['tcp']);
      expect(result).to.include({ ok: false, failure: 'stopped' });
      expect(fake.requests).to.deep.equal([]);
    });

    it('should answer a map as stopped when the stream ends before its mapped', async () => {
      await fake.listen();
      await start();
      const mapping = upnpd.map(31000, 'Flux_App_example1', ['tcp']);
      await until(() => fake.maps.length === 1, 'the map');
      fake.cut();
      expect(await mapping).to.include({ ok: false, failure: 'stopped' });
    });
  });

  describe('desired tests', () => {
    it('should send no set until boot has declared every port', async () => {
      await fake.listen();
      await start();
      desired = [{ port: 31000, description: 'Flux_App_example1', protocols: ['tcp', 'udp'] }];
      await upnpd.desiredChanged();
      expect(fake.desired).to.deep.equal([]);
      await upnpd.openDesired();
      expect(fake.desired).to.deep.equal([desired]);
    });

    it('should know whether the node maps through UPnP from flux-upnpd\'s first state on, and keep it while no stream is open', async () => {
      process.env.FLUXUPNPD_CONNECTION = `unix://${socket}`;
      try {
        expect(upnpd.upnpKnown()).to.equal(false);
        const known = sinon.spy();
        upnpd.whenUpnpKnown().then(known);
        await fake.listen();
        await start();
        await upnpd.whenStated();
        await new Promise(setImmediate);

        expect(upnpd.upnpKnown()).to.equal(true);
        sinon.assert.calledOnce(known);
        await fake.close();
        await new Promise(setImmediate);
        expect(upnpd.upnpKnown(), 'kept once the stream ends').to.equal(true);
      } finally {
        delete process.env.FLUXUPNPD_CONNECTION;
      }
    });

    it('should know at once where flux-upnpd does not map the node\'s ports', async () => {
      expect(upnpd.upnpKnown()).to.equal(true);
      await upnpd.whenUpnpKnown();
    });

    it('should say when boot has declared every port, and forget it when stopped', async () => {
      const opened = sinon.spy();
      upnpd.whenDesiredOpen().then(opened);
      await new Promise(setImmediate);
      sinon.assert.notCalled(opened);

      await upnpd.openDesired();
      await new Promise(setImmediate);
      sinon.assert.calledOnce(opened);

      upnpd.stop();
      const reopened = sinon.spy();
      upnpd.whenDesiredOpen().then(reopened);
      await new Promise(setImmediate);
      sinon.assert.notCalled(reopened);
    });

    it('should read the set as it is sent', async () => {
      await fake.listen();
      await start();
      await upnpd.openDesired();
      desired = [{ port: 31000, description: 'Flux_App_example1', protocols: ['tcp'] }];
      const first = upnpd.desiredChanged();
      desired = [{ port: 31001, description: 'Flux_App_example2', protocols: ['tcp'] }];
      const second = upnpd.desiredChanged();
      await Promise.all([first, second]);
      expect(fake.desired).to.deep.equal([[], [{ port: 31001, description: 'Flux_App_example2', protocols: ['tcp'] }]]);
    });

    it('should send a set asked after a map only once the map has gone', async () => {
      await fake.listen();
      await start();
      await upnpd.openDesired();
      fake.onMap = (ticket) => setImmediate(() => fake.send({
        type: 'mapped', ticket, port: 31000, ok: true,
      }));
      const mapping = upnpd.map(31000, 'Flux_App_example1', ['tcp']);
      const sending = upnpd.desiredChanged();
      await Promise.all([mapping, sending]);
      expect(fake.requests.slice(-2)).to.deep.equal(['POST /map', 'PUT /desired']);
    });

    it('should send the set again on each new stream', async () => {
      await fake.listen();
      await start();
      desired = [{ port: 31000, description: 'Flux_App_example1', protocols: ['tcp', 'udp'] }];
      await upnpd.openDesired();
      fake.cut();
      await until(() => fake.desired.length === 2, 'the set sent on the new stream');
      expect(fake.requests.filter((request) => request === 'GET /events')).to.have.length(2);
      expect(fake.desired[1]).to.deep.equal(desired);
    });

    it('should open the stream once flux-upnpd\'s socket appears', async () => {
      expect(await start()).to.equal(false);
      await fake.listen();
      await until(() => fake.streams.length === 1, 'the stream on the new socket');
    });

    it('should open the stream once flux-upnpd\'s directory comes back with its socket', async () => {
      fs.rmSync(dir, { recursive: true });
      expect(await start()).to.equal(false);
      // flux-upnpd listening in a directory of its own, moved into place whole
      const elsewhere = path.join(root, 'elsewhere');
      fs.mkdirSync(elsewhere);
      fake = standIn(elsewhere);
      await fake.listen();
      fs.renameSync(elsewhere, dir);
      await until(() => fake.streams.length === 1, 'the stream on the socket in the directory');
    });
  });

  describe('state tests', () => {
    it('should take every mapping\'s state from the stream\'s first line, timed from how long it has held it', async () => {
      fake.state.mappings = [
        { port: 31000, protocol: 'tcp', state: 'failing', failure: 'refused', reason: 'no room', forSeconds: 600 },
        { port: 31000, protocol: 'udp', state: 'mapped', forSeconds: 5 },
      ];
      await fake.listen();
      const before = Number(process.hrtime.bigint() / 1000000n);
      await start();
      const states = upnpd.mappingStates();
      expect(states.map((entry) => ({ ...entry, sinceMs: undefined }))).to.deep.equal([
        {
          port: 31000, protocol: 'tcp', state: 'failing', failure: 'refused', holder: null, reason: 'no room', sinceMs: undefined,
        },
        {
          port: 31000, protocol: 'udp', state: 'mapped', failure: null, holder: null, reason: null, sinceMs: undefined,
        },
      ]);
      expect(states[0].sinceMs).to.be.within(before - 600000 - 1000, before - 600000 + 1000);
    });

    it('should follow each change of a mapping\'s state', async () => {
      await fake.listen();
      await start();
      const changed = new Promise((resolve) => { upnpd.events.once('mappingState', resolve); });
      fake.send({
        type: 'mappingState', port: 31000, protocol: 'tcp', state: 'failing', failure: 'held', holder: '192.168.1.50',
      });
      expect(await changed).to.include({
        port: 31000, protocol: 'tcp', state: 'failing', failure: 'held', holder: '192.168.1.50',
      });
      expect(upnpd.mappingStates()).to.have.length(1);
    });

    it('should forget every mapping\'s state, and say so, when the stream ends', async () => {
      fake.state.mappings = [{ port: 31000, protocol: 'tcp', state: 'failing', failure: 'refused', forSeconds: 600 }];
      await fake.listen();
      await start();
      expect(upnpd.mappingStates()).to.have.length(1);
      const ended = new Promise((resolve) => { upnpd.events.once('ended', resolve); });

      await fake.close();
      await ended;

      expect(upnpd.mappingStates()).to.deep.equal([]);
    });

    it('should report the router\'s own failures, and no other', async () => {
      await fake.listen();
      await start();
      const failures = sinon.spy();
      upnpd.events.on('routerFailure', failures);
      try {
        ['unanswered', 'refused', 'held', 'leaving', 'stopped'].forEach((failure) => fake.send({
          type: 'mappingState', port: 31000, protocol: 'tcp', state: 'failing', failure, reason: 'x',
        }));
        fake.send({
          type: 'mapped', ticket: 9, port: 31000, ok: false, protocol: 'tcp', failure: 'unanswered', reason: 'x',
        });
        fake.send({
          type: 'mapped', ticket: 10, port: 31000, ok: false, protocol: 'tcp', failure: 'held', holder: 'y',
        });
        const last = new Promise((resolve) => { upnpd.events.once('mappingState', resolve); });
        fake.send({
          type: 'mappingState', port: 31001, protocol: 'tcp', state: 'mapped',
        });
        await last;
        expect(failures.callCount).to.equal(3);
      } finally {
        upnpd.events.off('routerFailure', failures);
      }
    });
  });

  describe('upnp tests', () => {
    it('should know nothing of UPnP before flux-upnpd\'s first state, then take it from that state', async () => {
      expect(upnpd.upnpOn()).to.equal(null);
      await fake.listen();
      await start();
      await upnpd.whenStated();
      expect(upnpd.upnpOn()).to.equal(true);
    });

    it('should give a flux-upnpd that says UPnP is off no set', async () => {
      fake.state.upnp = false;
      await fake.listen();
      await start();
      desired = [{ port: 31000, description: 'Flux_App_example1', protocols: ['tcp'] }];
      await upnpd.openDesired();
      await upnpd.desiredChanged();
      expect(upnpd.upnpOn()).to.equal(false);
      expect(fake.desired).to.deep.equal([]);
    });

    it('should follow UPnP turned off and on, giving the set only while it is on and again when it comes on', async () => {
      const said = [];
      const onUpnp = (on) => said.push(on);
      upnpd.events.on('upnp', onUpnp);
      try {
        await fake.listen();
        await start();
        desired = [{ port: 31000, description: 'Flux_App_example1', protocols: ['tcp'] }];
        await upnpd.openDesired();
        expect(fake.desired).to.have.length(1);
        fake.send({ type: 'upnp', on: false });
        await until(() => upnpd.upnpOn() === false, 'UPnP off');
        await upnpd.desiredChanged();
        expect(fake.desired).to.have.length(1);
        fake.send({ type: 'upnp', on: true });
        await until(() => fake.desired.length === 2, 'the set given as UPnP comes on');
        expect(fake.desired[1]).to.deep.equal(desired);
        expect(said).to.deep.equal([true, false, true]);
      } finally {
        upnpd.events.off('upnp', onUpnp);
      }
    });

    it('should keep what flux-upnpd last said while no stream is open', async () => {
      await fake.listen();
      await start();
      await upnpd.whenStated();
      await fake.close();
      // flux-upnpd back, its state still to come: the client opens a stream only once the last
      // has ended
      const restarted = standIn(dir);
      restarted.withholdState = true;
      await restarted.listen();
      try {
        await until(() => restarted.requests.includes('GET /events'), 'a stream to the restarted flux-upnpd');
        expect(upnpd.upnpOn()).to.equal(true);
      } finally {
        await restarted.close();
      }
    });
  });
});
