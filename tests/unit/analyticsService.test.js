const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const { NODE_REPORT_LINE, parseLine } = require('@runonflux/flux-spec');
const { verifyNodeReport } = require('@runonflux/flux-spec-backend');
const { p2pkhAddressOf, signLine } = require('@runonflux/flux-spec-crypto');
const { SessionCaller } = require('../../ZelBack/src/services/sessionGrants/sessionCaller');
const { privKeyToPubKey } = require('../../ZelBack/src/services/utils/fluxCryptoUtils');

describe('analytics service', () => {
  const TXHASH = 'AB'.repeat(32);
  const nodeKey = { kind: 'btc', privateKey: new Uint8Array(32).fill(71) };
  nodeKey.publicKeyHex = privKeyToPubKey(Buffer.from(nodeKey.privateKey).toString('hex'), true);
  const legacyUser = p2pkhAddressOf(new Uint8Array(32).fill(72));
  const legacyLogin = `zelid=${legacyUser}&signature=sig&loginPhrase=phrase`;

  let analytics;
  let post;
  let collateral;
  let signature;
  let clock;

  beforeEach(() => {
    clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    post = sinon.stub().resolves({ data: { accepted: 1 } });
    collateral = sinon.stub().resolves({ txhash: TXHASH, txindex: 0 });
    signature = sinon.stub().callsFake(async (line) => signLine(line, nodeKey));
    analytics = proxyquire('../../ZelBack/src/services/analyticsService', {
      config: { analytics: { url: 'https://audit.test' }, network: 'mainnet' },
      axios: { post },
      './generalService': { obtainNodeCollateralInformation: collateral },
      './utils/fluxBroadcastHelper': { getFluxMessageSignature: signature },
      './fluxNetworkHelper': { getLocalSocketAddress: sinon.stub().resolves('203.0.113.7:16127') },
      './utils/apiSocket': { socketPath: () => null, callerAddress: () => '198.51.100.5' },
    });
    analytics.startFlushTimer();
  });

  afterEach(() => {
    clock.restore();
    sinon.restore();
  });

  const settle = async () => {
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setImmediate(resolve); });
    }
  };

  /** Run a request through the middleware, then the router's verdict, then finish it. */
  async function request({
    sessionCaller, zelidauth, admittedAs, url = '/apps/appstart/web',
  } = {}) {
    const req = { originalUrl: url, method: 'GET', headers: zelidauth ? { zelidauth } : {} };
    const res = new EventEmitter();
    res.statusCode = 200;
    analytics.analyticsMiddleware(req, res, () => {});
    if (sessionCaller) req.sessionCaller = sessionCaller;
    if (admittedAs) req.admittedAs = admittedAs;
    res.emit('finish');
    await settle();
  }

  /** The batches posted, each checked as the audit service checks it. */
  async function posted() {
    return Promise.all(post.getCalls().map(async ({ args: [url, body, options] }) => {
      const line = options.headers['flux-node-report'];
      const verified = await verifyNodeReport(line, options.headers['flux-node-report-sig'], {
        publicKey: nodeKey.publicKeyHex, network: 'mainnet', now: Date.now(),
      });
      const received = createHash('sha256').update(body).digest();
      return {
        url,
        verified: verified.ok,
        node: parseLine(line, NODE_REPORT_LINE)?.fields.node,
        bodyIsSigned: verified.ok && Buffer.from(verified.contentDigest).equals(received),
        headers: Object.keys(options.headers).sort(),
        events: JSON.parse(body).events,
      };
    }));
  }

  it('reports a grant caller\'s call under its Flux ID, in a batch signed with the node key that names the node\'s collateral', async () => {
    await request({ sessionCaller: new SessionCaller({ fluxid: '1GrantCaller', team: false }) });
    await analytics.flushEvents();

    const [batch] = await posted();
    expect(batch.url).to.equal('https://audit.test/api/v1/events');
    expect(batch.verified).to.equal(true);
    expect(batch.bodyIsSigned).to.equal(true);
    expect(batch.node).to.equal(`${TXHASH.toLowerCase()}:0`);
    expect(batch.events.map((e) => [e.zelid, e.apiEndpoint])).to.deep.equal([['1GrantCaller', '/apps/appstart/web']]);
  });

  it('reports a call\'s path and none of its query string', async () => {
    await request({ sessionCaller: new SessionCaller({ fluxid: '1GrantCaller', team: false }), url: '/apps/download/web?flux-grant=GRANTLINE&flux-sig=REQUESTSIG' });
    await analytics.flushEvents();

    const [batch] = await posted();
    expect(batch.events.map((e) => e.apiEndpoint)).to.deep.equal(['/apps/download/web']);
  });

  it('sends no caller credential to the audit service', async () => {
    await request({ zelidauth: legacyLogin, admittedAs: 'user' });
    await analytics.flushEvents();

    const [batch] = await posted();
    expect(batch.headers).to.deep.equal(['content-type', 'flux-node-report', 'flux-node-report-sig']);
    expect(JSON.stringify(batch.events)).to.not.include('phrase');
  });

  it('reports a zelidauth call under its Flux ID once the router admitted the login', async () => {
    await request({ zelidauth: legacyLogin, admittedAs: 'appowner' });
    await analytics.flushEvents();

    const [batch] = await posted();
    expect(batch.events.map((e) => e.zelid)).to.deep.equal([legacyUser]);
  });

  it('reports nothing for a zelidauth login the router did not admit', async () => {
    await request({ zelidauth: legacyLogin });
    await analytics.flushEvents();
    expect(post.called).to.equal(false);
  });

  it('reports nothing for a call the router admitted as a Flux node', async () => {
    await request({ zelidauth: legacyLogin, admittedAs: 'fluxnode' });
    await analytics.flushEvents();
    expect(post.called).to.equal(false);
  });

  it('reports nothing for a call that carries no credential', async () => {
    await request({ admittedAs: 'user' });
    await analytics.flushEvents();
    expect(post.called).to.equal(false);
  });

  it('reports a terminal session under the Flux ID it was opened as', async () => {
    analytics.trackTerminalSession('1Owner', 'web', 'open', '198.51.100.5', 'frontend');
    analytics.trackTerminalSession(null, 'web', 'open', '198.51.100.5', 'frontend');
    await analytics.flushEvents();

    const [batch] = await posted();
    expect(batch.events.map((e) => [e.zelid, e.apiEndpoint])).to.deep.equal([['1Owner', '/terminal/open/frontend_web']]);
  });

  it('sends nothing while this node\'s collateral is unknown, and keeps the events for the next flush', async () => {
    collateral.rejects(new Error('daemon not ready'));
    await request({ sessionCaller: new SessionCaller({ fluxid: '1GrantCaller', team: false }) });
    await analytics.flushEvents();
    expect(post.called).to.equal(false);

    collateral.resolves({ txhash: TXHASH, txindex: 0 });
    await clock.tickAsync(20_000);
    await settle();
    const [batch] = await posted();
    expect(batch.events.map((e) => e.zelid)).to.deep.equal(['1GrantCaller']);
  });

  it('sends nothing unsigned when this node cannot sign as itself', async () => {
    signature.resolves(null);
    await request({ sessionCaller: new SessionCaller({ fluxid: '1GrantCaller', team: false }) });
    await analytics.flushEvents();
    expect(post.called).to.equal(false);
  });

  it('sends a buffer over a hundred events as separately signed batches of at most a hundred', async () => {
    for (let i = 0; i < 250; i += 1) analytics.trackTerminalSession('1Owner', `app${i}`, 'open');
    await settle();
    await clock.tickAsync(10_000);
    await settle();

    const batches = await posted();
    expect(batches.map((b) => b.events.length).reduce((a, b) => a + b, 0)).to.equal(250);
    expect(batches.every((b) => b.events.length <= 100 && b.verified && b.bodyIsSigned)).to.equal(true);
  });
});
