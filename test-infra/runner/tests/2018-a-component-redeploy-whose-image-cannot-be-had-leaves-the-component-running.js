// weight: medium
/*
 * A component redeploy whose image cannot be had leaves the component running, on
 * its data.
 *
 * App on node 1 runs one component, web, with a marker file on its volume. The
 * registry then points web's tag at an image built for an architecture the node
 * does not run, which the node refuses. The owner redeploys web softly, then hard:
 * each pulls the image before web comes down, is refused, and leaves web as it was -
 * the same container, running, the marker on its volume. Taken down first, web
 * would be left with no container, and the hard redeploy would have deleted its
 * data.
 *
 * The image update check never runs (its first check is a day away).
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { getAppContainerId, isAppContainerRunning } from '../framework/container.js';
import { seedFolderFile, folderVolumeRoot, contentOf } from '../framework/volume-fixture.js';
import { waitFor } from '../framework/wait.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
// in backup, beside appdata: the top folder of a volume takes no new entry
const MARKER = 'backup/marker';

describe('a component redeploy whose image cannot be had leaves the component running', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const appName = `e2ecompimg${stamp}`;
  const subject = () => env.clients[SUBJECT];
  const node = () => subject().container;
  const markerPath = () => `${folderVolumeRoot(`fluxweb_${appName}`)}/${MARKER}`;
  const markerText = `web data ${stamp}`;
  let web;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: { fluxapps: { imageUpdateInitialDelayMinMs: A_DAY_MS, imageUpdateInitialDelayMaxMs: A_DAY_MS + 1 } },
    });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [{
        name: 'web',
        description: 'a component whose tag moves to an image the node refuses',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [],
        domains: [],
        environmentParameters: [],
        commands: [],
        containerPorts: [],
        containerData: '/data',
        cpu: 0.1,
        ram: 100,
        hdd: 1,
        repoauth: '',
      }],
    });
    await installOnNodes(env, app, [SUBJECT]);
    await waitFor(async () => {
      web = await getAppContainerId(node(), appName, 'web');
      return Boolean(web);
    }, { timeout: 120000, interval: 2000, label: 'web runs' });
    await seedFolderFile(node(), `fluxweb_${appName}`, MARKER, markerText);
    await pushImage(appName, 'v1', 'another architecture', { architecture: 's390x' });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  // eslint-disable-next-line no-restricted-syntax
  for (const [kind, force] of [['soft', false], ['hard', true]]) {
    it(`a ${kind} redeploy leaves web running on its data`, async function () {
      this.timeout(300000);
      const ownerAuth = (await authenticate(subject().url, appOwnerKey())).zelidauth;

      // the redeploy's answer ends when the redeploy does
      const body = await subject().redeployComponent(appName, 'web', ownerAuth, { force });

      expect(await getAppContainerId(node(), appName, 'web'), `the ${kind} redeploy took web down for an image the node refused`).to.equal(web);
      expect(await isAppContainerRunning(node(), appName), 'web is not running').to.equal(true);
      expect(await contentOf(node(), markerPath()), `the ${kind} redeploy left web without its data`).to.equal(markerText);
      expect(body, `canary: the ${kind} redeploy did not reach the image the node refuses`).to.include('not supported');
    });
  }
});
