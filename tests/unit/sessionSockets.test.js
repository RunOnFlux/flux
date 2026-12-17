const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');
const {
  SessionClient, buildDelegation, buildGrant, p2pkhAddressOf, rawSessionSigner, signLine,
} = require('@runonflux/flux-spec-crypto');
const sessionStores = require('../../ZelBack/src/services/sessionGrants/sessionStores');
const sessionLog = require('../../ZelBack/src/services/sessionGrants/sessionLog');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const {
  authenticateSocket, closeRevokedDelegation, closeRevokedGrants,
} = require('../../ZelBack/src/services/sessionGrants/sessionSockets');

const NODE = '203.0.113.7:16127';
const OTHER = '203.0.113.8:16127';
const MINUTE = 60_000;

describe('grant-authenticated socket.io connections', () => {
  const wallet = (fill) => {
    const w = { kind: 'btc', privateKey: new Uint8Array(32).fill(fill) };
    w.address = p2pkhAddressOf(w.privateKey);
    return w;
  };
  const owner = wallet(41);
  const delegate = wallet(42);
  let sockets;

  beforeEach(() => {
    sockets = [];
    sinon.stub(fluxNetworkHelper, 'getKnownLocalSocketAddress').returns(NODE);
    sinon.stub(serviceHelper, 'semverAtLeast').returns(true);
    sinon.stub(sessionStores, 'recordNonce').resolves(true);
    sinon.stub(sessionStores, 'revocationCutoff').resolves(null);
    sinon.stub(sessionStores, 'isDelegationRevoked').resolves(false);
    sinon.stub(sessionLog, 'logStart').resolves(0);
    globalState.setSyncStreamComplete('sessionrevocations', true);
  });

  afterEach(() => {
    sockets.forEach((socket) => socket.emitDisconnect());
    sinon.restore();
    globalState.setSyncStreamComplete('sessionrevocations', false);
  });

  // A handshake as socket.io hands it to a namespace's middleware.
  const socketWith = (auth, namespace = '/applogs') => {
    const listeners = {};
    const socket = {
      handshake: { auth },
      nsp: { name: namespace },
      data: {},
      on: (event, fn) => { listeners[event] = fn; },
      emitDisconnect: () => listeners.disconnect?.(),
      disconnect: sinon.spy(() => socket.emitDisconnect()),
    };
    sockets.push(socket);
    return socket;
  };

  const handshake = async ({
    by = owner, lifetimeMs = 30 * MINUTE, namespace = '/applogs', target = NODE, delegation,
  } = {}) => {
    const signer = rawSessionSigner('Ed25519', new Uint8Array(32).fill(by === owner ? 51 : 52));
    const { line } = buildGrant({
      network: config.network, fluxid: by.address, keyid: signer.keyid, lifetimeMs,
    });
    const client = new SessionClient({ signer, grant: line, sig: signLine(line, by) });
    return client.socketAuth(namespace, { target, delegation });
  };

  const connect = (socket, scope = 'view') => new Promise((resolve) => {
    authenticateSocket(scope)(socket, (error) => resolve(error ?? null));
  });

  it('lets a handshake with no grant connect, its events carrying zelidauth', async () => {
    const socket = socketWith({});
    expect(await connect(socket)).to.equal(null);
    expect(socket.data.sessionCaller).to.equal(undefined);
    sinon.assert.notCalled(sessionStores.recordNonce);
  });

  it('connects a verified grant as its Flux ID, within the namespace\'s scope', async () => {
    const socket = socketWith(await handshake());
    expect(await connect(socket, 'console')).to.equal(null);
    expect(socket.data.sessionCaller).to.include({ fluxid: owner.address, team: false, scope: 'console' });
    sinon.assert.calledOnce(sessionStores.recordNonce);
  });

  it('refuses a handshake for another node or another namespace', async () => {
    const forOther = await connect(socketWith(await handshake({ target: OTHER })));
    expect(forOther.message).to.match(/^the connection is for 203\.0\.113\.8:16127/);
    const forTerminal = await connect(socketWith(await handshake({ namespace: '/terminal' })));
    expect(forTerminal.message).to.equal('the connection is for /terminal, not /applogs');
    sinon.assert.notCalled(sessionStores.recordNonce);
  });

  it('refuses a handshake it has already accepted', async () => {
    sessionStores.recordNonce.resolves(false);
    const error = await connect(socketWith(await handshake()));
    expect(error.message).to.equal('This connection has already been made');
  });

  it('refuses a grant while this node does not hold the revocation log', async () => {
    globalState.setSyncStreamComplete('sessionrevocations', false);
    const error = await connect(socketWith(await handshake()));
    expect(error.message).to.equal('Node is not yet ready to accept session grants');
  });

  it('closes the connection when its grant expires', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const socket = socketWith(await handshake({ lifetimeMs: MINUTE }));
    expect(await connect(socket)).to.equal(null);
    clock.tick(MINUTE - 5000);
    sinon.assert.notCalled(socket.disconnect);
    clock.tick(5001);
    sinon.assert.calledOnce(socket.disconnect);
  });

  it('closes a Flux ID\'s connections under grants issued before a revocation\'s cutoff, and no others', async () => {
    const earlier = socketWith(await handshake());
    const other = socketWith(await handshake({ by: delegate }));
    expect(await connect(earlier)).to.equal(null);
    expect(await connect(other)).to.equal(null);

    closeRevokedGrants(owner.address, Date.now() - MINUTE);
    sinon.assert.notCalled(earlier.disconnect);

    closeRevokedGrants(owner.address, Date.now() + 1);
    sinon.assert.calledOnce(earlier.disconnect);
    sinon.assert.notCalled(other.disconnect);
  });

  // A revocation recorded while the handshake writes its nonce: after the grant was checked, before
  // the connection was listed. As revocations are recorded: the store first, then the close.
  const revokedDuringHandshake = (record, close) => sessionStores.recordNonce.callsFake(async () => {
    record();
    close();
    return true;
  });

  it('refuses a handshake whose grant is revoked while it is being accepted', async () => {
    const socket = socketWith(await handshake());
    revokedDuringHandshake(
      () => sessionStores.revocationCutoff.resolves(Date.now() + 1),
      () => closeRevokedGrants(owner.address, Date.now() + 1),
    );
    expect((await connect(socket))?.message).to.equal('The session grant has been revoked');
    expect(socket.data.sessionCaller).to.equal(undefined);
  });

  it('refuses a handshake whose delegation is revoked while it is being accepted', async () => {
    const built = buildDelegation({
      network: config.network, fluxid: owner.address, to: delegate.address, app: 'someapp', scopes: ['view'], lifetimeMs: MINUTE * 60,
    });
    const socket = socketWith(await handshake({ by: delegate, delegation: { delegation: built.line, 'delegation-sig': signLine(built.line, owner) } }));
    revokedDuringHandshake(
      () => sessionStores.isDelegationRevoked.withArgs(owner.address, built.id).resolves(true),
      () => closeRevokedDelegation(owner.address, built.id),
    );
    expect((await connect(socket))?.message).to.equal('The session grant has been revoked');
  });

  it('closes the connections using a delegation when it is revoked', async () => {
    const built = buildDelegation({
      network: config.network, fluxid: owner.address, to: delegate.address, app: 'someapp', scopes: ['view'], lifetimeMs: MINUTE * 60,
    });
    const delegation = { delegation: built.line, 'delegation-sig': signLine(built.line, owner) };
    const delegated = socketWith(await handshake({ by: delegate, delegation }));
    const direct = socketWith(await handshake({ by: delegate }));
    expect(await connect(delegated)).to.equal(null);
    expect(await connect(direct)).to.equal(null);

    closeRevokedDelegation(owner.address, built.id);
    sinon.assert.calledOnce(delegated.disconnect);
    sinon.assert.notCalled(direct.disconnect);
  });
});
