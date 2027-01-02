/*
 * A volume unmounted under a running node is mounted again as it goes, while its container
 * runs on: the container holds the volume through its own mount, so nothing it writes is lost,
 * and the node sees the same filesystem again.
 *
 * FluxOS hears of the unmount from one process that watches the mount table. When that process
 * dies, what was unmounted meanwhile is found once it is started again.
 *
 * Any other pass over the component would find an unmounted volume too. The one FluxOS books
 * for itself after a container's first start is over before anything is unmounted, and the
 * announcement, which brings a pass over every component, is held from then on. The node's
 * record of the app outlives that, as in production.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer, installSimpleAppOn } from '../framework/reconciler-suite.js';
import { containerStartedAt, execInContainer, isAppContainerRunning } from '../framework/container.js';
import {
  appId, contentOf, folderVolumeImage, folderVolumeRoot,
} from '../framework/volume-fixture.js';
import { PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';
import { waitForReconcileActuated, waitForReconcileSwept } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDER = 1;
const ANNOUNCEMENT = 'apps:beforeAnnouncementSent';

describe('a volume unmounted under its running container is mounted again', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2eunmounted${Date.now()}`;
  const identifier = `${appName}_${appName}`;
  const folder = appId(appName);
  const root = folderVolumeRoot(folder);
  let holder;
  let startedAt;

  async function run(command) {
    const r = await execInContainer(holder.container, command);
    expect(r.exitCode, `${command}: ${r.output}`).to.equal(0);
    return r.stdout.trim();
  }
  // Writes as the container does, through the mount it holds.
  const writeInContainer = (name) => run(`printf ${name} > /proc/$(docker inspect -f '{{.State.Pid}}' ${folder})/root/tmp/${name}`);
  const sweptSince = (afterId) => holder.getEventBuffer().filter((e) => e.event === 'reconciler:swept' && e.id > afterId).map((e) => e.data.reason);
  const mountedAgain = (afterId) => waitForReconcileActuated(holder, identifier, 'volumeMounted', 60000, { afterId });

  async function containerRanOn() {
    expect(await isAppContainerRunning(holder.container, appName), 'the container runs').to.equal(true);
    expect(await containerStartedAt(holder.container, folder), 'the container was started again').to.equal(startedAt);
    expect(await run(`losetup -j ${folderVolumeImage(folder)} | wc -l`), 'loop devices on the image').to.equal('1');
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this, nodes: 3, configOverrides: { fluxapps: PRODUCTION_LOCATION_EXPIRIES },
    });
    await bootAndPeer(env);
    holder = env.clients[HOLDER];
    const beforeInstall = holder.getLastEventId();
    await installSimpleAppOn(env, appName, [HOLDER]);
    await waitForReconcileActuated(holder, identifier, 'firstRunProven', 180000, { afterId: beforeInstall });
    startedAt = await containerStartedAt(holder.container, folder);
    await holder.holdCheckpoint(ANNOUNCEMENT);
  });

  afterTeardown(async function () {
    await holder?.releaseAllCheckpoints().catch(() => {});
    await env?.teardown();
  });

  it('as it goes, with what the container writes meanwhile', async function () {
    this.timeout(180000);
    const mark = holder.getLastEventId();
    await run(`umount -l ${root}`);
    await writeInContainer('meanwhile');
    await mountedAgain(mark);
    expect(sweptSince(mark), 'a pass over every component found it').to.deep.equal([]);
    await writeInContainer('after');
    expect(await contentOf(holder.container, `${root}/appdata/meanwhile`)).to.equal('meanwhile');
    expect(await contentOf(holder.container, `${root}/appdata/after`)).to.equal('after');
    await containerRanOn();
  });

  it('when what watches for it had died, and as it goes from then on', async function () {
    this.timeout(240000);
    const mark = holder.getLastEventId();
    await run(`pkill -KILL -x findmnt && umount -l ${root}`);
    await waitForReconcileSwept(holder, 'unmountWatchRestarted', 60000, { afterId: mark });
    await mountedAgain(mark);

    const next = holder.getLastEventId();
    await run(`umount -l ${root}`);
    await mountedAgain(next);
    expect(sweptSince(next), 'a pass over every component found it').to.deep.equal([]);
    await containerRanOn();
  });
});
