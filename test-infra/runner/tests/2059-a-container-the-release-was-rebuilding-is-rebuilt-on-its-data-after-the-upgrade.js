// upgrades-from: release
// weight: heavy
/*
 * A container the release removed to rebuild it on its network, and had not made again
 * when its node was upgraded, is made on the data its component has. Its absence is not
 * called tampering, and the app stays through a recreate that fails.
 *
 * The release removes a running container that stays off its network for a minute, records
 * the removal as its own, and pulls the image to make the container again. The node is
 * refused by the registry, so the release fails that and leaves the container absent; the
 * state is the release's own. A FluxOS restart gives the release its first look at the
 * container, as a node's sweeps are an hour apart on production's location timings.
 *
 * The registry still refuses the upgraded node's first recreate, and is let back after it.
 *
 * Node 2 runs this tree throughout: the image the subject is upgraded to.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import {
  answerOnPort, appContainer, appNetwork, containerState, disconnectFrom, listenerComponent, pushListener,
} from '../framework/app-networks.js';
import { refuseRegistry } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { getAppContainerId, restartFluxos } from '../framework/container.js';
import { contentOf, seedFolderFile } from '../framework/volume-fixture.js';
import { waitFor, waitForReconcileActuated } from '../framework/wait.js';
import { PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));
const SUBJECT = 1;
const THIS_TREE = 2;
const DATA = 'what the app saved';

describe('a container the release was rebuilding', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2erebuild${Date.now()}`;
  const identifier = `web_${appName}`;
  const container = appContainer(appName, 'web');
  let port;
  let file;
  let letRegistryBack;

  const client = () => env.clients[SUBJECT];
  const node = () => client().container;
  const actuated = (action, from, timeout) => waitForReconcileActuated(client(), identifier, action, timeout, { afterId: from });
  const tampering = async () => (await dbClient(SUBJECT + 1).tamperingEvents(appName)).map((e) => e.eventType);

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      nodeImageTags: { [SUBJECT]: BASE_TAG },
      configOverrides: { fluxapps: { ...PRODUCTION_LOCATION_EXPIRIES, crashBackoffDelaysMs: [0, 5000] } },
    });
    await bootAndPeer(env);
    const app = await buildSeedableApp({
      env, name: appName, instances: 1, compose: [listenerComponent('web', await pushListener('e2enetlistener'))],
    });
    [port] = app.spec.compose[0].ports;
    const installed = client().getLastEventId();
    await installOnNodes(env, app, [SUBJECT]);
    await actuated('firstRunProven', installed, 180000);
    file = await seedFolderFile(node(), container, 'saved.txt', DATA);

    letRegistryBack = await refuseRegistry(node());
    await disconnectFrom(node(), appNetwork(appName), container);
    const from = client().getLastEventId();
    await restartFluxos(node());
    await actuated('networkHealRecreateFailed', from, 300000);
    expect(await getAppContainerId(node(), appName, 'web'), 'fixture: the release removed the container').to.not.be.ok;
    expect(await contentOf(node(), file), 'fixture: its data is there').to.equal(DATA);
    expect(await tampering(), 'fixture: the release calls it no tampering').to.not.include('container_vanished');
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('is rebuilt on its data, and the app is kept through a recreate that fails', async function () {
    this.timeout(600000);
    const from = client().getLastEventId();
    await env.upgradeNode(SUBJECT, { tag: env.nodeImageTag(THIS_TREE) });
    const settled = await client().waitForEvent('boot:settled', () => true, 300000, { afterId: from });
    const failed = await actuated('recreateFailedKept', settled.id, 120000);
    expect(await dbClient(SUBJECT + 1).localAppNames(), 'the app is still installed').to.include(appName);
    await letRegistryBack();

    await actuated('recreated', failed.id, 180000);
    await actuated('started', failed.id, 60000);
    await waitFor(async () => await answerOnPort(node(), port) === identifier, {
      timeout: 60000, interval: 1000, label: 'the app answers on its port',
    });
    expect(await contentOf(node(), file)).to.equal(DATA);
    expect(Object.keys((await containerState(node(), container)).networks)).to.deep.equal([appNetwork(appName)]);
    expect(await tampering(), 'its absence is not tampering').to.not.include('container_vanished');
  });
});
