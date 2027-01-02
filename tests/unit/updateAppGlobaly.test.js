const { expect } = require('chai');
const { requestWithBody } = require('./requestTestHelper');
const sinon = require('sinon');
const config = require('config');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const daemonServiceMiscRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiscRpcs');
const appValidator = require('../../ZelBack/src/services/appRequirements/appValidator');
const messageVerifier = require('../../ZelBack/src/services/appMessaging/messageVerifier');
const advancedWorkflows = require('../../ZelBack/src/services/appLifecycle/advancedWorkflows');
const { requireMongo, releaseMongo } = require('./dbTestHelper');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const { peerManager } = require('../../ZelBack/src/services/utils/peerState');
const admissionQuorum = require('../../ZelBack/src/services/appMessaging/admissionQuorum');
const unpaidAdmission = require('../../ZelBack/src/services/appMessaging/unpaidAdmission');

// The submission path up to the owner's signature: which app an update is judged against, and
// whose signature it needs.
describe('updateAppGlobaly tests', () => {
  before(requireMongo);

  const owner = '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC';
  const otherOwner = '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W';
  const name = 'SubmitApp';
  const spec = {
    version: 1,
    name,
    description: 'submission test',
    owner,
    repotag: 'test/image:latest',
    port: 30001,
    containerPort: 7396,
    enviromentParameters: [],
    commands: [],
    containerData: '/data',
    cpu: 0.5,
    ram: 500,
    hdd: 5,
    tiered: false,
  };
  let database;
  let signatureCheck;

  const submit = () => advancedWorkflows.updateAppGlobaly({
    appSpecification: spec, timestamp: Date.now(), signature: 'sig', type: 'fluxappupdate', version: 1,
  });
  // the submission is judged up to the signature check, which ends it here
  const submitToSignatureCheck = async () => {
    await submit().then(
      () => expect.fail('should have stopped at the signature check'),
      (error) => expect(error.message).to.equal('signature checked'),
    );
    return signatureCheck.firstCall.args;
  };

  beforeEach(async () => {
    await dbHelper.initiateDB();
    database = dbHelper.databaseConnection().db(config.database.appsglobal.database);
    const { appsMessages, appsInformation } = config.database.appsglobal.collections;
    await database.collection(appsMessages).deleteMany({ 'appSpecifications.name': name });
    await database.collection(appsInformation).deleteMany({ name });
    // registered at 3003000 for 1000 blocks: alive until 3004000
    await database.collection(appsMessages).insertOne({
      type: 'fluxappregister', hash: 'reg', height: 3003000, timestamp: 1, appSpecifications: { ...spec, expire: 1000 },
    });
    sinon.stub(appValidator, 'verifyAppSpecifications').resolves();
    signatureCheck = sinon.stub(messageVerifier, 'verifyAppMessageUpdateSignature').rejects(new Error('signature checked'));
  });

  afterEach(() => {
    sinon.restore();
  });

  it('should judge an update of a live app against the app', async () => {
    sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ data: { synced: true, height: 3003100 } });
    await database.collection(config.database.appsglobal.collections.appsInformation).insertOne({
      ...spec, expire: 1000, height: 3003000, hash: 'reg',
    });

    const [, , , , , appOwner, , previousSpec] = await submitToSignatureCheck();

    expect(appOwner).to.equal(owner);
    expect(previousSpec.name).to.equal(name);
  });

  it('should admit an update as its owner signed it, with the client tag and nothing else', async () => {
    const tag = { clientTag: 'a'.repeat(64), clientTagHeight: 3003000 };
    sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ data: { synced: true, height: 3003100 } });
    signatureCheck.resolves();
    sinon.stub(admissionQuorum, 'alreadyAdmitted').resolves(false);
    sinon.stub(unpaidAdmission, 'tagSubmission').resolves(tag);
    const admit = sinon.stub(admissionQuorum, 'admit').resolves();

    const hash = await submit();

    const [admitted] = admit.firstCall.args;
    expect(admitted).to.have.all.keys('type', 'version', 'appSpecifications', 'hash', 'timestamp', 'signature', 'clientTag', 'clientTagHeight');
    expect(admitted).to.include({ type: 'fluxappupdate', version: 1, hash, signature: 'sig', ...tag });
  });

  it('should take a renewal of an app that has expired and been removed here', async () => {
    sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ data: { synced: true, height: 3010000 } });

    const [, , , , , appOwner, , previousSpec] = await submitToSignatureCheck();

    expect(appOwner).to.equal(owner);
    expect(previousSpec.name).to.equal(name);
  });

  it('should need the new owner\'s signature once someone else has registered the name', async () => {
    sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ data: { synced: true, height: 3010000 } });
    await database.collection(config.database.appsglobal.collections.appsMessages).insertOne({
      type: 'fluxappregister', hash: 'taken', height: 3005000, timestamp: 2, appSpecifications: { ...spec, owner: otherOwner, expire: 88000 },
    });

    const [, , , , , appOwner] = await submitToSignatureCheck();

    expect(appOwner).to.equal(otherOwner);
  });

  it('should refuse an update of a name that was never registered', async () => {
    sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ data: { synced: true, height: 3003100 } });
    await database.collection(config.database.appsglobal.collections.appsMessages).deleteMany({ 'appSpecifications.name': name });

    await submit().then(
      () => expect.fail('should have refused'),
      (error) => expect(error.message).to.include('application to update does not exist'),
    );
    expect(signatureCheck.called).to.equal(false);
  });

  [
    ['an invalid app name', { name: 'Submit-App!' }, 'Invalid app name or owner'],
    ['an invalid owner', { owner: 'my-owner' }, 'Invalid app name or owner'],
    ['a plain compose', { compose: [{ name: 'web' }] }, 'An enterprise app carries its compose and contacts encrypted in enterprise, and nothing in plain'],
  ].forEach(([description, change, refusal]) => {
    it(`should refuse an enterprise update with ${description} before reading the spec`, async () => {
      sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ data: { synced: true, height: 3003100 } });

      await advancedWorkflows.updateAppGlobaly({
        appSpecification: {
          ...spec, version: 8, enterprise: 'blob', ...change,
        },
        timestamp: Date.now(),
        signature: 'sig',
        type: 'fluxappupdate',
        version: 1,
      }).then(
        () => expect.fail('should have refused'),
        (error) => expect(error.message).to.equal(refusal),
      );
      sinon.assert.notCalled(appValidator.verifyAppSpecifications);
      expect(signatureCheck.called).to.equal(false);
    });
  });

  [
    ['compose', { compose: [{ name: 'web', repotag: 'nginx:latest' }] }],
    ['contacts', { contacts: ['owner@example.com'] }],
  ].forEach(([field, change]) => {
    it(`should refuse an enterprise update carrying ${field} in plain before decrypting it`, async () => {
      sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ data: { synced: true, height: 3003100 } });

      await advancedWorkflows.updateAppGlobaly({
        appSpecification: {
          ...spec, version: 8, enterprise: 'blob', compose: [], contacts: [], ...change,
        },
        timestamp: Date.now(),
        signature: 'sig',
        type: 'fluxappupdate',
        version: 1,
      }).then(
        () => expect.fail('should have refused'),
        (error) => expect(error.message).to.equal('An enterprise app carries its compose and contacts encrypted in enterprise, and nothing in plain'),
      );
      sinon.assert.notCalled(appValidator.verifyAppSpecifications);
      expect(signatureCheck.called).to.equal(false);
    });
  });

  it('should take an enterprise update with empty compose and contacts on to decryption', async () => {
    sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ data: { synced: true, height: 3003100 } });

    // Off ArcaneOS the decrypt refuses, which shows the spec reached it.
    await advancedWorkflows.updateAppGlobaly({
      appSpecification: {
        ...spec, version: 8, enterprise: 'blob', compose: [], contacts: [],
      },
      timestamp: Date.now(),
      signature: 'sig',
      type: 'fluxappupdate',
      version: 1,
    }).then(
      () => expect.fail('should have refused'),
      (error) => expect(error.message).to.equal('Application Specifications can only be validated on a node running Arcane OS.'),
    );
  });
});

describe('updateAppGlobalyApi tests', () => {
  after(releaseMongo);

  let statusCode;
  const update = () => new Promise((resolve) => {
    statusCode = 200;
    const res = {
      json: resolve,
      status(code) { statusCode = code; return this; },
    };
    advancedWorkflows.updateAppGlobalyApi(requestWithBody({ type: 'fluxappupdate', version: 1 }), res);
  });

  beforeEach(() => {
    sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
    sinon.stub(peerManager, 'outboundCount').get(() => 100);
    sinon.stub(peerManager, 'inboundCount').get(() => 100);
    process.env.FLUXOS_PATH = '/dat/usr/lib/fluxos';
  });

  afterEach(() => {
    sinon.restore();
    delete process.env.FLUXOS_PATH;
  });

  it('should refuse at the door with 503 below the quorum of authenticated links', async () => {
    sinon.stub(peerManager, 'authenticatedIpCount').returns(2);
    const response = await update();
    expect(response.data.name).to.equal('AdmissionUnavailable');
    expect(statusCode).to.equal(503);
  });

  it('should refuse at the door with 501, whatever its links, on a node that is not ArcaneOS', async () => {
    delete process.env.FLUXOS_PATH;
    sinon.stub(peerManager, 'authenticatedIpCount').returns(3);
    const response = await update();
    expect(response.data.name).to.equal('AdmissionNotSupported');
    expect(statusCode).to.equal(501);
  });
});
