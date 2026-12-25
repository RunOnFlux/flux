// weight: heavy
/*
 * An update goes live whether or not it can resize a volume, and the size it could not make
 * is made later: a volume that is to grow while its app runs, tried after 1, 2, 4 ...
 * blocks, and one that is to shrink by the app's next update, never in place at a redeploy.
 * What is owed outlives a restart of FluxOS.
 *
 * One holder, with an app disk of its own (appDiskGib) so it can be left without room for a
 * shrink's copy. resize2fs on the node fails while a flag file is there. A grow then stops half
 * made: the image has its new size and the filesystem in it does not. Sizes are therefore
 * read from the mounted filesystem, and a marker on the volume tells that it is the same one
 * throughout.
 */
import {
  describe, it, before, after,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import {
  crashFluxos, execInContainer, getAppContainerId, isAppContainerRunning, releaseFluxos,
} from '../framework/container.js';
import {
  contentOf, emptyAppDisk, fillAppDisk, folderVolumeImage, folderVolumeRoot, seedFolderFile,
} from '../framework/volume-fixture.js';
import { dbClient } from '../framework/db-client.js';
import { mineAsAsked, mineFleetBlock } from '../framework/fleet-chain.js';
import {
  rolloutComponent, installForRollout, markEvents, untilUpdated,
} from '../framework/update-rollout.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const HOLDER = 1;
const GIB = 1024 ** 3;
const UPDATED_MS = 600000;
const FAULT = '/tmp/resize2fs-fails';
// in backup, beside appdata: the top folder of a volume takes no new entry
const MARKER = 'backup/marker';

describe('a resize an update could not make', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const appName = `e2eowed${stamp}`;
  const identifier = `web_${appName}`;
  const folderId = `flux${identifier}`;
  const root = folderVolumeRoot(folderId);
  const markerText = `kept ${stamp}`;
  const client = () => env.clients[HOLDER];
  const node = () => client().container;
  let app;

  async function inNode(command, what) {
    const result = await execInContainer(node(), command);
    expect(result.exitCode, `${what}: ${result.output}`).to.equal(0);
    return result.stdout.trim();
  }
  const imageGib = async () => Number(await inNode(`stat -c %s ${folderVolumeImage(folderId)}`, 'the image\'s size')) / GIB;
  // What the filesystem says it is, in whole GB: its own blocks take a share of each.
  const filesystemGib = async () => Math.ceil(Number(await inNode(`stat -f -c '%b %S' ${root} | awk '{print $1 * $2}'`, 'the filesystem\'s size')) / GIB);
  const resizesFail = () => inNode(`touch ${FAULT}`, 'making resize2fs fail');
  const resizesWork = () => inNode(`rm -f ${FAULT}`, 'letting resize2fs work');
  const running = () => isAppContainerRunning(node(), appName);
  const container = () => getAppContainerId(node(), appName, 'web');
  const events = (name, afterId) => client().getEventBuffer()
    .filter((e) => e.id > afterId && e.event === name && e.data.identifier === identifier).map((e) => e.data);

  // The block the node will try the resize at next: after a failure, or after being refused
  // while another operation held the app.
  const resizeWaitsFor = (afterId) => client().getEventBuffer()
    .filter((e) => e.id > afterId && ['volume:resizeFailed', 'volume:resizeDeferred'].includes(e.event) && e.data.identifier === identifier)
    .at(-1)?.data.retryAt;

  async function update(mutate) {
    const updated = await buildSeedableUpdate(app, (spec) => mutate(spec.compose[0]));
    const mark = markEvents(env, [HOLDER]);
    await deliverApp(env, updated, [HOLDER]);
    await untilUpdated(env, {
      appName, holders: [HOLDER], hash: updated.hash, withinMs: UPDATED_MS,
    });
    app = updated;
    await waitFor(running, { timeout: 60000, interval: 1000, label: 'the app runs after the update' });
    return mark[HOLDER];
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: 3, appDiskGib: { [HOLDER]: 4096 } });
    await bootAndPeer(env);
    app = await installForRollout(env, {
      appName, holders: [HOLDER], compose: [rolloutComponent(appName, 'v1', { hdd: 2 })], tags: ['v1', 'v2'],
    });
    await seedFolderFile(node(), folderId, MARKER, markerText);
    const tool = await inNode('readlink -f "$(command -v resize2fs)"', 'finding resize2fs');
    await inNode(`mv ${tool} ${tool}.real && printf '#!/bin/sh\\n[ -e ${FAULT} ] && { echo "made to fail" >&2; exit 1; }\\nexec ${tool}.real "$@"\\n' > ${tool} && chmod 755 ${tool}`, 'putting the fault in front of resize2fs');
    expect(await filesystemGib(), 'fixture: the volume is made at 2 GB').to.equal(2);
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('to grow a volume leaves the rest of the update live, and is made while the app runs', async function () {
    this.timeout(900000);
    await resizesFail();
    const mark = await update((web) => {
      web.hdd = 3;
      web.repotag = web.repotag.replace(/:v1$/, ':v2');
    });
    const image = await inNode(`docker inspect --format '{{.Config.Image}}' ${folderId}`, 'the image the app runs');
    expect(image, 'the update\'s new image').to.match(/:v2$/);
    expect(await imageGib(), 'fixture: the grow stopped half made').to.equal(3);
    expect(await filesystemGib()).to.equal(2);
    const updated = await container();

    await mineAsAsked(env, () => events('volume:resizeFailed', mark).length >= 4, { waitingFor: () => resizeWaitsFor(mark), label: 'the grow has failed four times' });
    const waits = events('volume:resizeFailed', mark).map(({ height, retryAt }) => retryAt - height);
    expect(waits.slice(0, 4), 'blocks waited after each').to.deep.equal([1, 2, 4, 8]);
    expect(await container(), 'the app was taken down for a retry').to.equal(updated);

    await resizesWork();
    await mineAsAsked(env, () => events('volume:resized', mark).length === 1, { waitingFor: () => resizeWaitsFor(mark), label: 'the volume is grown' });
    expect(await filesystemGib()).to.equal(3);
    expect(await container(), 'the app was taken down to grow its volume').to.equal(updated);
    expect(await running()).to.equal(true);
    expect(await contentOf(node(), `${root}/${MARKER}`)).to.equal(markerText);
  });

  it('is made after a restart of FluxOS', async function () {
    this.timeout(900000);
    await resizesFail();
    await update((web) => { web.hdd = 4; });
    expect(await filesystemGib(), 'fixture: the grow failed').to.equal(3);

    await crashFluxos(node(), { hold: true });
    await resizesWork();
    const mark = client().getLastEventId();
    await releaseFluxos(node(), { readyTimeoutMs: 180000 });
    await client().waitForEvent('boot:settled', () => true, 180000, { afterId: mark });
    // The size is looked at with the first block the restarted node processes at the tip.
    await mineFleetBlock(env);
    await mineAsAsked(env, () => events('volume:resized', mark).length === 1, { waitingFor: () => resizeWaitsFor(mark), label: 'the volume is grown after the restart' });

    expect(await filesystemGib()).to.equal(4);
    expect(await contentOf(node(), `${root}/${MARKER}`)).to.equal(markerText);
  });

  it('to shrink a volume, waits for the app\'s next update and is never shrunk in place at a redeploy', async function () {
    this.timeout(900000);
    await waitFor(running, { timeout: 120000, interval: 1000, label: 'the app runs after the restart' });
    await fillAppDisk(node(), 10);
    await resizesFail();
    const mark = await update((web) => { web.hdd = 2; });
    expect(events('volume:resizeFailed', mark), 'fixture: the shrink in place failed').to.have.length.above(0);
    expect(await imageGib(), 'fixture: the volume kept its size').to.equal(4);
    expect((await dbClient(HOLDER + 1).volumeRecord(identifier)).resizeOwed).to.equal(2);
    expect(await contentOf(node(), `${root}/${MARKER}`)).to.equal(markerText);
    await resizesWork();
    await emptyAppDisk(node());

    const { zelidauth } = await authenticate(client().url, appOwnerKey());
    const redeployed = client().getLastEventId();
    await client().redeployApp(appName, zelidauth);
    await client().waitForEvent('app:softRedeployed', (d) => d.name === appName, 120000, { afterId: redeployed });
    await waitFor(running, { timeout: 120000, interval: 1000, label: 'the app runs after the redeploy' });
    expect(await imageGib(), 'a redeploy shrank the volume').to.equal(4);
    expect((await dbClient(HOLDER + 1).volumeRecord(identifier)).resizeOwed).to.equal(2);

    const next = await update((web) => { web.repotag = web.repotag.replace(/:v2$/, ':v1'); });
    const byCopy = client().getEventBuffer()
      .some((e) => e.id > next && e.event === 'volume:resized' && e.data?.identifier === folderId && e.data?.method === 'copy');
    expect(byCopy, 'the next update shrank it by a copy').to.equal(true);
    expect(await imageGib()).to.equal(2);
    expect(await filesystemGib()).to.equal(2);
    expect((await dbClient(HOLDER + 1).volumeRecord(identifier)).resizeOwed).to.equal(null);
    expect(await contentOf(node(), `${root}/${MARKER}`)).to.equal(markerText);
  });
});
