/*
 * An `s:` copy found receiving is not run while what its volume holds cannot be
 * established, and runs again once it can.
 *
 * Two nodes hold an `s:` app with data. The fleet's database stops answering for
 * longer than the absence grace: each holder stops its apps and sets their folders to
 * receive (3324), with nothing recorded of why. On one holder syncthing then gives no
 * status for the folder, so that node cannot say whether its volume holds what its
 * index lists. The database answers again. The other holder's folder sends and its
 * component runs: the canary that a holder is free to run the app again. The first
 * holder's folder stays receiving and its component is never started: the reconciler
 * leaves it for its folder to send, and the monitor says so once, pass after pass.
 * Once syncthing answers for the folder it sends, and its component runs.
 *
 * The syncthing stub: no real daemon leaves one folder without a status on request.
 * It moves no data, so nothing here shows what a running component's writes would
 * do to the folder; the unit tests have the branch's decisions.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer, installOnNodes, seedSyncScopedData } from '../framework/reconciler-suite.js';
import { holdCommands, releaseCommands } from '../framework/mongo-control.js';
import { isAppContainerRunning } from '../framework/container.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import {
  setSynced, setStatusUnreadable, folderType,
} from '../framework/syncthing-control.js';
import {
  waitFor, waitForUp, waitForDown, waitForFolderTakenOn,
} from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const CALL_TIMEOUT_MS = 10 * 1000;
const MAINTENANCE_CALL_TIMEOUT_MS = 20 * 1000;
// test-infra/config/shared.js fluxapps.absenceGraceS.
const LOSS_CONFIRM_MS = 30 * 1000;
const LOCATION_TTL_S = 300;
// A call held from the start of a hold fails within its bound and the retry of a read.
const LOST_WITHIN_MS = 3 * CALL_TIMEOUT_MS + 15000;
// The hold mongod applies: longer than the case holds for, so the case releases it.
const HOLD_MS = 10 * 60 * 1000;
const NOT_ESTABLISHED = 'not established';
const PASSES = 4;

const UNREAD = 1; // syncthing gives no status for its folder
const OTHER = 2;
const HOLDERS = [UNREAD, OTHER];

describe('an s: copy found receiving, what its volume holds not established', function () {
  let env;
  let held = false;
  dumpLogsOnFailure(() => env);

  const appName = `e2enotest${Date.now()}`;
  const identifier = `${appName}_${appName}`;
  const folder = `flux${identifier}`;
  const client = (node) => env.clients[node];
  const ip = (node) => getSubnetConfig().nodeIp(node + 1);
  const up = (node) => isAppContainerRunning(client(node).container, appName);
  const passesNotEstablished = () => client(UNREAD).getDecisionCount('syncthing:folderPass', folder, 'dataNotEstablished');
  const stopsSaid = (mark) => client(UNREAD).getEventBuffer().filter((e) => e.id > mark && e.event === 'reconciler:desiredChanged'
    && e.data?.identifier === identifier && e.data.state === 'stopped' && String(e.data.reason).includes(NOT_ESTABLISHED));
  const morePasses = async (count) => {
    const from = await passesNotEstablished();
    await waitFor(async () => (await passesNotEstablished()) >= from + count, {
      timeout: 120000, interval: 1000, label: `${count} more passes that could not establish what the volume holds`,
    });
  };

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: {
        database: {
          callTimeoutMs: CALL_TIMEOUT_MS,
          maintenanceCallTimeoutMs: MAINTENANCE_CALL_TIMEOUT_MS,
        },
        // A record outlives the loss, as it does in production: the node announces
        // nothing while its database is lost.
        fluxapps: { locationTtlS: LOCATION_TTL_S },
      },
    });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    const app = await buildSeedableSyncthingApp({ name: appName, mode: 's', instances: HOLDERS.length });
    // eslint-disable-next-line no-restricted-syntax
    for (const node of HOLDERS) {
      /* eslint-disable no-await-in-loop */
      const installed = client(node).getLastEventId();
      await installOnNodes(env, app, [node]);
      await waitForFolderTakenOn(client(node), identifier, 60000, { afterId: installed });
      await seedSyncScopedData(env, appName, node);
      await setSynced({ ip: ip(node), folder });
      /* eslint-enable no-await-in-loop */
    }
    // eslint-disable-next-line no-restricted-syntax
    for (const node of HOLDERS) {
      /* eslint-disable no-await-in-loop */
      await waitForUp(client(node), appName, `${appName} runs on node ${node}`, { timeout: 240000, interval: 3000 });
      await waitFor(async () => (await folderType(ip(node), folder)) === 'sendreceive', {
        timeout: 120000, interval: 2000, label: `the folder sends on node ${node}`,
      });
      /* eslint-enable no-await-in-loop */
    }
  });

  afterTeardown(async function () {
    if (held) await releaseCommands().catch(() => {});
    await env?.teardown();
  });

  it('is not started, on one word to the reconciler, while the other holder sends and runs again', async function () {
    this.timeout(LOST_WITHIN_MS + LOSS_CONFIRM_MS + 600000);
    const mark = client(UNREAD).getLastEventId();

    await holdCommands(HOLD_MS);
    held = true;
    try {
      // eslint-disable-next-line no-restricted-syntax
      for (const node of HOLDERS) {
        /* eslint-disable no-await-in-loop */
        await waitForDown(client(node), appName, `the app is stopped on node ${node}, its database lost`, { timeout: LOST_WITHIN_MS + LOSS_CONFIRM_MS + 90000 });
        await waitFor(async () => (await folderType(ip(node), folder)) === 'receiveonly', {
          timeout: 60000, interval: 1000, label: `fixture: the folder on node ${node} is left receiving`,
        });
        /* eslint-enable no-await-in-loop */
      }
      await setStatusUnreadable({ ip: ip(UNREAD), folder });
    } finally {
      await releaseCommands();
      held = false;
    }

    // The canary: a holder whose volume is read sends and runs again.
    await waitForUp(client(OTHER), appName, 'the app runs again on the other holder', { timeout: 300000, interval: 3000 });
    expect(await folderType(ip(OTHER), folder), 'the folder on the other holder').to.equal('sendreceive');

    // The monitor has found the folder so, or the component was started without it.
    await waitFor(async () => stopsSaid(mark).length > 0 || up(UNREAD), {
      timeout: 300000, interval: 1000, label: 'the monitor has found the folder receiving with what its volume holds not established',
    });
    expect(await up(UNREAD), 'the component runs while what its volume holds is not established').to.equal(false);
    await morePasses(PASSES);
    const starts = client(UNREAD).getEventBuffer().filter((e) => e.id > mark && e.event === 'reconciler:actuated'
      && e.data?.identifier === identifier && e.data.action === 'started');
    expect(starts.map((e) => e.data), 'starts of the component while what its volume holds was not established').to.deep.equal([]);

    expect(await up(UNREAD), `the component runs after ${PASSES} more passes`).to.equal(false);
    expect(await folderType(ip(UNREAD), folder), 'the folder, not established').to.equal('receiveonly');
    expect(stopsSaid(mark).map((e) => e.data.reason), 'times the reconciler was told to keep it stopped').to.have.length(1);
  });

  it('sends and runs again once syncthing answers for the folder', async function () {
    this.timeout(420000);
    const mark = client(UNREAD).getLastEventId();
    // a plain declaration: the status reads again, synced as before
    await setSynced({ ip: ip(UNREAD), folder });

    await waitFor(async () => (await folderType(ip(UNREAD), folder)) === 'sendreceive', {
      timeout: 180000, interval: 2000, label: 'the folder sends again',
    });
    await waitForUp(client(UNREAD), appName, 'the component runs again', { timeout: 240000, interval: 3000 });
    expect(stopsSaid(mark), 'told to keep it stopped once its volume is established').to.deep.equal([]);
  });
});
