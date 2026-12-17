// weight: heavy

/*
 * A take-over that does not yet hold what the holders that joined it held does not
 * start, and goes on with the same generation on every pass until it does.
 *
 * Three holders: B the primary, A and C its standbys. B's FluxOS stops and stays
 * down; its syncthing is cut off from A, and A's connections to it close. A opens a
 * generation and is held before asking C to join. C's syncthing packets to A are
 * then dropped, and B saves to C, so C holds what A lacks. C joins, answering with
 * its folder's sequence; A cannot receive it, and pass after pass does not start.
 * With C's packets let through, A receives the save and starts on that same
 * generation, opening no other.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { execInContainer, crashFluxos, releaseFluxos } from '../framework/container.js';
import { clearMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { readPath, scanFolder } from '../framework/syncthing-real.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { placeSilentPrimaryApp, A, B, C } from '../framework/silent-primary.js';
import { resetConnections, cutSyncthing, restoreSyncthing } from '../framework/cutoff.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const TAKEOVER_MS = 4 * 60 * 1000;
const BEFORE_ASKS = 'generation:beforeAsks';
const UNSYNCED_PASSES = 3;

describe('a take-over waits without starting until it holds what its holders held', function () {
  let fleet;
  dumpLogsOnFailure(() => fleet?.env);
  const appName = `e2ewait${Date.now()}`;
  const folder = `flux${appName}_${appName}`;
  const saved = `/mnt/appdata/flux-apps/${folder}/appdata/replaced-save`;
  const client = (i) => fleet.env.clients[i];
  const socket = (i) => `${client(i).ip}:16127`;
  const cuts = new Map();
  let held = false;
  let opened;
  let standbyFrom;

  before(async function () {
    this.timeout(900000);
    fleet = await placeSilentPrimaryApp({
      hookCtx: this, appName, sigtermExpiryS: 30, thirdHolder: true,
    });
  });

  afterEach(async function () {
    if (fleet) await client(A)?.releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async function () {
    fleet?.stop();
    await Promise.all([...cuts].map(([subject, others]) => restoreSyncthing(fleet.env, subject, others).catch(() => {})));
    if (held) await releaseFluxos(client(B).container).catch(() => {});
    await resetFdm().catch(() => {});
    await fleet?.env.teardown();
  });

  it('does not start, pass after pass, while it cannot receive what a joined holder held', async function () {
    this.timeout(TAKEOVER_MS + 400000);
    standbyFrom = client(A).getLastEventId();
    const secondFrom = client(C).getLastEventId();

    await crashFluxos(client(B).container, { hold: true });
    held = true;
    await cutSyncthing(fleet.env, B, [A]);
    cuts.set(B, [A]);
    await resetConnections(fleet.env, B, [A]);
    await client(A).holdCheckpoint(BEFORE_ASKS, appName);
    await clearMaster(appName);
    opened = await client(A).waitForEvent('generation:opened', (d) => d.appName === appName, TAKEOVER_MS, { afterId: standbyFrom });
    await client(A).waitForEvent('checkpoint:held', (d) => d.name === BEFORE_ASKS && d.key === appName, 60000, { afterId: standbyFrom });

    await cutSyncthing(fleet.env, C, [A]);
    cuts.set(C, [A]);
    await resetConnections(fleet.env, C, [A]);
    const wrote = await execInContainer(client(B).container, `echo replaced > ${saved}`);
    expect(wrote.exitCode, wrote.output).to.equal(0);
    await scanFolder(client(B), folder);
    await waitFor(async () => (await readPath(client(C), saved)) === 'replaced\n', {
      timeout: 180000, interval: 2000, label: 'the replaced primary\'s save on the second standby, which the standby lacks',
    });
    expect(await readPath(client(A), saved)).to.equal(null);
    await client(A).releaseCheckpoint(BEFORE_ASKS, appName);

    const joined = await client(C).waitForEvent('generation:joined', (d) => d.appName === appName && d.member === true, 120000, { afterId: secondFrom });
    expect(joined.data.generation).to.deep.equal(opened.data.generation);
    const before = await client(A).getDecisionCount('masterSlave:decision', fleet.identifier, 'generationUnsynced');
    await waitFor(async () => await client(A).getDecisionCount('masterSlave:decision', fleet.identifier, 'generationUnsynced') >= before + UNSYNCED_PASSES, {
      timeout: 300000, interval: 2000, label: `the standby not starting for ${UNSYNCED_PASSES} passes`,
    });
    expect(client(A).getEventBuffer().some((e) => e.id > standbyFrom && e.event === 'primaryRole:changed'
      && e.data?.identifier === fleet.identifier && e.data?.to === 'promoting'), 'the standby started').to.equal(false);
    expect(await fleet.isUp(A), 'the standby running the app').to.equal(false);
    expect((await dbClient(A + 1).folderGeneration(appName)).generation).to.deep.include({ ...opened.data.generation, members: [socket(A), socket(C)] });
  });

  it('starts on that same generation once it holds what the joined holder held', async function () {
    this.timeout(TAKEOVER_MS + 300000);
    await restoreSyncthing(fleet.env, C, [A]);
    cuts.delete(C);

    const promoted = await client(A).waitForEvent('primaryRole:changed', (d) => d.identifier === fleet.identifier && d.to === 'promoting', TAKEOVER_MS, { afterId: standbyFrom });
    expect(await readPath(client(A), saved), 'the joined holder\'s save in the copy it started on').to.equal('replaced\n');
    const openedSince = client(A).getEventBuffer().filter((e) => e.id > standbyFrom && e.event === 'generation:opened' && e.data?.appName === appName);
    expect(openedSince.map((e) => e.data.generation), 'the generations it opened').to.deep.equal([opened.data.generation]);
    const started = client(A).getEventBuffer().find((e) => e.id > standbyFrom && e.event === 'generation:started' && e.data?.appName === appName);
    expect(started?.id).to.be.below(promoted.id);
    expect(started.data.generation).to.deep.include(opened.data.generation);
    await waitForUp(client(A), appName, 'the new primary runs the app', { timeout: TAKEOVER_MS, interval: 3000 });
  });
});
