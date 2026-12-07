/*
 * Residential node evacuation: how a node classifies its own connection, and how
 * a residential node without attestation drains its apps and only then goes into
 * DOS.
 *
 * Classification runs on a fleet of five (residential-fleet.js): node 1
 * residential by its operator, node 2 an attested data centre, node 3 decided by
 * the published table alone, node 5 published residential with hosting evidence
 * of its own.
 *
 * Evacuation runs on a fleet of three, every app held by every node, on the
 * harness clock: each handback turn is reached by moving the clock to it
 * (driveOwnedTurns). Standing down as the elected primary, a stand-down that
 * cannot finish and one holder at a time are suites 2107-2109.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { dbClient } from '../framework/db-client.js';
import {
  advanceBlocks, startTicker, stopTicker, setSystemSecure, clearSystemSecure,
} from '../framework/daemon-control.js';
import {
  waitForDaemonReady, waitForAppInstalled, waitForSpawnerBlocked, waitFor, waitForResidentialDecision,
} from '../framework/wait.js';
import { setNoPeerData, setPeerHasData, setSynced } from '../framework/syncthing-control.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import {
  subnet, TARGET, TABLE_DECIDED, VETOING,
  bootResidentialFleet, seedApp, whenGone, returnToService, elapseSettleWindow, retireSeededApps, expectHoldsOnly,
  driveOwnedTurns,
} from '../framework/residential-fleet.js';
import { afterTeardown } from '../framework/teardown-hook.js';

describe('Residential node evacuation: classification', function () {
  let env;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(600000);
    env = await bootResidentialFleet(this);
  });

  afterTeardown(async function () {
    await clearSystemSecure().catch(() => {});
    await stopTicker().catch(() => {});
    if (env) await env.teardown();
  });

  it('classifies the node RESIDENTIAL from the operator, not the registrant org', async function () {
    this.timeout(120000);
    // The node stores what it observed; the verdict also needs the published
    // table and is reached when asked.
    await waitFor(async () => {
      const geo = await dbClient(TARGET).geolocation();
      return geo?.networkEvidence?.classification === 'RESIDENTIAL';
    }, { timeout: 90000, label: 'node 1 observes itself on an access network' });

    const geo = await dbClient(TARGET).geolocation();
    expect(geo.networkEvidence.evidenceAgainst).to.be.empty;
    expect(geo.networkEvidence.evidenceFor).to.not.be.empty;
    // The org names a reseller: the classifier reads the operator.
    expect(geo.geolocation.org).to.equal('Some Reseller Ltd');
  });

  it('leaves an attested data-centre node alone', async function () {
    this.timeout(120000);
    const geo = await dbClient(2).geolocation();
    expect(geo.networkEvidence.classification).to.equal('DATACENTER');
    const info = await env.clients[1].get('/flux/info');
    expect(info.data.flux.dos.dosState).to.be.below(100);
  });

  it('takes the published verdict where the node has nothing of its own to go on', async function () {
    this.timeout(120000);
    await waitFor(async () => {
      const geo = await dbClient(TABLE_DECIDED).geolocation();
      return geo?.networkEvidence != null;
    }, { timeout: 90000, label: 'node 3 gathers its evidence' });

    // Its own reading is UNKNOWN, so a RESIDENTIAL verdict can only come from the table.
    const geo = await dbClient(TABLE_DECIDED).geolocation();
    expect(geo.networkEvidence.classification).to.equal('UNKNOWN');
    expect(geo.networkEvidence.evidenceFor).to.be.empty;
    expect(geo.networkEvidence.evidenceAgainst).to.be.empty;

    // Attestation alone exempts a node, so it is withdrawn and the verdict alone decides.
    const client = env.clients[TABLE_DECIDED - 1];
    const anchor = client.getLastEventId();
    await setSystemSecure(subnet.nodeIp(TABLE_DECIDED), false);
    const decision = await waitForResidentialDecision(client, (d) => d.arcaneOs === false, 60000, { afterId: anchor });
    expect(decision.data.source, 'the verdict did not come from the published table').to.equal('published-table');
    expect(decision.data.classification).to.equal('RESIDENTIAL');
    expect(decision.data.enforce, 'a node the table decides residential, withdrawn, is enforced').to.equal(true);
  });

  it('declines a published verdict its own address contradicts', async function () {
    this.timeout(120000);
    await waitFor(async () => {
      const geo = await dbClient(VETOING).geolocation();
      return geo?.networkEvidence != null;
    }, { timeout: 90000, label: 'node 5 gathers its evidence' });

    // Published residential, with hosting evidence about itself.
    const geo = await dbClient(VETOING).geolocation();
    expect(geo.networkEvidence.evidenceAgainst).to.not.be.empty;

    // Withdrawn, so the veto is the only thing keeping it out of enforcement.
    await setSystemSecure(subnet.nodeIp(VETOING), false);
    // A veto lands the node in CONFLICTED, which enforces nothing; source names the veto.
    const decision = await waitForResidentialDecision(
      env.clients[VETOING - 1], (d) => d.source === 'node-veto', 60000,
    );
    expect(decision.data.classification, 'a vetoed verdict is CONFLICTED').to.equal('CONFLICTED');
    expect(decision.data.enforce, 'and CONFLICTED enforces nothing').to.equal(null);

    expect(await dbClient(VETOING).residentialMarker(), 'a vetoing node must not start a settling window').to.equal(null);
    const after = await env.clients[VETOING - 1].get('/flux/info');
    expect(after.data.flux.dos.dosState).to.be.below(100);
  });
});

describe('Residential node evacuation', function () {
  let env;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(600000);
    env = await bootResidentialFleet(this, { nodes: 3, harnessClock: true });
  });

  afterTeardown(async function () {
    await clearSystemSecure().catch(() => {});
    await stopTicker().catch(() => {});
    if (env) await env.teardown();
  });

  it('leaves a residential node alone while it is still attested', async function () {
    this.timeout(300000);
    const info = await env.clients[TARGET - 1].get('/flux/info');
    expect(info.data.flux.dos.dosState).to.be.below(100);
    // An attested residential node reports no staging at all.
    expect(info.data.flux.dosStaging).to.equal(null);

    await seedApp(env, 'residentapp', { instances: env.nodeCount });
    await advanceBlocks(3);
    await waitForAppInstalled(env.clients[TARGET - 1], 'residentapp', 240000);
    await expectHoldsOnly(env, TARGET, 'residentapp');
  });

  it('stops taking new apps the moment attestation is withdrawn, deleting nothing', async function () {
    this.timeout(300000);
    await setSystemSecure(subnet.nodeIp(TARGET), false);
    await waitForSpawnerBlocked(env.clients[TARGET - 1], 'placement_hold', 120000);

    const info = await env.clients[TARGET - 1].get('/flux/info');
    expect(info.data.flux.dos.dosState).to.be.below(100);
    expect(info.data.flux.dosStaging).to.equal('HOLD');
    const installed = await env.clients[TARGET - 1].get('/apps/installedapps');
    expect(installed.data.map((a) => a.name)).to.include('residentapp');
  });

  it('hands the app back once the settling window has passed', async function () {
    this.timeout(600000);
    expect(await dbClient(TARGET).residentialMarker(), 'the settling window should be running').to.not.be.null;
    await elapseSettleWindow(TARGET);

    // The stage moves when the window is served, before any app has moved.
    await waitFor(async () => {
      const staged = await env.clients[TARGET - 1].get('/flux/info');
      return staged?.data?.flux?.dosStaging === 'EVACUATE';
    }, { timeout: 120000, interval: 2000, label: 'the node reports it is evacuating' });
    const stillHeld = await env.clients[TARGET - 1].get('/apps/installedapps');
    expect(stillHeld.data.map((a) => a.name), 'the stage moved only after the app had gone').to.include('residentapp');

    // The app goes, and only then does DOS land: both read from one event
    // stream, whose ids are ordered.
    const client = env.clients[TARGET - 1];
    const anchor = client.getLastEventId();
    const removed = () => client.getEventBuffer()
      .find((e) => e.id > anchor && e.event === 'app:removed' && e.data?.name === 'residentapp');
    await driveOwnedTurns(env, [TARGET], async () => removed() !== undefined, { label: 'node 1 hands residentapp back' });
    // DOS is applied on the residential tick's own timer, with the chain stopped.
    const dosEvent = await client.waitForEvent('dos:changed', (d) => d.dosState >= 100, 120000, { afterId: anchor });
    expect(dosEvent.id, 'DOS landed before the app was handed back').to.be.above(removed().id);

    // The installed-apps record is dropped after app:removed is published.
    await whenGone(env, TARGET, 'residentapp', 120000);
    await startTicker();
  });

  it('the app survives the departure on every other host', async function () {
    this.timeout(300000);
    // Every node already runs the app, so no replacement is placed here: the
    // departure reaching the rest of the fleet is what is waited for.
    const targetIp = subnet.nodeIp(TARGET);
    await waitFor(async () => !(await dbClient(2).getAppLocations('residentapp'))
      .map((l) => l.ip.split(':')[0]).includes(targetIp), {
      timeout: 240000, label: 'the departure reaches the other nodes',
    });
    expect((await dbClient(2).getAppLocations('residentapp')).length).to.be.at.least(env.nodeCount - 1);
  });

  it('goes into DOS only once it holds nothing', async function () {
    this.timeout(300000);
    await waitFor(async () => (await env.clients[TARGET - 1].get('/apps/installedapps')).data.length === 0,
      { timeout: 240000, label: 'node 1 empties' });
    await waitFor(async () => (await env.clients[TARGET - 1].get('/flux/info')).data.flux.dos.dosState >= 100,
      { timeout: 120000, label: 'node 1 enters DOS after emptying' });
    const info = await env.clients[TARGET - 1].get('/flux/info');
    expect(info.data.flux.dos.dosMessage).to.contain('Residential node not running ArcaneOS');
  });

  it('releases the node the moment it becomes attested', async function () {
    this.timeout(300000);
    await setSystemSecure(subnet.nodeIp(TARGET), true);
    await waitFor(async () => (await env.clients[TARGET - 1].get('/flux/info')).data.flux.dos.dosState < 100,
      { timeout: 120000, label: 'node 1 leaves DOS once attested' });
    // The settling window goes with the verdict: a node that loses attestation
    // again serves a whole window.
    await waitFor(async () => (await dbClient(TARGET).residentialMarker()) === null,
      { timeout: 60000, label: 'the settling marker is torn down with the verdict' });
  });

  it('will not hand back a stateful app while no peer demonstrably holds its data', async function () {
    this.timeout(600000);
    // s: mounts: the volume is the product.
    await retireSeededApps(env);
    await seedApp(env, 'worldapp', { instances: env.nodeCount, containerData: 's:/appdata' });
    // A synced component starts once its folder is declared and a peer holds it.
    await setSynced({ folder: 'fluxworldapp_worldapp' });
    await setPeerHasData({ folder: 'fluxworldapp_worldapp' });
    await advanceBlocks(3);
    await waitForAppInstalled(env.clients[TARGET - 1], 'worldapp', 300000);
    // At full strength first: a short app is refused before its data is asked about.
    await waitFor(async () => (await dbClient(2).getAppLocations('worldapp')).length >= env.nodeCount,
      { timeout: 300000, label: 'worldapp reaches its instance count across the fleet' });
    await expectHoldsOnly(env, TARGET, 'worldapp');

    await setNoPeerData({ folder: 'fluxworldapp_worldapp' });
    await setSystemSecure(subnet.nodeIp(TARGET), false);
    await waitFor(async () => (await dbClient(TARGET).residentialMarker()) !== null,
      { timeout: 120000, label: 'the settling window starts again' });
    await elapseSettleWindow(TARGET);

    const client = env.clients[TARGET - 1];
    const anchor = client.getLastEventId();
    const since = (name, predicate) => client.getEventBuffer()
      .filter((e) => e.id > anchor && e.event === name && e.data?.appName === 'worldapp' && predicate(e.data));
    const refusals = () => since('giveUp:safety', (d) => d.safe === false);
    await driveOwnedTurns(env, [TARGET], async () => refusals().length > 0, { label: 'node 1 judges worldapp in its turn' });
    await startTicker();
    const [verdict] = refusals();

    // A pass wanted the app, and the data gate stopped it.
    const considered = since('giveUp:considered', (d) => d.giveUp === true && d.reason === 'EVACUATION')
      .filter((e) => e.id < verdict.id);
    expect(considered, 'no pass wanted worldapp before the gate refused it').to.not.be.empty;
    expect(verdict.data.detail).to.contain('fluxworldapp_worldapp');
    const installed = await client.get('/apps/installedapps');
    expect(installed.data.map((a) => a.name)).to.include('worldapp');
  });

  it('hands the stateful app back once a peer holds it in full', async function () {
    this.timeout(600000);
    await setPeerHasData({ folder: 'fluxworldapp_worldapp' });
    const client = env.clients[TARGET - 1];
    const anchor = client.getLastEventId();
    await driveOwnedTurns(env, [TARGET], async () => client.getEventBuffer()
      .some((e) => e.id > anchor && e.event === 'app:removed' && e.data?.name === 'worldapp'), {
      label: 'node 1 hands worldapp back',
    });
    await startTicker();
    await whenGone(env, TARGET, 'worldapp', 120000);
    const locations = await dbClient(2).getAppLocations('worldapp');
    expect(locations.map((l) => l.ip.split(':')[0])).to.not.include(subnet.nodeIp(TARGET));
  });

  it('keeps the settling clock across a restart, so restarting cannot postpone the drain', async function () {
    this.timeout(600000);
    await retireSeededApps(env);
    await returnToService(env, TARGET);
    // A node holding nothing goes straight to DOS and never starts a window.
    await seedApp(env, 'clockapp', { instances: env.nodeCount });
    await advanceBlocks(3);
    await waitForAppInstalled(env.clients[TARGET - 1], 'clockapp', 300000);
    await expectHoldsOnly(env, TARGET, 'clockapp');

    await setSystemSecure(subnet.nodeIp(TARGET), false);
    await waitFor(async () => (await dbClient(TARGET).residentialMarker()) !== null,
      { timeout: 120000, label: 'the settling window starts' });
    await waitFor(async () => ((await dbClient(TARGET).residentialMarker()).observedMs || 0) > 0,
      { timeout: 120000, label: 'the node has accrued observed time' });
    const before = await dbClient(TARGET).residentialMarker();

    await env.restartNode(TARGET - 1);
    await waitForDaemonReady(env.clients[TARGET - 1]);
    // The placement hold is published by the pass that rewrites the marker, so
    // the restarted node's residential service has run.
    await waitForSpawnerBlocked(env.clients[TARGET - 1], 'placement_hold', 180000);
    const after = await dbClient(TARGET).residentialMarker();
    expect(after.residentialSince).to.eql(before.residentialSince);
    expect(after.observedMs).to.be.at.least(before.observedMs);
  });
});
