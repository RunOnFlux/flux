/*
 * A loose app its region cannot hold at its instance count is filled from outside the
 * region, once its region has had the first chance.
 *
 * Three nodes, one of them placed in FR by the table before the app exists, and an app
 * with no synced data wanting three, pinned to DE, described geolocationMode:loose.
 * The two DE nodes take it; the FR node defers it (outside_region), and when the
 * deferral ends with the app still short, takes the third copy.
 *
 * Not here: a keep or strict app, which a node outside its region never takes; that
 * is unit-tested.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import {
  bootAndPeer, installedInstanceIndices, seedSpawnerApp, waitForInstanceCount,
} from '../framework/reconciler-suite.js';
import { publishLocationTable, resetLocationTable, waitForLocationTableEverywhere } from '../framework/location-table.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const subnet = getSubnetConfig();
const NODES = 3;
const OUTSIDE = 2;
const PIN = ['acEU_DE'];
const TICKING_NODE = 0;

describe('4803: a loose app is filled from outside its region', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2eloose${Date.now()}`;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      locationTable: { domains: 1 },
      nodeConfigOverrides: { [TICKING_NODE]: { policy: { refreshIntervalMs: 15000 } } },
      configOverrides: { fluxapps: { minOutgoing: 1, minIncoming: 1 } },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await waitForLocationTableEverywhere(env);
    await publishLocationTable(env, { domains: 1, countryByIp: { [subnet.nodeIp(OUTSIDE + 1)]: 'FR' } });
  });

  afterTeardown(async function () {
    await resetLocationTable(env);
    await env?.teardown();
  });

  it('takes the copy its region has no room for on a node outside it, after deferring it', async function () {
    this.timeout(900000);
    const mark = env.clients[OUTSIDE].getLastEventId();
    await seedSpawnerApp(env, await buildSeedableApp({
      env,
      name: appName,
      instances: NODES,
      geolocation: PIN,
      description: 'geolocationMode:loose',
    }));

    await waitForInstanceCount(env, appName, NODES, { timeout: 600000 });
    expect(await installedInstanceIndices(env, appName)).to.include(OUTSIDE);
    const deferred = env.clients[OUTSIDE].getEventBuffer().find((e) => e.id > mark && e.event === 'spawner:deferred'
      && e.data?.appName === appName && e.data?.reason === 'outside_region');
    expect(deferred, 'the node outside the region deferred the app first').to.not.equal(undefined);
  });
});
