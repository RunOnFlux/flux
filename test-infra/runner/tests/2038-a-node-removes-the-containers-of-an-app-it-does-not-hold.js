/*
 * A node removes the containers of an app it does not hold, and what is theirs:
 * the app's docker network, each component's volume and folder, and the host
 * ports no installed app holds. It reads all of it from docker and the disk; the
 * app has no specification anywhere.
 *
 * The orphans are put on the node's docker as FluxOS leaves them: containers
 * created and never started, one carrying FluxOS's identity labels and one known
 * by its name alone, each on a loop-mounted volume at its component's folder, on
 * the app's network, with an allow rule for a port it publishes. One port is
 * also an installed app's, which keeps it. A container the node's operator runs,
 * and the installed app's own, are in the same docker list the sweep reads.
 *
 * The sweep runs every 20 s here. The network is told of a removal only for an
 * orphan this node's location table lists it for; the node's announcement, which
 * drops such a row, is held while the case reads it.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { execInContainer } from '../framework/container.js';
import { pushBusybox } from '../framework/registry-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, seedSpawnerApp } from '../framework/reconciler-suite.js';
import { waitFor, waitForAppInstalled } from '../framework/wait.js';
import { allocatePortFor } from '../framework/port-allocator.js';
import { dbClient } from '../framework/db-client.js';
import { socketAddr } from '../framework/state-events.js';
import {
  plantOrphanVolume, plantOrphanNetwork, plantOrphanContainers, containerNames, orphanNetworkExists,
  orphanMounted, orphanFolder, orphanImage, orphanAppId, pathExists, portRules,
} from '../framework/orphan-fixture.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODE = 1;
const PEER = 2;
const IMAGE_REPO = 'e2eorphan';
const ANNOUNCEMENT = 'apps:beforeAnnouncementSent';
const SWEEP_MS = 20000;

describe('2038 a node removes the containers of an app it does not hold', function suite() {
  this.timeout(600000);

  let env;
  let node;
  let image;
  let installed;
  let installedPort;
  const stamp = Date.now();
  const orphan = `e2eorphan${stamp}`;
  const operatorContainer = `e2eoperator${stamp}`;
  const freePort = allocatePortFor(orphan, 0);
  dumpLogsOnFailure(() => env);

  const inNode = (command) => execInContainer(node.container, command);
  // Every container the node's orphan removals named for an app since `mark`.
  const removedOf = (appName, mark) => node.getEventBuffer()
    .filter((e) => e.event === 'app:orphanRemoved' && e.id > mark && e.data.name === appName);
  const waitForRemoval = (appName, containers, mark) => waitFor(() => {
    const named = new Set(removedOf(appName, mark).flatMap((e) => e.data.containers));
    return containers.every((name) => named.has(name));
  }, { timeout: 4 * SWEEP_MS + 60000, interval: 1000, label: `the sweep removed ${containers.join(', ')}` });

  before(async function hook() {
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      firewall: [NODE],
      tickerAutostart: false,
      configOverrides: { fluxapps: { forceRemovalIntervalMs: SWEEP_MS } },
    });
    node = env.clients[NODE];
    await bootAndPeer(env);

    await pushBusybox(IMAGE_REPO, 'v1');
    image = `${REGISTRY_REPO_HOST}/${IMAGE_REPO}:v1`;

    installed = `e2eorphankeep${stamp}`;
    const app = await buildSeedableApp({
      name: installed,
      compose: [{
        name: installed,
        description: 'an installed app beside the orphans',
        repotag: image,
        ports: [],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: [8080],
        containerData: '/tmp',
        cpu: 0.1,
        ram: 100,
        hdd: 1,
        repoauth: '',
      }],
    });
    [installedPort] = app.spec.compose[0].ports;
    const mark = node.getLastEventId();
    await seedSpawnerApp(env, app, [NODE]);
    await waitForAppInstalled(node, installed, 240000, { afterId: mark });
    expect(await portRules(node.container, installedPort), 'fixture: the installed app\'s port is not allowed').to.not.be.empty;

    const operator = await inNode(`docker pull -q ${image} >/dev/null && docker run -d --name ${operatorContainer} ${image} >/dev/null`);
    expect(operator.exitCode, `fixture: the operator's container did not start: ${operator.stderr}`).to.equal(0);
  });

  afterEach(async () => {
    await node?.releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async () => {
    await env?.teardown();
  });

  it('removes every container of an app the node does not hold, with its network, volumes and folders', async function test() {
    this.timeout(300000);
    await plantOrphanVolume(node.container, orphan, 'web');
    await plantOrphanVolume(node.container, orphan, 'db');
    await plantOrphanNetwork(node.container, orphan);
    const allowed = await inNode(`ufw allow ${freePort}`);
    expect(allowed.exitCode, `fixture: ufw allow ${freePort}: ${allowed.stderr}`).to.equal(0);
    const mark = node.getLastEventId();
    await plantOrphanContainers(node.container, orphan, image, [
      { component: 'web', labelled: true, ports: [installedPort, freePort] },
      { component: 'db', labelled: false },
    ]);
    const planted = [orphanAppId(orphan, 'web'), orphanAppId(orphan, 'db')];

    await waitFor(async () => {
      const left = await containerNames(node.container);
      return planted.every((name) => !left.includes(name));
    }, { timeout: 4 * SWEEP_MS + 60000, interval: 1000, label: 'an orphan container is left on the node' });
    await waitForRemoval(orphan, planted, mark);

    expect(await orphanNetworkExists(node.container, orphan), 'the orphan\'s network is left').to.equal(false);
    // eslint-disable-next-line no-restricted-syntax
    for (const component of ['web', 'db']) {
      // eslint-disable-next-line no-await-in-loop
      expect(await orphanMounted(node.container, orphan, component), `${component}'s volume is still mounted`).to.equal(false);
      // eslint-disable-next-line no-await-in-loop
      expect(await pathExists(node.container, orphanFolder(orphan, component)), `${component}'s folder is left`).to.equal(false);
      // eslint-disable-next-line no-await-in-loop
      expect(await pathExists(node.container, orphanImage(orphan, component)), `${component}'s volume image is left`).to.equal(false);
    }
  });

  it('denies at the firewall only the ports no installed app holds', async () => {
    const [removal] = removedOf(orphan, 0).filter((e) => e.data.containers.includes(orphanAppId(orphan, 'web')));
    expect(removal, 'no orphan removal took the container publishing the ports').to.not.equal(undefined);
    expect(removal.data.portsReleased, 'the ports the removal gave up').to.deep.equal([freePort]);
    expect(removal.data.portsKept, 'the ports the removal kept').to.deep.equal([installedPort]);
    expect(await portRules(node.container, freePort), 'the orphan\'s own port is still allowed').to.deep.equal([]);
    expect(await portRules(node.container, installedPort), 'the installed app\'s port was denied').to.not.be.empty;
  });

  it('leaves the installed app and the container the node operator runs as they were', async () => {
    // the removal above is the canary: the sweep read the list these are in
    expect(removedOf(orphan, 0), 'fixture: no orphan was removed').to.not.be.empty;
    const running = (await inNode('docker ps --format "{{.Names}}"')).stdout.split('\n').map((line) => line.trim());
    expect(running, 'the operator\'s container').to.include(operatorContainer);
    expect(running, 'the installed app\'s container').to.include(`flux${installed}_${installed}`);
    expect(await dbClient(NODE + 1).localApp(installed), 'the installed app\'s row').to.not.equal(null);
  });

  it('tells the network of a removal only for an orphan the node is listed for', async function test() {
    this.timeout(300000);
    const listed = `e2eorphanlisted${stamp}`;
    const unlisted = `e2eorphanunlisted${stamp}`;
    const nodeAddress = socketAddr(NODE + 1);

    // Held once a cycle has stored its announcement, which drops a row this
    // node does not name; the rows below come after it.
    const heldFrom = node.getLastEventId();
    await node.holdCheckpoint(ANNOUNCEMENT);
    await node.waitForEvent('checkpoint:held', (d) => d.name === ANNOUNCEMENT, 120000, { afterId: heldFrom });
    await dbClient(NODE + 1).seedAppLocation({ name: listed, ip: nodeAddress, hash: 'e2eorphanhash' });
    expect(await dbClient(NODE + 1).appLocationAt(listed, nodeAddress), 'fixture: the node is not listed for the app').to.not.equal(null);

    const mark = node.getLastEventId();
    // eslint-disable-next-line no-restricted-syntax
    for (const appName of [listed, unlisted]) {
      // eslint-disable-next-line no-await-in-loop
      await plantOrphanVolume(node.container, appName, 'web');
      // eslint-disable-next-line no-await-in-loop
      await plantOrphanNetwork(node.container, appName);
      // eslint-disable-next-line no-await-in-loop
      await plantOrphanContainers(node.container, appName, image, [{ component: 'web', labelled: true }]);
    }

    const { data: found } = await node.waitForEvent('app:orphanFound', (d) => d.name === listed, 4 * SWEEP_MS + 60000, { afterId: mark });
    expect(found.announce, 'the sweep did not mean to tell the network').to.equal(true);
    await node.releaseCheckpoint(ANNOUNCEMENT);
    await waitForRemoval(listed, [orphanAppId(listed, 'web')], mark);
    await waitForRemoval(unlisted, [orphanAppId(unlisted, 'web')], mark);

    // The node records a removal it sends before sending it.
    const removedNames = async (nodeNum) => (await dbClient(nodeNum).getAppStateEvents({ ip: nodeAddress, type: 'appremoved' }))
      .flatMap((event) => event.removedNames);
    const sent = await removedNames(NODE + 1);
    expect(sent, 'the node did not tell the network it removed the app it was listed for').to.include(listed);
    expect(sent, 'the node told the network it removed an app it was not listed for').to.not.include(unlisted);
    await waitFor(async () => (await removedNames(PEER + 1)).includes(listed), {
      timeout: 60000, interval: 1000, label: 'a peer holds the removal',
    });
  });
});
