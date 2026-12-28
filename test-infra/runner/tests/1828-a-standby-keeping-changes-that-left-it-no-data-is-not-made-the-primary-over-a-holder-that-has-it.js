// weight: heavy
/*
 * A standby keeping its own changes, whose volume no longer holds a file with bytes
 * while the cluster's index still does, is not found whole when FDM moves the app
 * to it: what it holds would replace the data on the holder that has it.
 *
 * Three single-writer apps, each with data the primary wrote and the standby holds.
 * With the standby's FluxOS down, as root on the node (no FluxOS operation writes a
 * standby's volume), each app's data is changed to nothing in one way, as in 1827,
 * and one more entry of the same kind is made beside it (an empty directory, a
 * symlink, an empty file beside the file mount): a change with no history but the
 * standby's own, counted under the same figure. FDM then names the standby, the primary stops the app and stays a
 * holder, and the standby's FluxOS starts. A holder with the data is there, so the
 * standby is not elected to seed; no holder runs the app, so it keeps its changes
 * and is judged as a synced copy. Its folder must stay receiving, and the other
 * holder must still hold the data.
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

describe('a standby keeping changes that left it no data is not made the primary over a holder that has it', function () {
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
    it(`stays receiving as a synced copy: ${app.figure} alone says the copy is not the cluster's`, async function () {
      this.timeout(3 * SYNC_MS);
      const kept = await client(A).waitForEvent('syncthing:localChangesKept', (d) => d.folder === app.folder, SYNC_MS, { afterId: startedAt });
      expect(kept.data.reason, 'fixture: why the standby keeps its changes').to.equal('noHolderRunsTheApp');
      await fleet.expectStaysReceiving(app, fleet.promotionRefusals, startedAt);
    });
  });

  it('leaves the other holder its data', async function () {
    this.timeout(3 * SYNC_MS);
    await fleet.expectOtherHolderKeepsItsData(fleet.promotionRefusals);
  });
});
