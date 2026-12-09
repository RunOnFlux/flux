// weight: heavy
/*
 * A node hands back an app whose image it cannot run when the image's registry
 * asks an anonymous client to log in and sends Docker-Content-Digest with a
 * manifest HEAD only, as AWS ECR Public does: after the login the node reads the
 * tag's digest with a HEAD again.
 *
 * Three nodes hold one app, and every give-up pass is held at its start. The
 * owner's update adds a component, extra, from the registry under
 * REGISTRY_FAULTS_HOST, set to answer any request for extra's repository without
 * a token with a Bearer challenge, and every manifest GET without
 * Docker-Content-Digest; extra's tag is moved to an s390x image once the update
 * is delivered. Each holder's update pass declines the update as one it cannot
 * run. The give-up passes are released, and a holder hands the app back as
 * UNSUITED in its turn, having found with a HEAD after the login that the tag
 * still names the build it found.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableUpdate } from '../framework/seed-helper.js';
import { REGISTRY_FAULTS_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, waitForInstanceCount, installedInstanceIndices } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import {
  setRegistryFault, setRegistryLogin, clearRegistryFaults, registryFaultState,
} from '../framework/external-http-control.js';
import {
  PASS_PERIOD_BLOCKS, RESIDENTIAL_PACING, departureWaitMs, seedApp,
} from '../framework/residential-fleet.js';
import { allowFromNow } from '../framework/time-budget.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODES = 3;
const GIVEUP_BEFORE_PASS = 'giveUp:beforePass';
const HOLDERS = [0, 1, 2];
// three update passes at the longest period (suite 85)
const UPDATE_PASS_BLOCKS = 108;

describe('2037: an image whose registry asks for a login and sends its digest only on a HEAD is handed back as unrunnable', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const appName = `e2eheadlogin${stamp}`;
  const extraRepo = `${appName}x`;
  let updated;
  let afterUpdate;

  const client = (index) => env.clients[index];
  const eventsOf = (index, name, predicate) => client(index).getEventBuffer()
    .filter((e) => e.id > afterUpdate[index] && e.event === name && predicate(e.data));
  const declinedUnrunnable = (index) => eventsOf(index, 'app:updateDeclined',
    (d) => d.name === appName && d.hash === updated.hash && d.unrunnable === true).length > 0;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      tickerAutostart: false,
      configOverrides: {
        fluxapps: {
          // The give-up pass hangs off the last block of a burst; a cached height
          // refreshed at 1:1 with the block can keep the pass from landing.
          daemonInfoIntervalMs: 1000,
          removeFluxAppsPeriod: PASS_PERIOD_BLOCKS,
          handbackTurnMs: RESIDENTIAL_PACING.handbackTurnMs,
        },
      },
    });
    await bootAndPeer(env);

    const app = await seedApp(env, appName, { instances: NODES });
    await waitForInstanceCount(env, appName, NODES, { timeout: 300000 });

    await Promise.all(HOLDERS.map((i) => client(i).holdCheckpoint(GIVEUP_BEFORE_PASS)));
    await setRegistryLogin(extraRepo);
    await setRegistryFault(extraRepo, { on: 'manifests', withoutHeaders: ['Docker-Content-Digest'] });
    await pushImage(extraRepo, 'v1');
    updated = await buildSeedableUpdate(app, (spec) => {
      spec.compose.push({
        ...spec.compose[0],
        name: 'extra',
        description: 'a component from a registry that asks for a login and sends its digest on a HEAD only',
        repotag: `${REGISTRY_FAULTS_HOST}/${extraRepo}:v1`,
        containerPorts: [],
      });
    });
    await deliverApp(env, updated, HOLDERS);
    afterUpdate = env.clients.map((each) => each.getLastEventId());
    await pushImage(extraRepo, 'v1', 'another architecture', { architecture: 's390x' });
    await stopTicker();
    await driveUntil(HOLDERS.map(client), async () => HOLDERS.every(declinedUnrunnable), {
      blocks: UPDATE_PASS_BLOCKS, label: 'every holder declines the update as one it cannot run',
    });
    const manifestRequests = (await registryFaultState()).requests
      .filter((r) => r.path.startsWith(`/v2/${extraRepo}/manifests/`));
    const manifestGets = manifestRequests.filter((r) => r.method === 'GET' && !r.challenged);
    expect(manifestRequests.some((r) => r.challenged), 'fixture: no request for extra\'s manifest was asked to log in').to.equal(true);
    expect(manifestGets.length, 'fixture: no holder fetched extra\'s manifest through the faulted registry after a login').to.be.above(0);
    expect(manifestGets.every((r) => r.faulted), 'fixture: a manifest GET kept its digest').to.equal(true);
  });

  afterTeardown(async function () {
    await Promise.all((env?.clients ?? []).map((each) => each?.releaseAllCheckpoints().catch(() => {})));
    await clearRegistryFaults().catch(() => {});
    await env?.teardown();
  });

  it('a holder hands the app back as UNSUITED in its turn, finding the tag unchanged with a HEAD after the login', async function () {
    const waitMs = departureWaitMs(HOLDERS.map((i) => i + 1), NODES);
    allowFromNow(this, waitMs + 240000);
    await Promise.all(HOLDERS.map((i) => client(i).releaseCheckpoint(GIVEUP_BEFORE_PASS)));
    let departed;
    await driveUntil(HOLDERS.map(client), async () => {
      departed = HOLDERS.find((i) => eventsOf(i, 'app:removed', (d) => d.name === appName).length > 0);
      return departed !== undefined;
    }, { timeoutMs: waitMs, label: `a holder hands ${appName} back` });
    const checked = eventsOf(departed, 'giveUp:unrunnableImage', (d) => d.appName === appName).at(-1)?.data;
    expect(checked?.now, `node ${departed} read the tag as ${JSON.stringify(checked)}`).to.equal('unchanged');
    const loggedInHeads = (await registryFaultState()).requests
      .filter((r) => r.method === 'HEAD' && !r.challenged && r.path === `/v2/${extraRepo}/manifests/v1`);
    expect(loggedInHeads.length, 'no node read extra\'s tag with a HEAD after the login').to.be.above(0);
    expect(eventsOf(departed, 'giveUp:considered', (d) => d.appName === appName && d.reason === 'UNSUITED' && d.giveUp === true).length,
      `node ${departed} removed ${appName} without giving it up as unsuited`).to.be.above(0);
    await driveUntil(client(HOLDERS.find((i) => i !== departed)), async () => !(await installedInstanceIndices(env, appName)).includes(departed), {
      timeoutMs: 120000, label: `node ${departed} no longer holds ${appName}`,
    });
  });
});
