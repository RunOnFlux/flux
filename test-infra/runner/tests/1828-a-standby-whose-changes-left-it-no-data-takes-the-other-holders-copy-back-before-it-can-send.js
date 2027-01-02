// weight: heavy
/*
 * A standby whose own changes left its volume without a file with bytes, while the
 * cluster's index still lists the data, is not found whole when FDM moves the app to
 * it: its data is held, it takes the other holder's copy back in place of its changes,
 * and until it has, its folder does not send. The holder that has the data keeps it.
 *
 * Three single-writer apps, each with data the primary wrote and the standby holds.
 * With the standby's FluxOS down, as root on the node (no FluxOS operation writes a
 * standby's volume), each app's data is changed to nothing in one way, as in 1827,
 * and one more entry of the same kind is made beside it (an empty directory, a
 * symlink, an empty file beside the file mount): a change with no history but the
 * standby's own, counted under the same figure. FDM then names the standby, the primary stops the app and stays a
 * holder, and the standby's FluxOS starts. It finds each volume mounted and looks at
 * it before anything uses it: the volume holds none of its data, so its data is held
 * before the monitor has judged the folder, as a seed or as a synced copy keeping its
 * changes. The hold's heal reverts its changes to the other holder's copy.
 *
 * A standby already judged whole is not judged again when it is elected, so the
 * change is made before its FluxOS starts.
 *
 * A = the standby, B = the primary, C = holds nothing.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { crashFluxos, releaseFluxos } from '../framework/container.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor } from '../framework/wait.js';
import {
  standbyChangedToNothing, A, B, SYNC_MS,
} from '../framework/standby-changed-to-nothing.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

describe('a standby whose changes left it no data takes the other holder\'s copy back before it can send', function () {
  let env;
  let startedAt;
  dumpLogsOnFailure(() => env);
  const fleet = standbyChangedToNothing(() => env);
  const client = (i) => env.clients[i];

  before(async function () {
    this.timeout(1500000 + 2 * SYNC_MS);
    env = await fleet.boot(this);

    await crashFluxos(client(A).container, { hold: true });
    // eslint-disable-next-line no-restricted-syntax
    for (const app of fleet.apps) {
      /* eslint-disable no-await-in-loop */
      await fleet.changeOnStandby(app, { withOwnChange: true });
      await electMaster(app.name, client(A).ip);
      await waitFor(async () => !(await fleet.isUp(B, app)), {
        timeout: SYNC_MS, interval: 2000, label: `fixture: ${app.name}: the holder FDM no longer names has stopped the app`,
      });
      /* eslint-enable no-await-in-loop */
    }
    startedAt = client(A).getLastEventId();
    await releaseFluxos(client(A).container);
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  fleet.apps.forEach((app) => {
    it(`is held before its folder is judged, whatever ${app.figure} counts: its volume holds no data`, async function () {
      this.timeout(3 * SYNC_MS);
      const held = await client(A).waitForEvent('dataHold:set', (d) => d.identifier === app.identifier, SYNC_MS, { afterId: startedAt });
      expect(held.data.reason, 'why its data is held').to.equal('volumeLostItsData');
      const released = await client(A).waitForEvent('dataHold:released', (d) => d.identifier === app.identifier, SYNC_MS, { afterId: held.id });
      const whileHeld = (event, matches) => client(A).getEventBuffer()
        .filter((e) => e.id > startedAt && e.id < released.id && e.event === event && matches(e.data ?? {})).map((e) => e.data);
      expect(whileHeld('syncthing:localChangesKept', (d) => d.folder === app.folder), 'times it was judged as a synced copy keeping its changes').to.deep.equal([]);
      expect(whileHeld('syncthing:folderWritable', (d) => d.folder === app.folder), 'times its folder turned to send before its data was back').to.deep.equal([]);
      expect(whileHeld('reconciler:actuated', (d) => d.identifier === app.identifier && d.action === 'started'), 'starts of the app before its data was back').to.deep.equal([]);
    });
  });

  it('takes the other holder\'s copy in place of its changes, that holder keeping its data throughout', async function () {
    this.timeout(3 * SYNC_MS * fleet.apps.length);
    await fleet.expectTakesTheOtherHoldersCopy(startedAt);
  });
});
