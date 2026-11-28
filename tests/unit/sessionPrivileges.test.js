const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');
const { load } = require('@runonflux/flux-spec-cjs');
const { verifyPrivilege } = require('../../ZelBack/src/services/verificationHelper');
const { Privilege, authOf } = require('../../ZelBack/src/services/utils/privileges');
const { SessionCaller } = require('../../ZelBack/src/services/sessionGrants/sessionCaller');
const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
const sessionStores = require('../../ZelBack/src/services/sessionGrants/sessionStores');
const sessionLog = require('../../ZelBack/src/services/sessionGrants/sessionLog');
const configManager = require('../../ZelBack/src/services/utils/configManager');
const dbHelper = require('../../ZelBack/src/services/dbHelper');

const APP = 'myapp';
const OPERATOR = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';

describe('privileges a verified session caller holds', () => {
  let spec;
  let owner;
  let delegate;
  let delegation;

  before(async () => {
    spec = await load();
    owner = { kind: 'btc', privateKey: new Uint8Array(32).fill(11) };
    owner.address = spec.p2pkhAddressOf(owner.privateKey);
    delegate = { kind: 'btc', privateKey: new Uint8Array(32).fill(12) };
    delegate.address = spec.p2pkhAddressOf(delegate.privateKey);
    const built = spec.buildDelegation({
      network: config.network, fluxid: owner.address, to: delegate.address, app: APP, scopes: ['view', 'control'], lifetimeMs: 86_400_000,
    });
    delegation = { delegation: built.line, 'delegation-sig': spec.signLine(built.line, owner) };
  });

  beforeEach(() => {
    sinon.stub(registryManager, 'getApplicationOwner').resolves(null);
    sinon.stub(sessionStores, 'isDelegationRevoked').resolves(false);
    sinon.stub(sessionLog, 'logStart').resolves(0);
    sinon.stub(configManager, 'getConfigValue').withArgs('initial.zelid').returns(OPERATOR);
    // ownsInstalledApp: the app is installed here for its owner
    sinon.stub(dbHelper, 'findOneInDatabase').resolves(null);
    sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
  });

  afterEach(() => {
    sinon.restore();
  });

  const caller = (fluxid, extra = {}) => new SessionCaller({ fluxid, team: false, ...extra });
  const installedFor = (fluxid) => dbHelper.findOneInDatabase.resolves({ owner: fluxid });

  it('any caller is a user', async () => {
    expect(await verifyPrivilege(Privilege.USER, caller(delegate.address))).to.equal(true);
  });

  it('the operator is this node\'s configured Flux ID, and nobody else', async () => {
    expect(await verifyPrivilege(Privilege.NODE_OPERATOR, caller(OPERATOR))).to.equal(true);
    expect(await verifyPrivilege(Privilege.NODE_OPERATOR, caller(delegate.address))).to.equal(false);
    configManager.getConfigValue.withArgs('initial.zelid').returns(undefined);
    expect(await verifyPrivilege(Privilege.NODE_OPERATOR, caller(OPERATOR))).to.equal(false);
  });

  it('the flux team is the team or support Flux IDs from config', async () => {
    expect(await verifyPrivilege(Privilege.FLUX_TEAM, caller(config.fluxTeamFluxID))).to.equal(true);
    expect(await verifyPrivilege(Privilege.FLUX_TEAM, caller(config.fluxSupportTeamFluxID[0]))).to.equal(true);
    expect(await verifyPrivilege(Privilege.FLUX_TEAM, caller(OPERATOR))).to.equal(false);
    expect(await verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, caller(OPERATOR))).to.equal(true);
    expect(await verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, caller(config.fluxTeamFluxID))).to.equal(true);
    expect(await verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, caller(delegate.address))).to.equal(false);
  });

  it('the app owner is the registry\'s owner now', async () => {
    registryManager.getApplicationOwner.resolves(owner.address);
    expect(await verifyPrivilege(Privilege.APP_OWNER, caller(owner.address), { appName: APP })).to.equal(true);
    expect(await verifyPrivilege(Privilege.APP_OWNER, caller(delegate.address), { appName: APP })).to.equal(false);
  });

  it('a delegate of the owner acts within the route\'s scope, and not outside it, revoked, or for another owner', async () => {
    registryManager.getApplicationOwner.resolves(owner.address);
    const within = caller(delegate.address, { scope: 'control', delegationCredential: delegation });
    expect(await verifyPrivilege(Privilege.APP_OWNER, within, { appName: APP })).to.equal(true);

    const outside = caller(delegate.address, { scope: 'console', delegationCredential: delegation });
    expect(await verifyPrivilege(Privilege.APP_OWNER, outside, { appName: APP })).to.equal(false);

    const undelegable = caller(delegate.address, { scope: null, delegationCredential: delegation });
    expect(await verifyPrivilege(Privilege.APP_OWNER, undelegable, { appName: APP })).to.equal(false);

    expect(await verifyPrivilege(Privilege.APP_OWNER, within, { appName: 'otherapp' })).to.equal(false);

    sessionStores.isDelegationRevoked.resolves(true);
    expect(await verifyPrivilege(Privilege.APP_OWNER, within, { appName: APP })).to.equal(false);

    sessionStores.isDelegationRevoked.resolves(false);
    registryManager.getApplicationOwner.resolves(OPERATOR);
    expect(await verifyPrivilege(Privilege.APP_OWNER, within, { appName: APP })).to.equal(false);
  });

  it('a delegate does not act on a delegation issued before the session log starts, or before it has started', async () => {
    registryManager.getApplicationOwner.resolves(owner.address);
    const within = caller(delegate.address, { scope: 'control', delegationCredential: delegation });
    sessionLog.logStart.resolves(Date.now() + 60_000);
    expect(await verifyPrivilege(Privilege.APP_OWNER, within, { appName: APP })).to.equal(false);
    sessionLog.logStart.resolves(null);
    expect(await verifyPrivilege(Privilege.APP_OWNER, within, { appName: APP })).to.equal(false);
    sessionLog.logStart.resolves(0);
    expect(await verifyPrivilege(Privilege.APP_OWNER, within, { appName: APP }), 'a canary: the same delegation once the log started before it').to.equal(true);
  });

  it('owner-or-team: the team always; an owner or delegate only on an install made for the owner', async () => {
    expect(await verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, caller(config.fluxTeamFluxID), { appName: APP })).to.equal(true);

    registryManager.getApplicationOwner.resolves(owner.address);
    const within = caller(delegate.address, { scope: 'view', delegationCredential: delegation });
    installedFor(owner.address);
    expect(await verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, caller(owner.address), { appName: APP })).to.equal(true);
    expect(await verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, within, { appName: APP })).to.equal(true);

    installedFor(OPERATOR);
    expect(await verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, caller(owner.address), { appName: APP })).to.equal(false);
    expect(await verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, within, { appName: APP })).to.equal(false);
  });

  it('verifyPrivilege takes a session caller, and still refuses any other object', async () => {
    let error;
    await verifyPrivilege(Privilege.USER, { fluxid: OPERATOR }).catch((e) => { error = e; });
    expect(error).to.be.instanceOf(TypeError);
  });

  it('authOf answers the session caller the guard attached, ahead of a zelidauth header', () => {
    const verified = caller(OPERATOR);
    expect(authOf({ sessionCaller: verified, headers: { zelidauth: 'z' } })).to.equal(verified);
    expect(authOf({ headers: { zelidauth: 'z' } })).to.equal('z');
    expect(authOf({ headers: {} })).to.equal(null);
  });
});
