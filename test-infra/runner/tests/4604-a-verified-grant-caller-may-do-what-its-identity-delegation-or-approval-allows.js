/*
 * A grant says who the caller is; what they may then do is the route's: an app's owner
 * acts on their app and nobody else does, the flux team reads without an approval and
 * changes a node only with a wallet-signed approval naming that request and that node,
 * used once there; a delegate acts within the scopes and the app its delegation names,
 * until it is revoked on every node; an upload is stored only if its body is the one
 * its request signed; and a download a browser opens as a link carries its grant in
 * the URL, once, on download routes only.
 *
 * The app is installed on A and B, so each refusal on either comes from the caller and
 * not from an app the node does not hold. The owner route is GET /apps/componentstates
 * (view scope), the control route GET /apps/appstop (control scope, refused before it
 * acts), the team change GET /apps/checkhashes, which only queues a hash check. Node C
 * holds no app and is named by no approval. A file job a grant caller starts is theirs:
 * another owner reading it is told it does not exist. A global command an owner's grant
 * sends to A stops the app on A and is sent nowhere else. A grant caller's Flux ID is the
 * one whose logins the session routes list and end: a Flux ID signs in twice on C by
 * wallet, and its grant lists both logins and ends them. The access log, which is the subject of
 * one case and so read for it, records a signed download's path and none of its grant. A command
 * inside an app is its owner's to run, never the flux team's, approval or not.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { execInContainer } from '../framework/container.js';
import { volumeRoot } from '../framework/volume-fixture.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { assertNoEvent, waitFor } from '../framework/wait.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { controlFetch } from '../framework/control-fetch.js';
import { appOwnerKey, fluxTeamKey, otherOwnerKeys } from '../framework/keys.js';
import { authenticate } from '../auth.js';
import {
  multipartBody, postRevocation, resend, sessionFor, sessionGrantsConfig, startSessionLog,
} from '../framework/session-grants.js';

const UNAUTHORISED = 'Unauthorized. Access denied.';
const HASH_CHECK = '/apps/checkhashes';
const HASH_CHECK_QUEUED = 'Sync on missing application messages queued';

// Never index 0 (every backward arc wraps onto it).
const A = 1;
const B = 2;
const C = 3;

const messageOf = (res) => res.data?.data?.message;

describe('what a verified grant caller may do', function () {
  let env;
  let owner;
  let stranger;
  let team;
  let delegate;
  let viewOnly;
  const grants = sessionGrantsConfig();
  const appName = `e2egrant${Date.now()}`;
  const fileContent = `a file in ${appName}`;
  const statesPath = `/apps/componentstates/${appName}`;
  dumpLogsOnFailure(() => env);

  const get = (s, index, path, opts) => s.request(env.clients[index], 'GET', path, opts);
  const authorisedOnStates = (res) => res.status === 200 && res.data?.status === 'success';

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({ hookCtx: this, nodes: 4, configOverrides: grants });
    await bootAndPeer(env);
    const app = await buildSeedableApp({ name: appName, env, instances: 2 });
    await installOnNodes(env, app, [A, B]);
    const write = await execInContainer(env.clients[A].container,
      `mkdir -p ${volumeRoot(appName)}/appdata && printf '%s' '${fileContent}' > ${volumeRoot(appName)}/appdata/grant.txt`
      + ` && printf job > ${volumeRoot(appName)}/appdata/job.txt`);
    expect(write.exitCode, write.output).to.equal(0);
    await startSessionLog(env.clients, grants);

    owner = sessionFor(appOwnerKey());
    stranger = sessionFor(otherOwnerKeys()[0]);
    team = sessionFor(fluxTeamKey());
    delegate = sessionFor(otherOwnerKeys()[1]);
    viewOnly = owner.delegation({ to: delegate.fluxid, app: appName, scopes: ['view'] });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  describe('an app\'s owner', function () {
    it('is admitted to run a command inside their app', async function () {
      this.timeout(30000);
      const res = await owner.request(env.clients[A], 'POST', '/apps/appexec', { body: { appname: appName, cmd: ['true'] } });
      expect(messageOf(res), JSON.stringify(res.data)).to.not.equal(UNAUTHORISED);
    });

    it('reads their app', async function () {
      this.timeout(30000);
      const res = await get(owner, A, statesPath);
      expect(authorisedOnStates(res), JSON.stringify(res.data)).to.equal(true);
    });

    it('is the only identity that does: another owner\'s grant is refused', async function () {
      this.timeout(30000);
      const res = await get(stranger, A, statesPath);
      expect(res.status).to.equal(200);
      expect(messageOf(res)).to.equal(UNAUTHORISED);
    });

    it('owns the file job they start, which another owner cannot read', async function () {
      this.timeout(60000);
      const started = await owner.request(env.clients[A], 'POST', '/apps/moveobject', {
        body: {
          appname: appName, component: appName, source: 'appdata/job.txt', destination: 'appdata/job-moved.txt',
        },
      });
      expect([200, 202], JSON.stringify(started.data)).to.include(started.status);
      const { jobId } = started.data.data;
      expect(jobId, JSON.stringify(started.data)).to.be.a('string');
      const mine = await get(owner, A, `/apps/operations/${jobId}`);
      expect(mine.status, JSON.stringify(mine.data)).to.equal(200);
      expect(mine.data.data.jobId).to.equal(jobId);
      const theirs = await get(stranger, A, `/apps/operations/${jobId}`);
      expect(theirs.status).to.equal(404);
      expect(messageOf(theirs)).to.equal('Operation not found');
      // The app runs one file operation at a time; later tests start their own.
      await waitFor(async () => (await get(owner, A, `/apps/operations/${jobId}`)).data?.data?.status !== 'Running', {
        timeout: 30000, interval: 1000, label: 'the move finished',
      });
    });

    it('cannot make a team change', async function () {
      this.timeout(30000);
      const res = await get(owner, A, HASH_CHECK);
      expect(res.status).to.equal(200);
      expect(messageOf(res)).to.equal(UNAUTHORISED);
    });

    // Its grant is signed for one node, so a global command runs there and is sent to
    // no other node holding the app; its client signs one request per node.
    it('runs a global command on the node it signed for, and on no other', async function () {
      this.timeout(180000);
      const identifier = `${appName}_${appName}`;
      const stoppedHere = (d) => d.identifier === identifier && d.action === 'stopped';
      const markA = env.clients[A].getLastEventId();
      const markB = env.clients[B].getLastEventId();

      const res = await get(owner, A, `/apps/appstop/${appName}/true`);
      expect(res.status, JSON.stringify(res.data)).to.equal(200);

      await env.clients[A].waitForEvent('reconciler:actuated', stoppedHere, 60000, { afterId: markA });
      await assertNoEvent(env.clients[B], 'reconciler:actuated', stoppedHere, 20000, { afterId: markB });

      const markStart = env.clients[A].getLastEventId();
      await get(owner, A, `/apps/appstart/${appName}`);
      await env.clients[A].waitForEvent('reconciler:actuated',
        (d) => d.identifier === identifier && d.action === 'started', 60000, { afterId: markStart });
    });
  });

  describe('the flux team', function () {
    let approvalOn;

    it('is refused a command inside an app, even with an approval', async function () {
      this.timeout(30000);
      const body = { appname: appName, cmd: ['true'] };
      const approved = team.approval({
        method: 'POST', path: '/apps/appexec', body, nodes: [env.clients[A]],
      });
      const res = await team.request(env.clients[A], 'POST', '/apps/appexec', { body, approval: approved(env.clients[A]) });
      expect(messageOf(res)).to.equal(UNAUTHORISED);
    });

    it('reads an app without an approval', async function () {
      this.timeout(30000);
      const res = await get(team, A, statesPath);
      expect(authorisedOnStates(res), JSON.stringify(res.data)).to.equal(true);
    });

    it('is refused a change that carries no approval', async function () {
      this.timeout(30000);
      const res = await get(team, A, HASH_CHECK);
      expect(res.status).to.equal(403);
      expect(messageOf(res)).to.equal('a team change needs a wallet-signed approval');
    });

    it('makes a change on each node its approval names', async function () {
      this.timeout(30000);
      approvalOn = team.approval({ method: 'GET', path: HASH_CHECK, nodes: [env.clients[A], env.clients[B]] });
      for (const index of [A, B]) {
        // eslint-disable-next-line no-await-in-loop
        const res = await get(team, index, HASH_CHECK, { approval: approvalOn(env.clients[index]) });
        expect(res.status, `node ${index}`).to.equal(200);
        expect(messageOf(res), `node ${index}`).to.equal(HASH_CHECK_QUEUED);
      }
    });

    it('is refused the change on a node its approval does not name', async function () {
      this.timeout(30000);
      const res = await get(team, C, HASH_CHECK, { approval: approvalOn(env.clients[A]) });
      expect(res.status).to.equal(401);
      expect(messageOf(res)).to.equal('the approval does not name this node');
    });

    it('is refused a second use of an approval on a node', async function () {
      this.timeout(30000);
      const res = await get(team, A, HASH_CHECK, { approval: approvalOn(env.clients[A]) });
      expect(res.status).to.equal(403);
      expect(messageOf(res)).to.equal('This approval has already been used on this node');
    });

    it('is refused a change its approval does not name', async function () {
      this.timeout(30000);
      const other = team.approval({ method: 'GET', path: `${HASH_CHECK}?again=1`, nodes: [env.clients[A]] });
      const res = await get(team, A, HASH_CHECK, { approval: other(env.clients[A]) });
      expect(res.status).to.equal(401);
      expect(messageOf(res)).to.equal('the approval is for another request');
    });
  });

  describe('a delegate', function () {
    it('reads the app on each node that holds it, within its view scope', async function () {
      this.timeout(30000);
      for (const index of [A, B]) {
        // eslint-disable-next-line no-await-in-loop
        const res = await get(delegate, index, statesPath, { delegation: viewOnly.credential });
        expect(authorisedOnStates(res), `node ${index}: ${JSON.stringify(res.data)}`).to.equal(true);
      }
    });

    it('is refused a route outside its scopes', async function () {
      this.timeout(30000);
      const res = await get(delegate, A, `/apps/appstop/${appName}`, { delegation: viewOnly.credential });
      expect(res.status).to.equal(200);
      expect(messageOf(res)).to.equal(UNAUTHORISED);
    });

    it('is refused an app its delegation does not name', async function () {
      this.timeout(30000);
      const elsewhere = owner.delegation({ to: delegate.fluxid, app: `${appName}other`, scopes: ['view'] });
      const res = await get(delegate, A, statesPath, { delegation: elsewhere.credential });
      expect(res.status).to.equal(200);
      expect(messageOf(res)).to.equal(UNAUTHORISED);
    });

    it('is refused on every node once its delegation is revoked', async function () {
      this.timeout(60000);
      const marks = env.clients.map((c) => c.getLastEventId());
      // Read once: each read is a revocation signed when it is read.
      const { revocation } = viewOnly;
      const posted = await postRevocation(env.clients[A], revocation);
      expect(messageOf(posted)).to.equal('Revocation recorded and broadcast');
      await env.clients[B].waitForEvent(
        'session:revocationRecorded', (data) => data?.line === revocation.line, 30000, { afterId: marks[B] },
      );
      for (const index of [A, B]) {
        // eslint-disable-next-line no-await-in-loop
        const res = await get(delegate, index, statesPath, { delegation: viewOnly.credential });
        expect(messageOf(res), `node ${index}`).to.equal(UNAUTHORISED);
      }
    });
  });

  describe('an upload', function () {
    const uploadPath = () => `/ioutils/fileupload/volume/${appName}/${appName}/appdata`;
    const onNode = async (command) => execInContainer(env.clients[A].container, command);
    const signedUpload = async (files) => {
      const { bytes, contentType } = await multipartBody(files);
      return { bytes, headers: { 'Content-Type': contentType } };
    };

    it('stores the files a grant-authenticated upload signed', async function () {
      this.timeout(120000);
      const { bytes, headers } = await signedUpload({ 'kept-1.txt': 'kept one', 'kept-2.txt': 'kept two' });
      const res = await owner.request(env.clients[A], 'POST', uploadPath(), { body: bytes, headers });
      expect(res.status, JSON.stringify(res.data)).to.equal(200);
      const stored = await onNode(`cat ${volumeRoot(appName)}/appdata/kept-1.txt ${volumeRoot(appName)}/appdata/kept-2.txt`);
      expect(stored.exitCode, stored.output).to.equal(0);
      expect(stored.stdout).to.equal('kept onekept two');
    });

    it('stores nothing, anywhere on the volume, from an upload whose body is not the one it signed', async function () {
      this.timeout(120000);
      const { bytes, headers } = await signedUpload({ 'swapped-1.txt': 'genuine-1', 'swapped-2.txt': 'genuine-2' });
      const sent = await owner.prepare(env.clients[A], 'POST', uploadPath(), { body: bytes, headers });
      const tampered = new TextEncoder().encode(new TextDecoder().decode(bytes).replaceAll('genuine', 'forgery'));
      expect(tampered.length).to.equal(bytes.length);
      const res = await resend({ ...sent, init: { ...sent.init, body: tampered } });
      expect(JSON.stringify(res.data)).to.include('The upload is not the body its signature covers');
      const anywhere = await onNode(`grep -rl forgery ${volumeRoot(appName)} || true`);
      expect(anywhere.stdout.trim(), 'the tampered bytes are on the volume').to.equal('');
      const named = await onNode(`ls ${volumeRoot(appName)}/appdata/swapped-1.txt ${volumeRoot(appName)}/appdata/swapped-2.txt`);
      expect(named.exitCode, 'a file of the refused upload is at its destination').to.not.equal(0);
    });

    it('stores a legacy zelidauth upload as it arrives', async function () {
      this.timeout(120000);
      const { zelidauth } = await authenticate(env.clients[A].url, appOwnerKey());
      const res = await env.clients[A].upload(uploadPath(), { 'legacy.txt': 'legacy' }, { zelidauth });
      expect(res.status, res.body).to.equal(200);
      const stored = await onNode(`cat ${volumeRoot(appName)}/appdata/legacy.txt`);
      expect(stored.stdout).to.equal('legacy');
    });
  });

  describe('a signed download URL', function () {
    const downloadPath = () => `/apps/downloadfile/${appName}/${appName}?file=${encodeURIComponent('appdata/grant.txt')}`;

    it('downloads the file once', async function () {
      this.timeout(30000);
      const url = await owner.signedUrl(env.clients[A], downloadPath());
      const first = await controlFetch(url);
      expect(first.status).to.equal(200);
      expect(await first.text()).to.equal(fileContent);
      const again = await controlFetch(url);
      expect(again.status).to.equal(401);
      expect((await again.json()).data?.message).to.equal('This request has already been received');
    });

    it('is logged by its path, with none of its grant', async function () {
      this.timeout(30000);
      const path = `/apps/downloadfile/${appName}/${appName}`;
      const logged = env.nodeLogLines(A).filter((line) => line.includes(`GET ${path}`));
      expect(logged, 'the node logged the download').to.not.deep.equal([]);
      logged.forEach((line) => {
        expect(line).to.include(`"GET ${path} HTTP/1.1"`);
        expect(line).to.not.include('flux-grant');
        expect(line).to.not.include('flux-sig');
      });
    });

    it('is no credential on a route that takes none in its URL', async function () {
      this.timeout(30000);
      const url = await owner.signedUrl(env.clients[A], statesPath);
      const res = await controlFetch(url);
      expect(res.status).to.equal(200);
      expect((await res.json()).data?.message).to.equal(UNAUTHORISED);
    });
  });

  describe('the session routes', function () {
    let logins;

    before(async function () {
      this.timeout(120000);
      logins = [await authenticate(env.clients[C].url, otherOwnerKeys()[0]), await authenticate(env.clients[C].url, otherOwnerKeys()[0])];
      for (const login of logins) {
        // eslint-disable-next-line no-await-in-loop
        const res = await env.clients[C].request('GET', '/id/loggedsessions', { headers: { zelidauth: login.zelidauth } });
        expect(res.data?.status, 'a wallet login works before the grant ends it').to.equal('success');
      }
    });

    it('list the logins of the grant caller\'s Flux ID', async function () {
      const res = await get(stranger, C, '/id/loggedsessions');
      expect(res.data?.status).to.equal('success');
      expect(res.data.data.map((row) => row.loginPhrase)).to.include.members(logins.map((login) => login.loginPhrase));
    });

    it('tell a grant caller logging out its current session that a grant is not a login', async function () {
      const res = await get(stranger, C, '/id/logoutcurrentsession');
      expect(messageOf(res)).to.equal('A session grant is not a login: it ends at its expiry or by a revocation');
    });

    it('end every login of the grant caller\'s Flux ID', async function () {
      const res = await get(stranger, C, '/id/logoutallsessions');
      expect(res.data?.status).to.equal('success');
      const after = await get(stranger, C, '/id/loggedsessions');
      expect(after.data?.status).to.equal('success');
      const remaining = after.data.data.map((row) => row.loginPhrase);
      logins.forEach((login) => expect(remaining, 'the logins after the grant logged out all sessions').to.not.include(login.loginPhrase));
    });
  });
});
