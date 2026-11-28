const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { expect } = require('chai');
const express = require('express');
const request = require('supertest');
const { requestBody, MAX_BODY_BYTES } = require('../../ZelBack/src/services/utils/requestBody');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

function appEchoing() {
  const app = express();
  app.set('env', 'test');
  app.use(requestBody);
  app.all('/echo', (req, res) => res.json({ body: req.body, digest: req.bodyDigest ? req.bodyDigest.toString('hex') : null }));
  app.post('/stream', (req, res) => {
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

  it('answers a request with no body with {} and the digest of the empty body', async () => {
    const res = await request(app).get('/echo');
    expect(res.body).to.deep.equal({ body: {}, digest: sha256('') });
  });

  it('leaves a multipart body unread, for the route to stream', async () => {
    const res = await request(app).post('/stream').attach('file', Buffer.from('file content'), 'a.txt');
    expect(res.status).to.equal(200);
    expect(res.body.received).to.include('file content');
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

  // One byte is sent of the length the request declares; the answer comes without
  // waiting for the rest.
  const declaring = (server, path, length, contentType) => new Promise((resolve, reject) => {
    server.listen(0, () => {
      const req = http.request({
        port: server.address().port,
        method: 'POST',
        path,
        headers: { 'Content-Type': contentType, 'Content-Length': length },
      }, (res) => {
        res.resume();
        res.on('end', () => {
          req.destroy();
          server.close();
          resolve({ status: res.statusCode, connection: res.headers.connection });
        });
      });
      req.on('error', (error) => { server.close(); reject(error); });
      req.write(' ');
    });
  });

  it('refuses a body declared over the limit with 413 before reading it, and closes the connection', async () => {
    const res = await declaring(http.createServer(app), '/echo', MAX_BODY_BYTES + 1, 'application/json');
    expect(res).to.deep.equal({ status: 413, connection: 'close' });
  });

  // A route that answers without reading its stream, so the answer shows only what
  // the middleware did with the declared length.
  it('leaves a multipart body declared over the limit to its route', async () => {
    const answering = express();
    answering.use(requestBody);
    answering.post('/upload', (req, res) => res.json({ reached: true }));
    const res = await declaring(http.createServer(answering), '/upload', MAX_BODY_BYTES + 1, 'multipart/form-data; boundary=x');
    expect(res.status, 'a multipart body was refused for a length its route streams').to.equal(200);
  });
});

// The server reads every body (fluxServer.js, through requestBody); a handler
// that reads the request stream as well waits for data that has already gone.
describe('request bodies in the source', () => {
  const root = path.join(__dirname, '../..');
  const files = execFileSync('git', ['-C', root, 'ls-files', 'ZelBack/src'], { encoding: 'utf8' })
    .split('\n').filter((f) => f.endsWith('.js'));

  it('no handler reads the request stream for its body', () => {
    const readers = files.filter((f) => /\breq\.on\('(data|end)'/.test(fs.readFileSync(path.join(root, f), 'utf8')));
    expect(readers).to.deep.equal([]);
  });

  it('nothing requires qs', () => {
    const users = files.filter((f) => /require\('qs'\)/.test(fs.readFileSync(path.join(root, f), 'utf8')));
    expect(users).to.deep.equal([]);
  });
});
