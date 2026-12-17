// weight: heavy

/*
 * A save a cut-off primary made before it fenced itself never reaches the copy
 * that took its place.
 *
 * B, the primary, is cut off. Before its peer set has collapsed it saves, and its
 * syncthing scans the save into the folder's sync records. B then fences, A waits
 * it out and takes over. Once the link is back B is released: A runs the app, so B
 * drops its folder, sync records and all, and takes it back receiving A's copy. A
 * folder only made receive-only would keep the scanned save in its records, and the
 * save would reach A as newer than A's own.
 */
import {
  describe, it, before,
} from 'mocha';
import { expect } from 'chai';
import { execInContainer } from '../framework/container.js';
import { clearMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { getFolderConfig, readPath, scanFolder } from '../framework/syncthing-real.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { placeSilentPrimaryApp, A, B, C } from '../framework/silent-primary.js';
import { cutOff, reconnect } from '../framework/cutoff.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const TAKEOVER_MS = 4 * 60 * 1000;

describe('a save a cut-off primary made before it fenced never reaches the new primary', function () {
  let fleet;
  dumpLogsOnFailure(() => fleet?.env);
  const appName = `e2eearly${Date.now()}`;
  const folder = `flux${appName}_${appName}`;
  const beforeFence = `/mnt/appdata/flux-apps/${folder}/appdata/before-fence`;
  const client = (i) => fleet.env.clients[i];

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

  it('saves and scans before it fences, and the standby takes over', async function () {
    this.timeout(TAKEOVER_MS + 300000);
    const primaryFrom = client(B).getLastEventId();
    const standbyFrom = client(A).getLastEventId();

    await cutOff(fleet.env, B, [A, C], { resetOn: [A] });
    const wrote = await execInContainer(client(B).container, `echo early > ${beforeFence}`);
    expect(wrote.exitCode, wrote.output).to.equal(0);
    await scanFolder(client(B), folder);
    expect(client(B).getEventBuffer().some((e) => e.id > primaryFrom && e.event === 'fence:applied'), 'fenced before the save was scanned')
      .to.equal(false);
    await clearMaster(appName);

    await waitFor(async () => !(await fleet.isUp(B)), { timeout: 120000, interval: 2000, label: 'the cut-off primary stopped' });
    await client(A).waitForEvent('primaryRole:changed', (d) => d.identifier === fleet.identifier && d.to === 'promoting', TAKEOVER_MS, { afterId: standbyFrom });
    await waitForUp(client(A), appName, 'the standby runs the app', { timeout: TAKEOVER_MS, interval: 3000 });
  });

  it('drops its folder once the link is back, and its save never reaches the new primary', async function () {
    this.timeout(400000);
    const primaryFrom = client(B).getLastEventId();

    await reconnect(fleet.env, B, [A, C]);

    const released = await client(B).waitForEvent('fence:released', (d) => d.appName === appName, 240000, { afterId: primaryFrom });
    expect(released.data.outcome).to.equal('discarded');
    expect(client(B).getEventBuffer().some((e) => e.id > primaryFrom && e.event === 'copy:reset' && e.data?.appName === appName), 'the folder dropped')
      .to.equal(true);
    await waitFor(async () => (await getFolderConfig(client(B), folder))?.type === 'receiveonly', {
      timeout: 120000, interval: 2000, label: 'the old primary\'s folder back, receiving',
    });
    await waitFor(async () => (await readPath(client(B), beforeFence)) === null, {
      timeout: 180000, interval: 3000, label: 'the old primary\'s own save reverted',
    });
    expect(await readPath(client(A), beforeFence), 'the save made before the fence on the new primary').to.equal(null);
    expect(await fleet.isUp(A), 'the new primary running').to.equal(true);
  });
});
