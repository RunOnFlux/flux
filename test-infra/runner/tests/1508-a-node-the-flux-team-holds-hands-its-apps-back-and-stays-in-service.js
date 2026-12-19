/*
 * A node a group of the signed `teamholds` policy document names is held: it takes no
 * new app and hands the apps it holds back in its turns, while it stays in service,
 * and publishes the hold in /run/fluxos/teamhold.json. A group with
 * `outOfService: true` takes it out of service at once, apps and all. It is released
 * when the group leaves the document, and at the height the group holds until.
 *
 * Three nodes, every one holding the app, on the harness clock: the held node's
 * hand-back turn is reached by moving the clock to it (driveOwnedTurns). The bundle
 * reaches the nodes as production's does: node 1 polls the published source and the
 * others adopt it from their peers. The group names node 2 by its listed address;
 * node 3 adopts the same bundle and is named by none.
 *
 * The safety check every hand-back passes is the residential evacuation's, proven
 * for a stateful app there (55, 2107-2109); this suite proves a team hold reaches it.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { dbClient } from '../framework/db-client.js';
import {
  advanceBlocks, getState, startTicker, stopTicker,
} from '../framework/daemon-control.js';
import { setPolicyDocuments } from '../framework/external-http-control.js';
import { execInContainer } from '../framework/container.js';
import { waitFor, waitForAppInstalled, waitForDosChanged } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import {
  subnet, bootHandbackFleet, seedApp, expectHoldsOnly, driveOwnedTurns, whenGone,
} from '../framework/residential-fleet.js';

const NODES = 3;
// 1-based. Never node 1: every backward arc wraps onto it, and it polls the source.
const HELD = 2;
const UNNAMED = 3;
const SOURCE_INDEX = 0;

const APP = `e2eteamhold${Date.now()}`;
const SECOND_APP = `e2eteamholdb${Date.now()}`;
const MESSAGE = 'This node loses most of the packets sent to it.';
const CONTACT = 'https://discord.gg/runonflux';
// Far past any height this suite reaches.
const FAR_BLOCKS = 100000;

const ADOPT_WAIT_MS = 90000;

describe('a node the Flux team holds hands its apps back and stays in service', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const client = (node) => env.clients[node - 1];
  const teamHold = async (node) => (await client(node).get('/flux/teamhold'))?.data;
  const dosState = async (node) => (await client(node).getDOSState())?.data;
  // The hold file as the node's other services read it; null when there is none.
  const holdFile = async (node) => {
    const { stdout } = await execInContainer(client(node).container, 'cat /run/fluxos/teamhold.json 2>/dev/null; true');
    return stdout.trim() ? JSON.parse(stdout) : null;
  };

  /**
   * Publishes the `teamholds` document and resolves once the held and the unnamed
   * node have each adopted the bundle carrying it.
   */
  async function publish(teamholds) {
    const marks = [HELD, UNNAMED].map((node) => client(node).getLastEventId());
    const { seq } = await setPolicyDocuments({ teamholds });
    expect(seq, 'the publish returned a sequence').to.be.a('number');
    await Promise.all([HELD, UNNAMED].map((node, i) => client(node).waitForEvent(
      'policy:bundleChanged',
      (d) => d.seq >= seq,
      ADOPT_WAIT_MS,
      { afterId: marks[i] },
    )));
  }

  function group(overrides = {}) {
    return {
      message: MESSAGE,
      contact: CONTACT,
      match: { ip: [subnet.nodeIp(HELD)] },
      ...overrides,
    };
  }

  async function heightNow() {
    return (await getState()).currentHeight;
  }

  before(async function () {
    this.timeout(600000);
    env = await bootHandbackFleet(this, {
      nodes: NODES,
      harnessClock: true,
      nodeConfigOverrides: { [SOURCE_INDEX]: { policy: { refreshIntervalMs: 5000 } } },
    });
    await seedApp(env, APP, { instances: NODES });
    await advanceBlocks(3);
    await Promise.all(env.clients.map((c) => waitForAppInstalled(c, APP, 300000)));
    await waitFor(async () => (await dbClient(UNNAMED).getAppLocations(APP)).length >= NODES,
      { timeout: 300000, label: `${APP} reaches its instance count across the fleet` });
    await expectHoldsOnly(env, HELD, APP);
  });

  afterTeardown(async function () {
    await setPolicyDocuments({ teamholds: null }).catch(() => {});
    await env?.teardown();
  });

  it('is held once a bundle naming it arrives, keeps its app and stays in service', async function () {
    this.timeout(300000);
    const mark = client(HELD).getLastEventId();
    await publish({ line: group({ untilHeight: (await heightNow()) + FAR_BLOCKS }) });

    await client(HELD).waitForEvent('placementHold:set', (d) => d.owner === 'teamHold', 60000, { afterId: mark });
    const hold = await teamHold(HELD);
    expect(hold).to.include({ held: true, outOfService: false });
    expect(hold.groups.map((g) => [g.group, g.message, g.contact, g.outOfService]))
      .to.deep.equal([['line', MESSAGE, CONTACT, false]]);
    const file = await holdFile(HELD);
    expect(file, 'the hold is published in /run/fluxos').to.include({ held: true, outOfService: false });
    expect(file.groups.map((g) => g.group)).to.deep.equal(['line']);
    expect(hold.apps, 'the held node reports the app it still holds').to.deep.equal([APP]);

    expect(client(HELD).getEventBuffer().filter((e) => e.id > mark && e.event === 'dos:changed' && e.data.dosState >= 100),
      'the hold took the node out of service').to.be.empty;
    expect((await dosState(HELD)).dosState).to.be.below(100);
    expect((await client(HELD).installedApps()).data.map((a) => a.name)).to.include(APP);
  });

  it('holds no node the group does not name', async function () {
    this.timeout(60000);
    // The unnamed node adopted the same bundle (publish waited for it).
    const hold = await teamHold(UNNAMED);
    expect(hold).to.include({ held: false });
    expect(hold.groups).to.deep.equal([]);
  });

  it('hands its app back in its turn, and the app runs on at the other nodes', async function () {
    this.timeout(600000);
    const anchor = client(HELD).getLastEventId();
    const since = (name, predicate) => client(HELD).getEventBuffer()
      .filter((e) => e.id > anchor && e.event === name && predicate(e.data ?? {}));
    const removed = () => since('app:removed', (d) => d.name === APP);
    await driveOwnedTurns(env, [HELD], async () => removed().length > 0, { label: `node ${HELD} hands ${APP} back` });
    await startTicker();

    const handedBack = since('giveUp:considered', (d) => d.appName === APP && d.giveUp === true);
    expect(handedBack.map((e) => e.data.reason), 'the pass gave it up for the hold').to.include('EVACUATION');
    expect(since('giveUp:safety', (d) => d.appName === APP && d.safe === true), 'the safety check passed it').to.not.be.empty;

    await whenGone(env, HELD, APP, 120000);
    const heldIp = subnet.nodeIp(HELD);
    await waitFor(async () => !(await dbClient(UNNAMED).getAppLocations(APP))
      .map((l) => l.ip.split(':')[0]).includes(heldIp), { timeout: 240000, label: 'the departure reaches the other nodes' });
    expect((await dbClient(UNNAMED).getAppLocations(APP)).length).to.equal(NODES - 1);
  });

  it('stays in service once empty, while its group is a hold', async function () {
    this.timeout(180000);
    const mark = client(HELD).getLastEventId();
    // Decided at every height: three blocks are three decisions on an empty node.
    await advanceBlocks(3);
    await waitFor(async () => (await teamHold(HELD))?.apps?.length === 0,
      { timeout: 60000, label: `node ${HELD} reports it holds no app` });
    const hold = await teamHold(HELD);
    expect(hold).to.include({ held: true, outOfService: false });
    expect(client(HELD).getEventBuffer().filter((e) => e.id > mark && e.event === 'dos:changed' && e.data.dosState >= 100),
      'an empty node under a hold group went out of service').to.be.empty;
  });

  it('goes out of service once its group says outOfService: true', async function () {
    this.timeout(300000);
    const mark = client(HELD).getLastEventId();
    await publish({ line: group({ untilHeight: (await heightNow()) + FAR_BLOCKS, outOfService: true }) });

    const dos = await waitForDosChanged(client(HELD), (d) => d.dosState >= 100, 90000, { afterId: mark });
    expect(dos.data.dosMessage).to.contain(MESSAGE).and.to.contain(CONTACT);
    expect(await teamHold(HELD)).to.include({ held: true, outOfService: true });
    expect(await holdFile(HELD)).to.include({ held: true, outOfService: true });
  });

  it('is released, and returns to service, when its group leaves the document', async function () {
    this.timeout(300000);
    const mark = client(HELD).getLastEventId();
    await publish({});

    await client(HELD).waitForEvent('placementHold:cleared', (d) => d.owner === 'teamHold', 60000, { afterId: mark });
    await waitForDosChanged(client(HELD), (d) => d.dosState < 100, 60000, { afterId: mark });
    expect(await teamHold(HELD)).to.include({ held: false, outOfService: false, since: null });
    expect(await holdFile(HELD), 'the released node removed its hold file').to.equal(null);
  });

  it('is released at the height its group holds until', async function () {
    this.timeout(300000);
    // Blocks come only when the case makes them, so the group is adopted below its height.
    await stopTicker();
    const mark = client(HELD).getLastEventId();
    const untilHeight = (await heightNow()) + 3;
    await publish({ line: group({ untilHeight }) });
    const set = await client(HELD).waitForEvent('placementHold:set', (d) => d.owner === 'teamHold', 60000, { afterId: mark });

    await advanceBlocks(3);
    const cleared = await client(HELD).waitForEvent('placementHold:cleared', (d) => d.owner === 'teamHold', 60000, { afterId: set.id });
    expect(cleared.id).to.be.above(set.id);
    expect(await teamHold(HELD)).to.include({ held: false });
    await startTicker();
  });

  it('goes out of service at once, with the app it holds, when its group says outOfService: true', async function () {
    this.timeout(600000);
    await seedApp(env, SECOND_APP, { instances: NODES });
    await advanceBlocks(3);
    await waitForAppInstalled(client(HELD), SECOND_APP, 300000);
    await expectHoldsOnly(env, HELD, SECOND_APP);

    const mark = client(HELD).getLastEventId();
    await publish({ cpu: group({ untilHeight: (await heightNow()) + FAR_BLOCKS, outOfService: true }) });
    const dos = await waitForDosChanged(client(HELD), (d) => d.dosState >= 100, 90000, { afterId: mark });
    expect(dos.data.dosMessage).to.contain(MESSAGE);
    const removed = await client(HELD).waitForEvent('app:removed', (d) => d.name === SECOND_APP, 120000, { afterId: mark });
    expect(removed.id, 'the app was removed once the node was out of service').to.be.above(dos.id);

    await publish({});
    await waitForDosChanged(client(HELD), (d) => d.dosState < 100, 60000, { afterId: removed.id });
  });
});
