// weight: heavy
/*
 * An update adding a component whose image has no build for this node's
 * architecture is declined before anything is torn down, and the node hands the
 * app back.
 *
 * Three nodes hold one app. The owner's update adds a component, extra, whose tag
 * is moved to an s390x image once the update is delivered (the nodes' admission
 * checks an update's images as it arrives). Each node's update pass checks every
 * image the update installs before it touches the app, finds extra has no build
 * for amd64, and declines the update: the app keeps running at the specification
 * it runs, and nothing is recorded as tampering. The give-up pass finds the
 * registered specification is one the node cannot run and hands the app back as
 * UNSUITED, by the turn rule a misplaced or outgrown app leaves by. Every give-up
 * pass is held at its start until every holder has declined, so the declines are
 * read on holders that still run the app.
 *
 * A registry that does not answer leaves the app for a later pass and hands
 * nothing back; this fleet cannot fail the registry for one image after an update
 * is admitted, so that half is unit-tested.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableUpdate } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, waitForInstanceCount, installedInstanceIndices } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { getAppContainerId } from '../framework/container.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { dbClient } from '../framework/db-client.js';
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

describe('2020: an update adding a component this node cannot run is declined and the app handed back', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const appName = `e2eaddarch${stamp}`;
  const extraRepo = `${appName}x`;
  let app;
  let updated;
  let since;
  let afterUpdate;
  const containers = [];

  const eventsOf = (index, name, predicate) => env.clients[index].getEventBuffer()
    .filter((e) => e.id > afterUpdate[index] && e.event === name && predicate(e.data));
  const declinedUnrunnable = (index) => eventsOf(index, 'app:updateDeclined', (d) => d.name === appName && d.hash === updated.hash && d.unrunnable === true).length > 0;
  const gaveUpUnsuited = (index) => eventsOf(index, 'giveUp:considered', (d) => d.appName === appName && d.reason === 'UNSUITED' && d.giveUp === true).length > 0;

  before(async function () {
    this.timeout(600000);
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

    app = await seedApp(env, appName, { instances: NODES });
    await waitForInstanceCount(env, appName, NODES, { timeout: 300000 });
    await Promise.all(HOLDERS.map(async (index) => {
      containers[index] = await getAppContainerId(env.clients[index].container, appName, appName);
    }));
    expect(containers.every(Boolean), 'fixture: a holder runs no container').to.equal(true);

    await Promise.all(HOLDERS.map((i) => env.clients[i].holdCheckpoint(GIVEUP_BEFORE_PASS)));
    await pushImage(extraRepo, 'v1');
    updated = await buildSeedableUpdate(app, (spec) => {
      spec.compose.push({
        ...spec.compose[0],
        name: 'extra',
        description: 'a component whose image has no build for this node',
        repotag: `${REGISTRY_REPO_HOST}/${extraRepo}:v1`,
        containerPorts: [],
      });
    });
    since = Date.now();
    await deliverApp(env, updated, HOLDERS);
    afterUpdate = env.clients.map((client) => client.getLastEventId());
    await pushImage(extraRepo, 'v1', 'another architecture', { architecture: 's390x' });
    await stopTicker();
  });

  afterTeardown(async function () {
    await Promise.all((env?.clients ?? []).map((client) => client?.releaseCheckpoint(GIVEUP_BEFORE_PASS).catch(() => {})));
    await env?.teardown();
  });

  it('every holder declines the update before touching the app, and runs it as it was', async function () {
    allowFromNow(this, 900000);
    await driveUntil(HOLDERS.map((i) => env.clients[i]), async () => HOLDERS.every(declinedUnrunnable), {
      blocks: UPDATE_PASS_BLOCKS, label: 'every holder declines the update as one it cannot run',
    });
    // eslint-disable-next-line no-restricted-syntax
    for (const index of HOLDERS) {
      const node = env.clients[index].container;
      // eslint-disable-next-line no-await-in-loop
      expect(await getAppContainerId(node, appName, appName), `node ${index} replaced the component it runs`).to.equal(containers[index]);
      // eslint-disable-next-line no-await-in-loop
      expect(await getAppContainerId(node, appName, 'extra'), `node ${index} installed the component it cannot run`).to.equal(null);
      // eslint-disable-next-line no-await-in-loop
      expect((await dbClient(index + 1).localApp(appName))?.hash, `node ${index} took the specification it declined`).to.equal(app.hash);
      // eslint-disable-next-line no-await-in-loop
      const vanished = (await dbClient(index + 1).tamperingEvents(appName))
        .filter((e) => e.eventType === 'container_vanished' && Date.parse(e.lastSeen) >= since);
      expect(vanished, `node ${index} recorded the update as tampering`).to.have.lengthOf(0);
    }
  });

  it('a holder hands the app back as UNSUITED, in its turn', async function () {
    const waitMs = departureWaitMs(HOLDERS.map((i) => i + 1), NODES);
    allowFromNow(this, waitMs + 240000);
    await Promise.all(HOLDERS.map((i) => env.clients[i].releaseCheckpoint(GIVEUP_BEFORE_PASS)));
    // A holder that decides on its turn while its update pass holds the app is
    // refused and leaves it to a later turn: the one that hands it back is the
    // one that removes it.
    let departed;
    await driveUntil(HOLDERS.map((i) => env.clients[i]), async () => {
      departed = HOLDERS.find((i) => eventsOf(i, 'app:removed', (d) => d.name === appName).length > 0);
      return departed !== undefined;
    }, { timeoutMs: waitMs, label: `a holder hands ${appName} back` });
    expect(gaveUpUnsuited(departed), `node ${departed} removed ${appName} without giving it up as unsuited`).to.equal(true);
    await driveUntil(env.clients[HOLDERS.find((i) => i !== departed)], async () => !(await installedInstanceIndices(env, appName)).includes(departed), {
      timeoutMs: 120000, label: `node ${departed} no longer holds ${appName}`,
    });
  });
});
