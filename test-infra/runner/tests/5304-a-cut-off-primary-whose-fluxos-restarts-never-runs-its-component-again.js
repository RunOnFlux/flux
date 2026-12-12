// weight: heavy

/*
 * A fenced primary whose FluxOS restarts while it is still cut off never runs its
 * g: component again, though FDM, which it still reaches, names it.
 *
 * B, the primary, loses every fleet node and fences itself. FluxOS restarts on it
 * with the cut in place. With no peers, boot cannot reach a ready app database and
 * takes the node out of service, which removes the app; until then neither the
 * reconciler nor the election starts the component.
 */
import {
  describe, it, before,
} from 'mocha';
import { expect } from 'chai';
import { crashFluxos, releaseFluxos } from '../framework/container.js';
import { resetFdm } from '../framework/fdm-control.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { placeSilentPrimaryApp, A, B, C } from '../framework/silent-primary.js';
import { cutOff } from '../framework/cutoff.js';
import { afterTeardown } from '../framework/teardown-hook.js';

describe('a cut-off primary whose FluxOS restarts never runs its component again', function () {
  let fleet;
  dumpLogsOnFailure(() => fleet?.env);
  const appName = `e2erst${Date.now()}`;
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

  it('keeps the component down across the restart until boot removes the app', async function () {
    this.timeout(400000);
    const primaryFrom = client(B).getLastEventId();

    await cutOff(fleet.env, B, [A, C]);
    await waitFor(async () => !(await fleet.isUp(B)), { timeout: 120000, interval: 2000, label: 'the cut-off primary stopped' });
    expect(client(B).getEventBuffer().some((e) => e.id > primaryFrom && e.event === 'fence:applied' && e.data?.appName === appName), 'the fence').to.equal(true);

    const restartFrom = client(B).getLastEventId();
    await crashFluxos(client(B).container, { hold: true });
    await releaseFluxos(client(B).container);

    let upAfterRestart = false;
    await waitFor(async () => {
      if (await fleet.isUp(B)) upAfterRestart = true;
      return client(B).getEventBuffer().some((e) => e.id > restartFrom && e.event === 'app:removed' && e.data?.name === appName);
    }, { timeout: 300000, interval: 2000, label: 'the restarted primary removing the app' });
    expect(upAfterRestart, 'the component running after the restart').to.equal(false);
    const settled = client(B).getEventBuffer().find((e) => e.id > restartFrom && e.event === 'boot:settled');
    expect(settled?.data?.decision, 'what boot decided while cut off').to.equal('outOfService');
    expect(fleet.twoRan, 'moments when more than one node ran the component').to.deep.equal([]);
  });
});
