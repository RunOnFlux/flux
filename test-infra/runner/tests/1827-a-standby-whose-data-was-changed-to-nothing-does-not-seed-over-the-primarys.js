// weight: heavy
/*
 * A standby elected to seed, whose volume no longer holds a file with bytes while
 * the cluster's index still does, does not come to send: what it holds would
 * replace the primary's data on every other holder.
 *
 * Three single-writer apps, each with data the primary wrote and the standby holds.
 * The primary's machine dies. With the standby's FluxOS down, as root on the node
 * (no FluxOS operation writes a standby's volume), each app's data is changed to
 * nothing in one way:
 *   - every file of `appdata` replaced by a directory of its name;
 *   - every file of `appdata` replaced by a symlink of its name;
 *   - the app's only data, its file mount, emptied under both of its names.
 * In each, the standby's own index then holds no file bytes, records no deletion
 * and needs nothing: one change figure alone, a different one in each app, says the
 * copy is not the cluster's. FDM then names the standby and its FluxOS starts. With
 * no holder serving the folder, the standby is elected to seed it, and a seed's own
 * changes are what it seeds: nothing reverts them first. Its folder must stay
 * receiving. Then the primary's syncthing comes back without its FluxOS: the data is
 * listed again, and nobody on the primary says what its volume holds, so the standby
 * stays as it is. Then the primary's FluxOS starts and answers: the standby's changes
 * are reverted to the primary's copy, and it takes the apps over with the data whole
 * on both.
 *
 * A standby already judged whole is not judged again when it is elected, so the
 * change is made before its FluxOS starts.
 *
 * A file emptied below `appdata` is not a row: an empty file there counts as data on
 * the disk, here and on the release.
 *
 * A = the standby, B = the primary, C = holds nothing.
 */
import { describe, it, before } from 'mocha';
import { crashFluxos, releaseFluxos, stopAppContainer } from '../framework/container.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor } from '../framework/wait.js';
import { getConnectedDevices, getDeviceId, stopDaemon } from '../framework/syncthing-real.js';
import {
  standbyChangedToNothing, A, B, SYNC_MS,
} from '../framework/standby-changed-to-nothing.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// A machine that dies closes none of its connections, so the standby's syncthing
// holds them until its own receive timeout (5 min).
const DISCONNECT_MS = 10 * 60 * 1000;

describe('a standby whose data was changed to nothing does not seed over the primary\'s', function () {
  let env;
  let startedAt;
  dumpLogsOnFailure(() => env);
  const fleet = standbyChangedToNothing(() => env);
  const client = (i) => env.clients[i];

  before(async function () {
    this.timeout(1500000 + DISCONNECT_MS);
    env = await fleet.boot(this);

    // The primary's machine dies.
    const primaryDevice = await getDeviceId(client(B));
    await crashFluxos(client(B).container, { hold: true });
    await Promise.all(fleet.apps.map((app) => stopAppContainer(client(B).container, app.name, app.name)));
    await stopDaemon(client(B));
    await waitFor(async () => !(await getConnectedDevices(client(A))).includes(primaryDevice), {
      timeout: DISCONNECT_MS, interval: 5000, label: 'the standby\'s syncthing loses the primary',
    });

    // The standby's data changes while its FluxOS is down, and FDM names it meanwhile.
    await crashFluxos(client(A).container, { hold: true });
    // eslint-disable-next-line no-restricted-syntax
    for (const app of fleet.apps) {
      /* eslint-disable no-await-in-loop */
      await fleet.changeOnStandby(app);
      await electMaster(app.name, client(A).ip);
      /* eslint-enable no-await-in-loop */
    }
    startedAt = client(A).getLastEventId();
    await releaseFluxos(client(A).container);
  });

  afterTeardown(async function () {
    if (env) await releaseFluxos(client(B).container).catch(() => {});
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  fleet.apps.forEach((app) => {
    it(`stays receiving when elected to seed: ${app.figure} alone says the copy is not the cluster's`, async function () {
      this.timeout(2 * SYNC_MS);
      await fleet.expectStaysReceiving(app, fleet.seedRefusals, startedAt);
    });
  });

  it('stays as it is while the primary\'s syncthing is back and its FluxOS is not', async function () {
    this.timeout(4 * SYNC_MS);
    await fleet.expectStaysHeldWhileThePrimarysFluxosIsDown(startedAt);
  });

  it('takes the primary\'s copy in place of its own once the primary\'s FluxOS answers, and takes the apps over with it', async function () {
    this.timeout(8 * SYNC_MS);
    await fleet.expectHealsOnceThePrimaryAnswersAndTakesOver();
  });
});
