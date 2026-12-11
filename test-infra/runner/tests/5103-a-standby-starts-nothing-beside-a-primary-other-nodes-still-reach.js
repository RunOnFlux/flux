// weight: heavy

/*
 * A standby cut off from its primary alone starts nothing while other nodes still
 * reach the primary.
 *
 * Only the link between A, the standby, and B, the primary, breaks, and it breaks
 * with a reset, so A sees B's syncthing connection gone at once. B still holds C,
 * so its peer set does not collapse and it does not fence: it runs on. FDM names no
 * primary. A waits out the fence wait, asks other nodes, and C reaches B.
 */
import {
  describe, it, before,
} from 'mocha';
import { expect } from 'chai';
import { clearMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { placeSilentPrimaryApp, A, B } from '../framework/silent-primary.js';
import { cutOff } from '../framework/cutoff.js';
import { afterTeardown } from '../framework/teardown-hook.js';

describe('a standby starts nothing beside a primary other nodes still reach', function () {
  let fleet;
  dumpLogsOnFailure(() => fleet?.env);
  const appName = `e2ewit${Date.now()}`;
  const client = (i) => fleet.env.clients[i];

  before(async function () {
    this.timeout(900000);
    fleet = await placeSilentPrimaryApp({ hookCtx: this, appName, sigtermExpiryS: 30 });
  });

  afterTeardown(async function () {
    fleet?.stop();
    await resetFdm().catch(() => {});
    await fleet?.env.teardown();
  });

  it('waits out the fence, finds the primary reached by another node, and does not start', async function () {
    this.timeout(400000);
    const primaryFrom = client(B).getLastEventId();
    const standbyFrom = client(A).getLastEventId();
    const reachedBefore = await client(A).getDecisionCount('masterSlave:decision', fleet.identifier, 'reachedByWitness');
    const goneBefore = await fleet.verdicts(A, 'gone');

    await cutOff(fleet.env, B, [A], { resetOn: [A] });
    await clearMaster(appName);

    // The standby finds the primary gone from its own syncthing on several passes,
    // well past the fence wait.
    const promotions = () => client(A).getEventBuffer().filter((e) => e.id > standbyFrom && e.event === 'primaryRole:changed'
      && e.data?.identifier === fleet.identifier && e.data?.to === 'promoting');
    await waitFor(async () => promotions().length > 0 || await fleet.verdicts(A, 'gone') >= goneBefore + 6, {
      timeout: 300000, interval: 2000, label: 'the standby finding the primary gone, six passes, or starting',
    });
    const promoted = promotions();
    expect(promoted, 'the standby starting').to.deep.equal([]);
    expect(client(B).getEventBuffer().filter((e) => e.id > primaryFrom && e.event === 'fence:applied'), 'the primary fencing').to.deep.equal([]);
    expect(await fleet.isUp(B), 'the primary running').to.equal(true);
    expect(fleet.twoRan, 'moments when more than one node ran the component').to.deep.equal([]);
    expect(await client(A).getDecisionCount('masterSlave:decision', fleet.identifier, 'reachedByWitness'), 'the standby asking other nodes')
      .to.be.above(reachedBefore);
  });
});
