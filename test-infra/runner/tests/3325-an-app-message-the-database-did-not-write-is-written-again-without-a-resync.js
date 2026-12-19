/*
 * An app message the local database did not write is held and written again, and the app
 * database is current again once it is, with no resync. Held past the node's cap, the held
 * messages are dropped and the app database is synced again.
 *
 * A node runs an app and announces it every announce interval; the subjects store each
 * announcement in their location table. The next updates to a subject's location table
 * fail as a call that ran out of time does (failCommands, MaxTimeMSExpired): the
 * announcement that meets one is held, appMessagesWritten and appDatabase close, and the
 * subject writes it again a minute on, the database answering throughout. Subject B holds
 * at most one byte (fluxapps.heldAppMessagesMaxBytes), so its first held message is
 * dropped at once.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { failCommands } from '../framework/mongo-control.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODES = 4;
const SUBJECT = 1;
const SMALL_CAP_SUBJECT = 2;
const HOLDER = 3;
// Enough failed updates that an announcement meets one whatever else the subject writes.
const FAILED_UPDATES = 3;
// An announcement every announce interval, a held message written again a minute on.
const HELD_WITHIN_MS = 120000;
const WRITTEN_WITHIN_MS = 180000;

describe('an app message the database did not write is written again without a resync', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2eheldmsg${Date.now()}`;
  let holderIp;

  const client = (i) => env.clients[i];
  const failLocationUpdates = (i) => failCommands(i + 1, 'globalzelapps', 'zelappslocation', { commands: ['update'], times: FAILED_UPDATES });
  const rowAt = async (i) => dbClient(i + 1).appLocationAt(appName, holderIp);
  const eventsSince = (i, mark, name) => client(i).getEventBuffer().filter((e) => e.id > mark && e.event === name);
  const leftReady = (i, mark) => eventsSince(i, mark, 'orchestrator:stateChanged').filter((e) => e.data.from === 'READY');

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      nodeConfigOverrides: { [SMALL_CAP_SUBJECT]: { fluxapps: { heldAppMessagesMaxBytes: 1 } } },
    });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [{
        name: appName,
        description: 'announced by its holder',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: [80],
        containerData: '/tmp',
        cpu: 0.1,
        ram: 100,
        hdd: 1,
        repoauth: '',
      }],
    });
    await installOnNodes(env, app, [HOLDER]);
    holderIp = `${client(HOLDER).ip}:16127`;
    await Promise.all([SUBJECT, SMALL_CAP_SUBJECT].map((i) => waitFor(async () => Boolean(await rowAt(i)), {
      timeout: HELD_WITHIN_MS, interval: 2000, label: `node ${i} stores the holder's announcement`,
    })));
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('holds the announcement the database did not write, writes it again, and keeps the app database without a resync', async function () {
    this.timeout(HELD_WITHIN_MS + WRITTEN_WITHIN_MS + 60000);
    const subject = client(SUBJECT);
    const before = await rowAt(SUBJECT);
    const mark = subject.getLastEventId();
    const release = await failLocationUpdates(SUBJECT);
    let fired;
    try {
      const held = await subject.waitForEvent('appMessagesWritten:lost', () => true, HELD_WITHIN_MS, { afterId: mark });
      await subject.waitForEvent('appDatabase:lost', () => true, 10000, { afterId: mark });
      await subject.waitForEvent('appMessagesWritten:back', () => true, WRITTEN_WITHIN_MS, { afterId: held.id });
    } finally {
      fired = await release();
    }
    expect(fired, 'the failpoint failed an update').to.be.at.least(1);
    await waitFor(async () => (await subject.getTestState('orchestrator'))?.appDatabase === true, {
      timeout: 30000, interval: 1000, label: 'the app database is current again',
    });
    expect(new Date((await rowAt(SUBJECT)).broadcastedAt).getTime(), 'the held announcement was written')
      .to.be.above(new Date(before.broadcastedAt).getTime());
    expect(eventsSince(SUBJECT, mark, 'appMessages:dropped'), 'held messages were dropped').to.have.lengthOf(0);
    expect(leftReady(SUBJECT, mark), 'the app database was synced again').to.have.lengthOf(0);
  });

  it('drops the held messages past its cap, and syncs the app database again', async function () {
    this.timeout(HELD_WITHIN_MS + WRITTEN_WITHIN_MS + 60000);
    const subject = client(SMALL_CAP_SUBJECT);
    const mark = subject.getLastEventId();
    const release = await failLocationUpdates(SMALL_CAP_SUBJECT);
    try {
      await subject.waitForEvent('appMessages:dropped', () => true, HELD_WITHIN_MS, { afterId: mark });
    } finally {
      await release();
    }
    await subject.waitForEvent('orchestrator:stateChanged', (d) => d.from === 'READY', 30000, { afterId: mark });
    await waitFor(async () => (await subject.getTestState('orchestrator'))?.appDatabase === true, {
      timeout: WRITTEN_WITHIN_MS, interval: 2000, label: 'the app database is current again after its sync',
    });
  });
});
