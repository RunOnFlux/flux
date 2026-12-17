const { expect } = require('chai');
const nodeHttp = require('node:http');
const express = require('express');
const morgan = require('morgan');
const { pathOf } = require('../../ZelBack/src/services/utils/requestPath');
const { FluxServer } = require('../../ZelBack/src/lib/fluxServer');

describe('what is recorded of a request\'s URL', () => {
  describe('pathOf', () => {
    it('is the path, without the query string', () => {
      expect(pathOf({ originalUrl: '/apps/download/web?flux-grant=g&flux-sig=s' })).to.equal('/apps/download/web');
    });

    it('is the whole URL when it has no query string', () => {
      expect(pathOf({ originalUrl: '/apps/appstart/web' })).to.equal('/apps/appstart/web');
    });

    it('reads url when originalUrl is absent, and is empty for neither', () => {
      expect(pathOf({ url: '/flux/version?x=1' })).to.equal('/flux/version');
      expect(pathOf({})).to.equal('');
    });
  });

  describe('the access log', () => {
    let server;
    let lines;

    before(async () => {
      lines = [];
      const app = express();
      app.use(morgan(FluxServer.accessLogFormat, { stream: { write: (line) => lines.push(line) } }));
      app.get('/apps/download/web', (req, res) => res.end('ok'));
      server = nodeHttp.createServer(app);
      await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    });

    after(async () => {
      await new Promise((resolve) => { server.close(resolve); });
    });

    it('logs a request\'s path and none of its query string', async () => {
      const { port } = server.address();
      await new Promise((resolve, reject) => {
        nodeHttp.get(`http://127.0.0.1:${port}/apps/download/web?flux-grant=GRANTLINE&flux-sig=REQUESTSIG`, (res) => {
          res.resume();
          res.on('end', resolve);
        }).on('error', reject);
      });
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(lines).to.have.length(1);
      expect(lines[0]).to.include('"GET /apps/download/web HTTP/1.1" 200');
      expect(lines[0]).to.not.include('GRANTLINE');
      expect(lines[0]).to.not.include('REQUESTSIG');
    });
  });
});
