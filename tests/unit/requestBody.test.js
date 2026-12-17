const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { expect } = require('chai');
const sinon = require('sinon');
const express = require('express');
const request = require('supertest');
const { bodySteps, noBody, BODY_IDLE_MS } = require('../../ZelBack/src/services/utils/requestBody');
const { sourceFiles } = require('./sourceFiles');

const MAX_BODY_BYTES = 1024 * 1024;
// The body steps of a route that takes JSON or form fields, and of the upload
// route, as routeBuilder registers them.
const requestBody = bodySteps({ limit: MAX_BODY_BYTES, form: true });
const uploadBody = bodySteps({ limit: MAX_BODY_BYTES, upload: true });

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

function appEchoing() {
  const app = express();
  app.set('env', 'test');
  app.all('/echo', requestBody, (req, res) => res.json({ body: req.body, digest: req.bodyDigest ? req.bodyDigest.toString('hex') : null }));
  app.post('/stream', uploadBody, (req, res) => {
    let received = '';
    req.on('data', (chunk) => { received += chunk; });
    req.on('end', () => res.json({ received, body: req.body }));
  });
  return app;
}

describe('requestBody', () => {
  const app = appEchoing();
  const object = { appname: 'myapp', cmd: ['ls', '-la'], nested: { a: 1 } };
  const json = JSON.stringify(object);

  it('parses JSON sent as JSON', async () => {
    const res = await request(app).post('/echo').set('Content-Type', 'application/json').send(json);
    expect(res.body).to.deep.equal({ body: object, digest: sha256(json) });
  });

  it('parses JSON with no content type, and a +json type', async () => {
    const bare = await request(app).post('/echo').set('Content-Type', '').send(Buffer.from(json));
    expect(bare.body.body).to.deep.equal(object);
    const vendor = await request(app).post('/echo').set('Content-Type', 'application/vnd.flux+json').send(json);
    expect(vendor.body.body).to.deep.equal(object);
  });

  it('parses a JSON string sent as a form or as text, as browsers and nodes that stringify an object send it', async () => {
    for (const type of ['application/x-www-form-urlencoded', 'text/plain;charset=UTF-8']) {
      const res = await request(app).post('/echo').set('Content-Type', type).send(json);
      expect(res.body, type).to.deep.equal({ body: object, digest: sha256(json) });
    }
  });

  it('parses real form fields, a field named twice keeping its last value', async () => {
    const form = 'zelid=1abc&signature=H%2Babc%2F%3D&loginPhrase=1700000000000xyz&x=1&x=2';
    const res = await request(app).post('/echo').set('Content-Type', 'application/x-www-form-urlencoded').send(form);
    expect(res.body.body).to.deep.equal({
      zelid: '1abc', signature: 'H+abc/=', loginPhrase: '1700000000000xyz', x: '2',
    });
    expect(res.body.digest).to.equal(sha256(form));
  });

  it('reads a body with no Content-Type header as it reads text: JSON, otherwise form fields', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const send = (text) => new Promise((resolve, reject) => {
      const req = http.request({ port: server.address().port, host: '127.0.0.1', path: '/echo', method: 'POST' }, (res) => {
        let received = '';
        res.on('data', (chunk) => { received += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(received) }));
      });
      req.on('error', reject);
      req.end(text);
    });
    try {
      const form = await send('zelid=1abc&signature=H%2Babc');
      expect(form).to.deep.equal({ status: 200, body: { body: { zelid: '1abc', signature: 'H+abc' }, digest: sha256('zelid=1abc&signature=H%2Babc') } });
      expect((await send(json)).body.body).to.deep.equal(object);
      expect((await send('{"a":')).status).to.equal(400);
    } finally {
      server.close();
    }
  });

  it('takes a form of 100 fields and refuses one of 101 with 413', async () => {
    const fields = (n) => Array.from({ length: n }, (_, i) => `f${i}=${i}`).join('&');
    const send = (form) => request(app).post('/echo').set('Content-Type', 'application/x-www-form-urlencoded').send(form);

    const taken = await send(fields(100));
    expect(taken.status).to.equal(200);
    expect(Object.keys(taken.body.body)).to.have.length(100);
    const refused = await send(fields(101));
    expect(refused.status).to.equal(413);
    expect(refused.body.data.message).to.equal('A form has at most 100 fields');
  });

  it('answers a request with no body with {} and the digest of the empty body', async () => {
    const res = await request(app).get('/echo');
    expect(res.body).to.deep.equal({ body: {}, digest: sha256('') });
  });

  it('leaves a multipart body unread, for the route to stream, and its req.body is {}', async () => {
    const res = await request(app).post('/stream').attach('file', Buffer.from('file content'), 'a.txt');
    expect(res.status).to.equal(200);
    expect(res.body.received).to.include('file content');
    expect(res.body.body).to.deep.equal({});
  });

  it('takes a UTF-8 charset however it is written, quoted or not', async () => {
    for (const type of ['application/json; charset="utf-8"', 'application/json; charset="UTF-8"', 'application/json;charset=utf8']) {
      const res = await request(app).post('/echo').set('Content-Type', type).send(json);
      expect(res.body, type).to.deep.equal({ body: object, digest: sha256(json) });
    }
    const quoted = await request(app).post('/echo').set('Content-Type', 'application/json; charset="latin1"').send(json);
    expect(quoted.status).to.equal(415);
  });

  it('refuses a body that does not parse, a JSON value that is not an object or array, another type, or another charset', async () => {
    const bad = await request(app).post('/echo').set('Content-Type', 'application/json').send('{"a":');
    expect(bad.status).to.equal(400);
    const scalar = await request(app).post('/echo').set('Content-Type', 'application/json').send('"text"');
    expect(scalar.status).to.equal(400);
    const badForm = await request(app).post('/echo').set('Content-Type', 'application/x-www-form-urlencoded').send('{"a":');
    expect(badForm.status).to.equal(400);
    const type = await request(app).post('/echo').set('Content-Type', 'application/octet-stream').send(Buffer.from('x'));
    expect(type.status).to.equal(415);
    const charset = await request(app).post('/echo').set('Content-Type', 'application/json; charset=latin1').send(json);
    expect(charset.status).to.equal(415);
  });

  // A request whose body is never finished: `send` writes what it writes, and the
  // answer is whatever the server says without the rest.
  const unfinished = (server, path, headers, send) => new Promise((resolve, reject) => {
    server.listen(0, () => {
      const req = http.request({
        port: server.address().port, method: 'POST', path, headers,
      }, (res) => {
        res.resume();
        res.on('end', () => {
          req.destroy();
          server.close();
          resolve({ status: res.statusCode, connection: res.headers.connection });
        });
      });
      req.on('error', (error) => { server.close(); reject(error); });
      send(req);
    });
  });
  // One byte of the length a request declares.
  const declaring = (server, path, length, contentType) => unfinished(
    server,
    path,
    { 'Content-Type': contentType, 'Content-Length': length },
    (req) => req.write(' '),
  );

  it('refuses a body with no declared length that passes the limit with 413, without reading the rest, and closes the connection', async () => {
    const chunk = Buffer.alloc(1024 * 1024, 0x20);
    const res = await unfinished(
      http.createServer(app),
      '/echo',
      { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
      (req) => { for (let i = 0; i <= MAX_BODY_BYTES / chunk.length; i += 1) req.write(chunk); },
    );
    expect(res).to.deep.equal({ status: 413, connection: 'close' });
  });

  // The server's side of the next request it takes: the reader has set its timer by
  // the time this resolves (express runs the middleware as the request arrives).
  const nextRequest = (server) => new Promise((resolve) => { server.once('request', resolve); });
  const nextData = (incoming) => new Promise((resolve) => { incoming.once('data', resolve); });

  describe('a body that does not keep arriving', () => {
    let clock;

    beforeEach(() => {
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
      clock.restore();
    });

    it('is refused with 408 once BODY_IDLE_MS pass with none of it, and the connection closed', async () => {
      const server = http.createServer(app);
      const arrived = nextRequest(server);
      let answer = null;
      const pending = unfinished(
        server,
        '/echo',
        { 'Content-Type': 'application/json', 'Content-Length': 100 },
        (req) => req.flushHeaders(),
      ).then((res) => { answer = res; });
      await arrived;
      await clock.tickAsync(BODY_IDLE_MS - 1);
      expect(answer, 'refused before a whole idle period had passed').to.equal(null);
      await clock.tickAsync(1);
      await pending;
      expect(answer).to.deep.equal({ status: 408, connection: 'close' });
    });

    it('is read whole while each part arrives within BODY_IDLE_MS, however long it takes in all', async () => {
      const server = http.createServer(app);
      const arrived = nextRequest(server);
      let req;
      const answer = new Promise((resolve, reject) => {
        server.listen(0, () => {
          req = http.request({
            port: server.address().port,
            method: 'POST',
            path: '/echo',
            headers: { 'Content-Type': 'application/json', 'Content-Length': 4 },
          }, (res) => {
            let text = '';
            res.on('data', (chunk) => { text += chunk; });
            res.on('end', () => { server.close(); resolve({ status: res.statusCode, body: JSON.parse(text).body }); });
          });
          req.on('error', reject);
          req.flushHeaders();
        });
      });
      const incoming = await arrived;
      for (const part of ['[', ' ', ' ']) {
        const landed = nextData(incoming);
        req.write(part);
        // eslint-disable-next-line no-await-in-loop
        await landed;
        // eslint-disable-next-line no-await-in-loop
        await clock.tickAsync(BODY_IDLE_MS - 1000);
      }
      req.end(']');
      expect(await answer).to.deep.equal({ status: 200, body: [] });
    });
  });

  it('refuses a compressed body with 415', async () => {
    const res = await request(app).post('/echo').set('Content-Type', 'application/json').set('Content-Encoding', 'gzip')
      .send('{}');
    expect(res.status).to.equal(415);
  });

  it('refuses a body declared over the limit with 413 before reading it, and closes the connection', async () => {
    const res = await declaring(http.createServer(app), '/echo', MAX_BODY_BYTES + 1, 'application/json');
    expect(res).to.deep.equal({ status: 413, connection: 'close' });
  });

  // A route that answers without reading its stream, so the answer shows only what
  // the middleware did with the declared length.
  it('refuses anything but a multipart body on the upload route with 415, at once', async () => {
    const res = (type, body) => request(app).post('/stream').set('Content-Type', type).send(body);
    expect((await res('application/json', json)).status).to.equal(415);
    expect((await res('application/x-www-form-urlencoded', 'a=1')).status).to.equal(415);
    expect((await request(app).post('/stream')).status).to.equal(415);
  });

  it('leaves a multipart body declared over the limit to its route', async () => {
    const answering = express();
    answering.use(uploadBody);
    answering.post('/upload', (req, res) => res.json({ reached: true }));
    const res = await declaring(http.createServer(answering), '/upload', MAX_BODY_BYTES + 1, 'multipart/form-data; boundary=x');
    expect(res.status, 'a multipart body was refused for a length its route streams').to.equal(200);
  });

  it('refuses a body over the limit its route declares', async () => {
    const small = express();
    small.set('env', 'test');
    small.post('/small', bodySteps({ limit: 100 }), (req, res) => res.json({ body: req.body }));

    expect((await request(small).post('/small').send({ a: 'x'.repeat(50) })).status).to.equal(200);
    const over = await request(small).post('/small').send({ a: 'x'.repeat(200) });
    expect(over.status).to.equal(413);
    expect(over.body.data.message).to.equal('A request body is at most 100 bytes');
  });

  describe('a route that takes JSON alone', () => {
    const jsonOnly = express();
    jsonOnly.set('env', 'test');
    jsonOnly.post('/json', bodySteps({ limit: MAX_BODY_BYTES }), (req, res) => res.json({ body: req.body }));
    const form = 'hexstring=00ff';

    it('refuses form fields with 415, whatever their content type', async () => {
      for (const type of ['application/x-www-form-urlencoded', 'text/plain']) {
        const res = await request(jsonOnly).post('/json').set('Content-Type', type).send(form);
        expect(res.status, type).to.equal(415);
        expect(res.body.data.message).to.equal('This route takes a JSON object or array, not form fields');
      }
    });

    it('takes a JSON object or array, whatever its content type', async () => {
      for (const type of ['application/json', 'application/x-www-form-urlencoded', 'text/plain']) {
        const res = await request(jsonOnly).post('/json').set('Content-Type', type).send(` ${json}`);
        expect(res.body, type).to.deep.equal({ body: object });
      }
      expect((await request(jsonOnly).post('/json').set('Content-Type', 'text/plain').send('[1]')).body).to.deep.equal({ body: [1] });
    });

    it('takes a request with no body as {}', async () => {
      expect((await request(jsonOnly).post('/json')).body).to.deep.equal({ body: {} });
    });

    it('refuses a multipart body with 415 before reading it, and closes the connection', async () => {
      const res = await declaring(http.createServer(jsonOnly), '/json', 100, 'multipart/form-data; boundary=x');
      expect(res).to.deep.equal({ status: 415, connection: 'close' });
    });
  });

  describe('a route that takes no body', () => {
    const call = (headers) => {
      const req = { headers };
      const res = { set: sinon.stub() };
      const next = sinon.stub();
      noBody(req, res, next);
      return { req, res, next };
    };

    it('reads none, and answers as for an empty body', () => {
      const { req, res, next } = call({});
      expect(req.body).to.deep.equal({});
      expect(req.bodyDigest.toString('hex')).to.equal(sha256(''));
      sinon.assert.notCalled(res.set);
      sinon.assert.calledOnce(next);
    });

    it('closes a connection that sent one rather than read it', () => {
      expect(call({ 'content-length': '12' }).res.set.calledWith('Connection', 'close')).to.equal(true);
      expect(call({ 'transfer-encoding': 'chunked' }).res.set.calledWith('Connection', 'close')).to.equal(true);
      expect(call({ 'content-length': '0' }).res.set.called).to.equal(false);
    });
  });
});

// A route reads its body through requestBody (routeBuilder); a handler that reads
// the request stream as well waits for data that has already gone.
describe('request bodies in the source', () => {
  const root = path.join(__dirname, '../..');
  let files;

  before(() => {
    files = sourceFiles();
  });

  // requestBody.js is the reader every body goes through.
  it('no handler reads the request stream for its body', () => {
    const readers = files.filter((f) => f !== 'ZelBack/src/services/utils/requestBody.js')
      .filter((f) => /\breq\.on\('(data|end)'/.test(fs.readFileSync(path.join(root, f), 'utf8')));
    expect(readers).to.deep.equal([]);
  });

  it('nothing requires qs', () => {
    const users = files.filter((f) => /require\('qs'\)/.test(fs.readFileSync(path.join(root, f), 'utf8')));
    expect(users).to.deep.equal([]);
  });
});
