// weight: heavy

/*
 * A g: app's primary cut off briefly keeps the app and what it wrote while cut off.
 *
 * B, the primary, loses every fleet node and fences itself. The cut drops packets
 * silently, so A's syncthing still holds its connection to B and A starts nothing.
 * Once the link is back no other holder runs the app: B's folder is unpaused as it
 * was, FDM still names B, and B runs the app again with the save it made while
 * fenced, which then reaches A.
 */
import {
  describe, it, before,
} from 'mocha';
import { expect } from 'chai';
import { execInContainer } from '../framework/container.js';
import { resetFdm } from '../framework/fdm-control.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { getFolderConfig, readPath } from '../framework/syncthing-real.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { placeSilentPrimaryApp, A, B, C } from '../framework/silent-primary.js';
import { cutOff, reconnect } from '../framework/cutoff.js';
import { afterTeardown } from '../framework/teardown-hook.js';

describe('a primary cut off for less than its standby\'s wait keeps the app', function () {
  let fleet;
  dumpLogsOnFailure(() => fleet?.env);
  const appName = `e2eblip${Date.now()}`;
  const folder = `flux${appName}_${appName}`;
  const whileCut = `/mnt/appdata/flux-apps/${folder}/appdata/while-cut`;
  const client = (i) => fleet.env.clients[i];
  let standbyFrom;

  before(async function () {
    this.timeout(900000);
    fleet = await placeSilentPrimaryApp({ hookCtx: this, appName, sigtermExpiryS: 30 });
    await waitFor(async () => {
      const [out, inc] = await Promise.all([client(B).getPeers(), client(B).getIncomingPeers()]);
      return new Set([...(out.data || []), ...(inc.data || [])]).size >= 2;
    }, { timeout: 120000, interval: 2000, label: 'the primary peered with both other nodes' });
  });

  afterTeardown(async function () {
    fleet?.stop();
    await resetFdm().catch(() => {});
    await fleet?.env.teardown();
  });

  it('fences itself, and the standby starts nothing', async function () {
    this.timeout(300000);
    const primaryFrom = client(B).getLastEventId();
    standbyFrom = client(A).getLastEventId();
    const judgedBefore = await client(A).getDecisionCount('masterSlave:decision', fleet.identifier, 'evaluated');

    await cutOff(fleet.env, B, [A, C]);

    await waitFor(async () => !(await fleet.isUp(B)), { timeout: 120000, interval: 2000, label: 'the cut-off primary stopped' });
    expect(client(B).getEventBuffer().some((e) => e.id > primaryFrom && e.event === 'fence:applied' && e.data?.appName === appName), 'the fence').to.equal(true);
    const wrote = await execInContainer(client(B).container, `echo kept > ${whileCut}`);
    expect(wrote.exitCode, wrote.output).to.equal(0);

    // The standby judged the app on several passes while B was fenced.
    await waitFor(async () => await client(A).getDecisionCount('masterSlave:decision', fleet.identifier, 'evaluated') >= judgedBefore + 3, {
      timeout: 180000, interval: 2000, label: 'the standby judging the app while the primary is fenced',
    });
    const promoted = client(A).getEventBuffer().filter((e) => e.id > standbyFrom && e.event === 'primaryRole:changed'
      && e.data?.identifier === fleet.identifier && e.data?.to === 'promoting');
    expect(promoted, 'the standby starting while the primary is fenced').to.deep.equal([]);
  });

  it('unpauses as it was, runs the app again and keeps what it wrote once the link is back', async function () {
    this.timeout(400000);
    const primaryFrom = client(B).getLastEventId();

    await reconnect(fleet.env, B, [A, C]);

    const released = await client(B).waitForEvent('fence:released', (d) => d.appName === appName, 240000, { afterId: primaryFrom });
    expect(released.data.outcome).to.equal('kept');
    expect(await dbClient(B + 1).fenced(appName)).to.equal(null);
    await waitForUp(client(B), appName, 'the primary runs the app again', { timeout: 240000, interval: 3000 });
    expect(await getFolderConfig(client(B), folder)).to.deep.include({ paused: false, type: 'sendreceive' });
    expect(await readPath(client(B), whileCut)).to.equal('kept\n');
    await waitFor(async () => (await readPath(client(A), whileCut)) === 'kept\n', {
      timeout: 180000, interval: 3000, label: 'the save made while fenced reaching the standby',
    });
    expect(fleet.twoRan, 'moments when more than one node ran the component').to.deep.equal([]);
  });
});
