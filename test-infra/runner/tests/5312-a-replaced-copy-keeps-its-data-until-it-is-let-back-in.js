// weight: heavy

/*
 * A replaced copy keeps its data until it is let back in: when the primary that
 * left it outside is lost before admitting it, the app comes back on that copy.
 *
 * The app has two holders: B the primary, A its standby. B freezes whole and A's
 * connections to it are reset; A waits out the fence, opens a generation without
 * B and starts. B wakes still running the app, its fence held before it does
 * anything, as a fence that has not landed yet. A hands B its generation, which
 * leaves B out; B stops, and is ready to be admitted with its copy kept. A is
 * held before it admits B, and then lost whole: its FluxOS, the app and its
 * syncthing. B, outside a generation no member of which answers, takes the app
 * over on the copy it kept, the data on it.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { execInContainer, crashFluxos } from '../framework/container.js';
import { clearMaster, resetFdm } from '../framework/fdm-control.js';
import { readPath, stopDaemon } from '../framework/syncthing-real.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { placeSilentPrimaryApp, A, B } from '../framework/silent-primary.js';
import { freeze, wake, resetConnections } from '../framework/cutoff.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const TAKEOVER_MS = 4 * 60 * 1000;
const BEFORE_ADMIT = 'generation:beforeAdmit';
const BEFORE_FENCE = 'fence:beforeApply';

describe('a replaced copy keeps its data until it is let back in', function () {
  let fleet;
  dumpLogsOnFailure(() => fleet?.env);
  const appName = `e2ekept${Date.now()}`;
  const folder = `flux${appName}_${appName}`;
  const seed = `/mnt/appdata/flux-apps/${folder}/appdata/seed-data`;
  const client = (i) => fleet.env.clients[i];
  const event = (i, name, from, match = () => true) => client(i).getEventBuffer()
    .find((e) => e.id > from && e.event === name && e.data?.appName === appName && match(e.data));
  let frozen = false;

  before(async function () {
    this.timeout(900000);
    fleet = await placeSilentPrimaryApp({ hookCtx: this, appName, sigtermExpiryS: 30 });
  });

  afterTeardown(async function () {
    if (frozen) await wake(fleet.env, B).catch(() => {});
    await client(A)?.releaseAllCheckpoints().catch(() => {});
    await client(B)?.releaseAllCheckpoints().catch(() => {});
    fleet?.stop();
    await resetFdm().catch(() => {});
    await fleet?.env.teardown();
  });

  it('takes the app over on the copy it kept when the primary that left it outside is lost before admitting it', async function () {
    this.timeout(2 * TAKEOVER_MS + 300000);
    const standbyFrom = client(A).getLastEventId();
    expect(await readPath(client(B), seed), 'fixture: the primary holds the app\'s data').to.not.equal(null);
    await client(B).holdCheckpoint(BEFORE_FENCE, appName);
    await client(A).holdCheckpoint(BEFORE_ADMIT, appName);

    await freeze(fleet.env, B);
    frozen = true;
    await resetConnections(fleet.env, B, [A]);
    await clearMaster(appName);
    await waitForUp(client(A), appName, 'the standby runs the app', { timeout: TAKEOVER_MS, interval: 3000 });
    expect(event(A, 'generation:started', standbyFrom), 'the standby started on a generation of its own').to.not.equal(undefined);

    const oldFrom = client(B).getLastEventId();
    await wake(fleet.env, B);
    frozen = false;
    await client(B).waitForEvent('copy:ready', (d) => d.appName === appName, 300000, { afterId: oldFrom });
    await client(A).waitForEvent('checkpoint:held', (d) => d.name === BEFORE_ADMIT && d.key === appName, 180000, { afterId: standbyFrom });
    expect(await fleet.isUp(B), 'the replaced primary runs the app outside the generation').to.equal(false);
    expect(event(B, 'copy:reset', oldFrom), 'the replaced copy emptied before it was admitted').to.equal(undefined);
    expect(await readPath(client(B), seed), 'the replaced copy\'s data, kept').to.not.equal(null);

    // The new primary is lost before it admits the replaced copy.
    await crashFluxos(client(A).container, { hold: true });
    await execInContainer(client(A).container, `docker kill ${folder}`);
    await stopDaemon(client(A));

    const takeFrom = client(B).getLastEventId();
    await waitFor(async () => fleet.isUp(B), {
      timeout: 2 * TAKEOVER_MS, interval: 3000, label: 'the replaced copy runs the app again',
    });
    expect(event(B, 'generation:opened', takeFrom), 'a take-over from outside its generation').to.not.equal(undefined);
    expect(event(B, 'copy:reset', oldFrom), 'the copy emptied before it took the app over').to.equal(undefined);
    expect(await readPath(client(B), seed), 'the app\'s data on the copy that took it over').to.not.equal(null);
  });
});
