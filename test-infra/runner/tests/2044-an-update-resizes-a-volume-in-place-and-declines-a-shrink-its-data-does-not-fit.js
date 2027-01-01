// weight: heavy
/*
 * An update that changes a component's disk resizes its volume in place, keeping what it holds,
 * and declines a shrink its data does not fit, leaving the app running on the volume it has.
 *
 * One holder, one component of 2 GB with a marker file on its volume. An update grows it to 3 GB:
 * the image is 3 GB and the marker is there. An update shrinks it to 2 GB: the image is 2 GB and
 * the marker is there. The volume is then filled past what fits in 1 GB with a tenth to spare,
 * and an update asks for 1 GB: it is declined each time it is asked, and the image, the marker,
 * the running container and the installed version stay as they were.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { execInContainer, isAppContainerRunning } from '../framework/container.js';
import {
  seedFolderFile, folderVolumeImage, folderVolumeRoot, contentOf,
} from '../framework/volume-fixture.js';
import { driveFleetUntil } from '../framework/fleet-chain.js';
import {
  rolloutComponent, installForRollout, markEvents, appEvents, installedHash, untilUpdated,
} from '../framework/update-rollout.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDER = 1;
const GIB = 1024 ** 3;
// in backup, beside appdata: the top folder of a volume takes no new entry
const MARKER = 'backup/marker';
// The app's only holder switches as soon as it has pulled.
const UPDATED_MS = 180000;
const RUNNING_MS = 60000;

// The holder on ArcaneOS, then on a legacy node.
for (const legacy of [false, true]) {
  describe(`an update resizes a volume in place and declines a shrink its data does not fit${legacy ? ', on a legacy node' : ''}`, function () {
    let env;
    dumpLogsOnFailure(() => env);
    const stamp = Date.now();
    const appName = `e2eresize${stamp}`;
    const folderId = `fluxweb_${appName}`;
    const markerText = `kept ${stamp}`;
    const node = () => env.clients[HOLDER].container;
    const imageSize = async () => Number((await execInContainer(node(), `stat -c %s ${folderVolumeImage(folderId)}`)).stdout.trim());
    const marker = () => contentOf(node(), `${folderVolumeRoot(folderId)}/${MARKER}`);
    let app;

    before(async function () {
      this.timeout(600000);
      env = await createTestEnv({ hookCtx: this, nodes: 3, legacyNodes: legacy ? [HOLDER] : [] });
      await bootAndPeer(env);
      app = await installForRollout(env, {
        appName, holders: [HOLDER], compose: [rolloutComponent(appName, 'v1', { hdd: 2 })],
      });
      await seedFolderFile(node(), folderId, MARKER, markerText);
      expect(await imageSize(), 'fixture: the volume is made at 2 GB').to.equal(2 * GIB);
    });

    afterTeardown(async function () {
      await env?.teardown();
    });

    const runs = (label) => waitFor(() => isAppContainerRunning(node(), appName), { timeout: RUNNING_MS, interval: 1000, label });

    async function resizeTo(hdd) {
      const updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0].hdd = hdd; });
      await deliverApp(env, updated, [HOLDER]);
      await untilUpdated(env, {
        appName, holders: [HOLDER], hash: updated.hash, withinMs: UPDATED_MS,
      });
      app = updated;
    }

    it('grows the volume to the new size, keeping what it holds', async function () {
      this.timeout(600000);
      await resizeTo(3);

      expect(await imageSize(), 'the volume\'s size').to.equal(3 * GIB);
      expect(await marker(), 'the volume lost what it held').to.equal(markerText);
      await runs('the app runs on its grown volume');
    });

    it('shrinks the volume to a size that holds what it holds, keeping it', async function () {
      this.timeout(600000);
      await resizeTo(2);

      expect(await imageSize(), 'the volume\'s size').to.equal(2 * GIB);
      expect(await marker(), 'the volume lost what it held').to.equal(markerText);
      await runs('the app runs on its shrunk volume');
    });

    it('declines a shrink its data does not fit, each time it is asked, leaving the app as it is', async function () {
      this.timeout(600000);
      const filled = await execInContainer(node(), `dd if=/dev/zero of=${folderVolumeRoot(folderId)}/backup/fill bs=1M count=1000 status=none && sync`);
      expect(filled.exitCode, `filling the volume: ${filled.output}`).to.equal(0);
      const before = app.hash;
      const updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0].hdd = 1; });
      const mark = markEvents(env, [HOLDER]);
      await deliverApp(env, updated, [HOLDER]);
      await driveFleetUntil(env, async () => appEvents(env, HOLDER, 'update:retry', appName, mark).filter((d) => d.kind === 'declined').length >= 3, {
        blocks: 10, label: 'the shrink declined three times',
      });

      const declined = appEvents(env, HOLDER, 'app:updateDeclined', appName, mark).filter((d) => d.hash === updated.hash);
      expect(declined[0]?.reason, 'why it was declined').to.match(/holds .* GB, more than fits in 1 GB/);
      expect(appEvents(env, HOLDER, 'update:switching', appName, mark), 'the shrink was switched to').to.deep.equal([]);
      expect(await installedHash(HOLDER, appName), 'the installed version').to.equal(before);
      expect(await imageSize(), 'the volume\'s size').to.equal(2 * GIB);
      expect(await marker(), 'the volume lost what it held').to.equal(markerText);
      expect(await isAppContainerRunning(node(), appName), 'the app stopped running').to.equal(true);
    });
  });
}
