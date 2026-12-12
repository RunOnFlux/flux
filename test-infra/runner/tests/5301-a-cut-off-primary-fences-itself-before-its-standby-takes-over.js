// weight: heavy

/*
 * A g: app's primary cut off from the network stops itself before its standby
 * may take its place, and two copies never run.
 *
 * B, the primary, loses every fleet node at once. Its FluxOS peers time out
 * together, and on that edge it pauses its folder, records the fence and stops
 * the component. A, the standby, sees the primary's syncthing connection gone
 * at once (the cut resets it), and still waits twice the time a node takes to
 * lose its peer set before it starts. A save B makes after it fenced stays on B.
 *
 * Once the link is back, another holder runs the app, so B's folder receives
 * A's copy and drops its own.
 */
import {
  describe, it, before,
} from 'mocha';
import { expect } from 'chai';
import { execInContainer } from '../framework/container.js';
import { clearMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { getFolderConfig, readPath } from '../framework/syncthing-real.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { placeSilentPrimaryApp, A, B, C } from '../framework/silent-primary.js';
import { cutOff, reconnect } from '../framework/cutoff.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const TAKEOVER_MS = 4 * 60 * 1000;

describe('a cut-off primary fences itself before its standby takes over', function () {
  let fleet;
  dumpLogsOnFailure(() => fleet?.env);
  const appName = `e2ecut${Date.now()}`;
  const folder = `flux${appName}_${appName}`;
  const afterCut = `/mnt/appdata/flux-apps/${folder}/appdata/after-cut`;
  const client = (i) => fleet.env.clients[i];

  before(async function () {
    this.timeout(900000);
    fleet = await placeSilentPrimaryApp({ hookCtx: this, appName, sigtermExpiryS: 30 });
    // The edge is a fall from appSyncPeerThreshold (2 here): the primary holds both other nodes.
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

  it('pauses its folder, records the fence and stops, and the standby starts only after the wait', async function () {
    this.timeout(TAKEOVER_MS + 300000);
    const primaryFrom = client(B).getLastEventId();
    const standbyFrom = client(A).getLastEventId();
    const waitedBefore = await client(A).getDecisionCount('masterSlave:decision', fleet.identifier, 'awaitingFence');

    await cutOff(fleet.env, B, [A, C], { resetOn: [A] });
    // FDM no longer finds the primary, and names none.
    await clearMaster(appName);

    await waitFor(async () => !(await fleet.isUp(B)), { timeout: 120000, interval: 2000, label: 'the cut-off primary stopped' });
    const applied = client(B).getEventBuffer().find((e) => e.id > primaryFrom && e.event === 'fence:applied' && e.data?.appName === appName);
    expect(applied?.data).to.deep.include({ identifiers: [fleet.identifier], unpaused: [], marked: true });
    expect(await getFolderConfig(client(B), folder)).to.deep.include({ paused: true, type: 'sendreceive' });
    expect(await dbClient(B + 1).fenced(appName), 'the fence on record').to.not.equal(null);

    // A save the fenced primary makes reaches no one.
    const wrote = await execInContainer(client(B).container, `echo cut > ${afterCut}`);
    expect(wrote.exitCode, wrote.output).to.equal(0);

    await client(A).waitForEvent('primaryRole:changed', (d) => d.identifier === fleet.identifier && d.to === 'promoting', TAKEOVER_MS, { afterId: standbyFrom });
    expect(await client(A).getDecisionCount('masterSlave:decision', fleet.identifier, 'awaitingFence'), 'the standby waiting out the fence first')
      .to.be.above(waitedBefore);
    await waitForUp(client(A), appName, 'the standby runs the app', { timeout: TAKEOVER_MS, interval: 3000 });
    expect(fleet.twoRan, 'moments when more than one node ran the component').to.deep.equal([]);
    expect(await readPath(client(A), afterCut), 'the fenced primary\'s save on the standby').to.equal(null);
  });

  it('takes the new primary\'s copy and drops its own once the link is back', async function () {
    this.timeout(300000);
    const primaryFrom = client(B).getLastEventId();

    await reconnect(fleet.env, B, [A, C]);

    const released = await client(B).waitForEvent('fence:released', (d) => d.appName === appName, 240000, { afterId: primaryFrom });
    expect(released.data.outcome).to.equal('discarded');
    expect(await dbClient(B + 1).fenced(appName)).to.equal(null);
    await waitFor(async () => {
      const config = await getFolderConfig(client(B), folder);
      return config.type === 'receiveonly' && config.paused === false;
    }, { timeout: 60000, interval: 2000, label: 'the old primary\'s folder receiving' });
    await waitFor(async () => (await readPath(client(B), afterCut)) === null, {
      timeout: 180000, interval: 3000, label: 'the old primary\'s own save reverted',
    });
    expect(await readPath(client(A), afterCut), 'the old primary\'s save on the new primary').to.equal(null);
    expect(await fleet.isUp(B), 'the old primary running').to.equal(false);
    expect(await fleet.isUp(A), 'the new primary running').to.equal(true);
    expect(fleet.twoRan, 'moments when more than one node ran the component').to.deep.equal([]);
  });
});
