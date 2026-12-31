// upgrades-from: release
// weight: heavy
/*
 * An app whose volume holds no file runs on after its node starts again, while its
 * other holder is on the release.
 *
 * An `r:`, a `g:` and an `s:` app, each with a file mount nothing was ever written to and
 * no other file, installed on the release on two holders. The holder that runs all takes
 * this build and the other stays on the release, as an app's holders are part-way
 * through an upgrade. Then the upgraded holder's node goes down and comes back: FluxOS
 * and syncthing stop, the containers stop, syncthing comes back with every folder
 * paused, then FluxOS.
 *
 * A paused folder's index cannot be read, so its volume is looked at before it is
 * unpaused, with its container stopped; these volumes hold no file. The holder on the
 * release answers none of the questions this build asks of another holder. Each folder
 * is decided on its own index, read while it is shared with no other holder: it lists
 * nothing of its owner's, so no app has lost anything, no holder is asked, and
 * each runs again with its folder sending.
 *
 * In the last case the node goes down again with only the `g:` app's container stopped,
 * and the FluxOS that starts is stopped once more between releasing that folder's data
 * and setting the folder back among its holders. The FluxOS after it finds the folder
 * shared with no other device and held by nothing, and gives it back the type it sent
 * with: this holder is not the lowest address, so a `g:` folder left receiving would
 * never be seeded here and the app FDM names on it would not start. A FluxOS that starts
 * looks at every volume before its monitor runs: it pauses that folder over its stopped
 * container and its volume with no file, and the monitor reads the folder's own index once
 * more before the folder is set back.
 *
 * Then the same with syncthing running on, so that the folder is not paused when FluxOS
 * starts: the look pauses it, which sets it to receive, and the folder is read under the
 * marker name of a folder that sent.
 *
 * Real syncthing, because a folder found paused is the subject. Locations outlive the
 * time the node is down, so no app is given up meanwhile.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import {
  crashFluxos, releaseFluxos, isAppContainerRunning, patchConfigAtNextStart, restoreStartConfig,
} from '../framework/container.js';
import { resetFdm } from '../framework/fdm-control.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import {
  getFolderConfig, startDaemon, stopDaemon, indexReadMarkerName,
} from '../framework/syncthing-real.js';
import { lostVolumes } from '../framework/lost-volume.js';
import {
  bootReleaseHolders, releaseVolume, RING, HOLDER, SYNC_MS,
} from '../framework/release-volumes.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));
const LOCATION_TTL_S = 30 * 60;
// Passes of the heal that leave the data held for want of another holder's word.
const HELD_PASSES = 5;
const BEFORE_OWN_INDEX_SET_BACK = 'syncthing:beforeOwnIndexSetBack';
const PAUSED_BY_THE_LOOK = 'its volume is looked at before its folder is used';

describe('an app whose volume holds no file, beside a holder on the release', function () {
  let env;
  let mark;
  dumpLogsOnFailure(() => env);

  const apps = ['r', 'g', 's'].map((mode) => releaseVolume(() => env, mode, 'nothing'));
  const client = (node) => env.clients[node];
  const volumes = lostVolumes(() => env, SYNC_MS);
  const up = (app) => isAppContainerRunning(client(HOLDER).container, app.name);
  const judged = async (app) => (await Promise.all(['asWritten', 'asReceiver']
    .map((verdict) => client(HOLDER).getDecisionCount('syncthing:pausedFolder', app.folderId, verdict)))).reduce((sum, n) => sum + n, 0);
  const notHeard = (app) => volumes.outcome(app, HOLDER, 'holderNotHeard');
  const readAsListingNothing = (app) => client(HOLDER).getDecisionCount('syncthing:ownIndexRead', app.folderId, 'listsNothing');

  before(async function () {
    this.timeout(1500000);
    env = await bootReleaseHolders(this, BASE_TAG, { locationTtlS: LOCATION_TTL_S });
    // eslint-disable-next-line no-restricted-syntax
    for (const app of apps) {
      // eslint-disable-next-line no-await-in-loop
      await app.place();
    }
    await env.upgradeNode(HOLDER, { tag: env.nodeImageTag(RING) });
    // eslint-disable-next-line no-restricted-syntax
    for (const app of apps) {
      // eslint-disable-next-line no-await-in-loop
      await app.runsOn(HOLDER);
    }

    const { container } = client(HOLDER);
    mark = client(HOLDER).getLastEventId();
    await crashFluxos(container, { hold: true });
    await stopDaemon(client(HOLDER));
    await Promise.all(apps.map((app) => app.sh(HOLDER, `docker stop -t 1 ${app.container}`)));
    expect(await Promise.all(apps.map(up)), 'fixture: the containers are stopped').to.deep.equal(apps.map(() => false));
    await startDaemon(client(HOLDER), { paused: true });
    expect(await Promise.all(apps.map(async (app) => (await getFolderConfig(client(HOLDER), app.folderId))?.paused)), 'fixture: the folders are paused as syncthing comes back')
      .to.deep.equal(apps.map(() => true));
    await releaseFluxos(container);
  });

  afterTeardown(async function () {
    if (env) await restoreStartConfig(client(HOLDER).container).catch(() => {});
    if (env) await releaseFluxos(client(HOLDER).container).catch(() => {});
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  apps.forEach((app) => {
    it(`${app.mode}: its component runs again and its folder sends`, async function () {
      this.timeout(2 * SYNC_MS);
      await waitFor(async () => (await up(app)) || (await notHeard(app)) >= HELD_PASSES, {
        timeout: SYNC_MS, interval: 2000, label: `${app.name}: its component runs again, or its data stays held for want of the other holder's word`,
      });
      expect(await judged(app), `canary: ${app.name}: verdicts on its folder found paused`).to.be.at.least(1);
      const heldFor = client(HOLDER).getEventBuffer()
        .filter((e) => e.id > mark && e.event === 'dataHold:set' && e.data?.identifier === app.identifier).map((e) => e.data.reason);
      expect(await up(app), `${app.name}: its component runs (its data held for [${heldFor}], ${await notHeard(app)} passes for want of the other holder's word)`).to.equal(true);
      expect({ readAsListingNothing: await readAsListingNothing(app), passesWaitingForAHolder: await notHeard(app) }, `${app.name}: what released it`)
        .to.deep.equal({ readAsListingNothing: 1, passesWaitingForAHolder: 0 });
      await waitFor(async () => (await app.folderType(HOLDER)) === 'sendreceive', { timeout: SYNC_MS, interval: 2000, label: `${app.name}: its folder sends again` });
    });
  });

  // The node goes down with only the g: app's container stopped, and the FluxOS that starts is stopped between
  // releasing that folder's data and setting the folder back; the FluxOS after it brings the folder back.
  // With `syncthingStays` syncthing runs on, and the folder is not paused when the first FluxOS starts.
  async function stoppedBeforeItsFolderIsSetBack({ syncthingStays }) {
    const elected = apps.find((app) => app.mode === 'g');
    const { container } = client(HOLDER);
    const pausedByTheLook = (since) => client(HOLDER).getEventBuffer().filter((e) => e.id > since && e.event === 'reconciler:desiredChanged'
      && e.data?.identifier === elected.identifier && e.data.state === 'stopped' && e.data.reason === PAUSED_BY_THE_LOOK).length;
    await crashFluxos(container, { hold: true });
    if (!syncthingStays) await stopDaemon(client(HOLDER));
    await elected.sh(HOLDER, `docker stop -t 1 ${elected.container}`);
    expect(await up(elected), 'fixture: the g: app\'s container is stopped').to.equal(false);
    if (!syncthingStays) await startDaemon(client(HOLDER), { paused: true });
    const found = await getFolderConfig(client(HOLDER), elected.folderId);
    expect({ paused: found.paused, type: found.type }, 'fixture: the folder as the FluxOS that starts finds it')
      .to.deep.equal({ paused: !syncthingStays, type: 'sendreceive' });
    await patchConfigAtNextStart(container, { testCheckpointsHeldAtStart: [BEFORE_OWN_INDEX_SET_BACK] });
    const first = client(HOLDER).getLastEventId();
    await releaseFluxos(container);

    const held = await client(HOLDER).waitForEvent('checkpoint:held', (d) => d?.name === BEFORE_OWN_INDEX_SET_BACK, SYNC_MS, { afterId: first });
    expect(held.data.key, 'canary: the folder held before it is set back').to.equal(elected.folderId);
    // a folder found paused is left as it is by the look; one found sending is paused by it, and set to receive
    expect(pausedByTheLook(first), 'canary: times the look paused the folder as this FluxOS started').to.equal(syncthingStays ? 1 : 0);
    const alone = await getFolderConfig(client(HOLDER), elected.folderId);
    expect({
      paused: alone.paused, type: alone.type, devices: alone.devices.length, markerName: alone.markerName,
    }, 'fixture: the folder as syncthing holds it, its data released and not yet set back').to.deep.equal({
      paused: false, type: 'receiveonly', devices: 1, markerName: await indexReadMarkerName(client(HOLDER), 'sendreceive'),
    });
    expect(await volumes.outcome(elected, HOLDER, 'nothingListed'), 'fixture: releases for an index that lists nothing, since this FluxOS started').to.equal(1);

    await crashFluxos(container, { hold: true });
    await restoreStartConfig(container);
    const second = client(HOLDER).getLastEventId();
    await releaseFluxos(container);

    await waitFor(async () => (await elected.folderType(HOLDER)) === 'sendreceive', { timeout: SYNC_MS, interval: 2000, label: `${elected.name}: its folder sends again` });
    expect((await getFolderConfig(client(HOLDER), elected.folderId)).markerName, `${elected.name}: the folder's marker name`).to.equal('.stfolder');
    await waitFor(() => up(elected), { timeout: SYNC_MS, interval: 2000, label: `${elected.name}: its component runs again` });
    // The FluxOS that starts finds the folder not paused over a stopped container and a volume with no file:
    // its look pauses it, and the monitor reads its own index again, under the marker name it was left with.
    expect(pausedByTheLook(second), `canary: ${elected.name}: times the look paused the folder left alone`).to.equal(1);
    expect(await readAsListingNothing(elected), `${elected.name}: reads of its own index since the last FluxOS started`).to.equal(1);
  }

  it('g: a FluxOS stopped between releasing its data and setting its folder back leaves it to come back sending', async function () {
    this.timeout(4 * SYNC_MS);
    await stoppedBeforeItsFolderIsSetBack({ syncthingStays: false });
  });

  it('g: the same of a folder the look paused, which is read under the marker name of a folder that sent', async function () {
    this.timeout(4 * SYNC_MS);
    await stoppedBeforeItsFolderIsSetBack({ syncthingStays: true });
  });
});
