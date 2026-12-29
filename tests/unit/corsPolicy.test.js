const { expect } = require('chai');
const sinon = require('sinon');
const express = require('express');
const cors = require('cors');
const request = require('supertest');
const proxyquire = require('proxyquire');
const { corsPolicy } = require('../../ZelBack/src/lib/corsPolicy');
const { FluxSocketIoServer } = require('../../ZelBack/src/lib/socketIoServer');

const GRANT_HEADERS = ['authorization', 'signature', 'signature-input', 'flux-target', 'content-digest'];
const CLIENT_HEADERS = ['content-type', 'zelidauth', 'x-apicache-bypass', 'enterprise-key', 'sspwkid', 'access-control-allow-origin'];

describe('the CORS policy', () => {
  const app = express();
  app.use(cors(corsPolicy));
  app.get('/answer', (req, res) => {
    res.setHeader('Retry-After', '30');
    res.json({});
  });

  const preflight = (headers) => request(app).options('/answer')
    .set('Origin', 'https://home.runonflux.io')
    .set('Access-Control-Request-Method', 'POST')
    .set('Access-Control-Request-Headers', headers.join(','));

  const allowed = (res) => res.headers['access-control-allow-headers'].split(',').map((h) => h.trim().toLowerCase());

  it('allows every header a grant and the frontends send, from any origin', async () => {
    const res = await preflight([...GRANT_HEADERS, ...CLIENT_HEADERS]);
    expect(res.status).to.equal(204);
    expect(res.headers['access-control-allow-origin']).to.equal('*');
    expect(allowed(res)).to.include.members([...GRANT_HEADERS, ...CLIENT_HEADERS]);
    expect(res.headers['access-control-allow-methods']).to.equal('GET,POST,DELETE');
  });

  it('names the headers it allows rather than echoing what a preflight asks for', async () => {
    const res = await preflight(['x-made-up']);
    expect(allowed(res)).to.not.include('x-made-up');
  });

  it('lets a browser keep a preflight answer for two hours', async () => {
    expect((await preflight(['zelidauth'])).headers['access-control-max-age']).to.equal('7200');
  });

  it('exposes the response headers clients read', async () => {
    const res = await request(app).get('/answer').set('Origin', 'https://home.runonflux.io');
    expect(res.headers['access-control-expose-headers'].split(',')).to.have.members(['retry-after', 'location', 'operation-id']);
  });

  it('is the policy of the HTTP server and of socket.io', () => {
    const corsStub = sinon.stub().returns((req, res, next) => next());
    proxyquire('../../ZelBack/src/lib/fluxServer', { cors: corsStub });
    sinon.assert.calledWithExactly(corsStub, corsPolicy);
    expect(FluxSocketIoServer.defaultCors).to.equal(corsPolicy);
  });
});
