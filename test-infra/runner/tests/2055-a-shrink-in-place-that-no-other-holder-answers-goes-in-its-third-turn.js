// weight: heavy
/*
 * A holder that must shrink a volume in place, and that no other holder of the app answers, goes
 * in its third shrink turn: holders that do not answer hold it for at most UNANSWERED_SLOTS of its
 * turns, as a node on a FluxOS without /apps/updatestate never answers.
 *
 * Two holders. Only the subject's app disk (appDiskGib) is filled until less is free than the
 * volume's data plus the system reserve, so the subject shrinks in place and the other by a copy.
 * The other holder drops every new connection the subject opens to its API, so each of the
 * subject's asks goes unanswered; the subject still answers the other.
 */
import {
  describe, it, before, after,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { mineFleetBlock } from '../framework/fleet-chain.js';
import { execInContainer } from '../framework/container.js';
import {
  appDiskFree, fillAppDisk, folderVolumeImage, folderVolumeRoot,
} from '../framework/volume-fixture.js';
import {
  ROLLOUT_BLOCK_MS, rolloutComponent, installForRollout, markEvents, appEvents, installedHash,
} from '../framework/update-rollout.js';
import { hold, release, reaches } from '../framework/packet-hold.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const SUBJECT = 1;
const OTHER = 2;
const HOLDERS = [SUBJECT, OTHER];
const API_PORT = 16127;
const GIB = 1024 ** 3;
// The system reserve a copy must leave on the disk, harness config as production's.
const RESERVE_GIB = 20;
// The turns holders that do not answer hold a shrink in place for (updateRollout UNANSWERED_SLOTS).
const UNANSWERED_TURNS = 3;
// Three of the subject's turns: a turn is one 60 s cycle of two groups, about half of them its own.
const TURNS_MS = 900000;

describe('a shrink in place no other holder answers', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2eunanswered${Date.now()}`;
  const identifier = `web_${appName}`;
  const folderId = `flux${identifier}`;
  const root = folderVolumeRoot(folderId);
  const node = (i) => env.clients[i].container;
  let app;

  async function filesystemGib(i) {
    const result = await execInContainer(node(i), `stat -f -c '%b %S' ${root} | awk '{print $1 * $2}'`);
    expect(result.exitCode, result.output).to.equal(0);
    return Math.ceil(Number(result.stdout.trim()) / GIB);
  }

  // Mines a block every ROLLOUT_BLOCK_MS until the condition holds.
  async function mineUntil(condition, label, timeout) {
    let minedAt = Date.now();
    await waitFor(async () => {
      if (await condition()) return true;
      if (Date.now() - minedAt >= ROLLOUT_BLOCK_MS) {
        await mineFleetBlock(env, { label });
        minedAt = Date.now();
      }
      return false;
    }, { timeout, interval: 500, label });
  }

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({ hookCtx: this, nodes: 3, appDiskGib: { [SUBJECT]: 4096 } });
    await bootAndPeer(env);
    app = await installForRollout(env, {
      appName, holders: HOLDERS, compose: [rolloutComponent(appName, 'v1', { hdd: 4 })],
    });
    const onDisk = await execInContainer(node(SUBJECT), `test -f ${folderVolumeImage(folderId)}`);
    expect(onDisk.exitCode, 'fixture: the volume\'s image is on the app disk').to.equal(0);
    await fillAppDisk(node(SUBJECT), 10);
    expect(await appDiskFree(node(SUBJECT)), 'fixture: less free than any copy plus the reserve').to.be.below(RESERVE_GIB * GIB);
    expect(await filesystemGib(SUBJECT), 'fixture: the volume is made at 4 GB').to.equal(4);
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('is held by the holders that do not answer for two of its turns, and shrinks in its third', async function () {
    this.timeout(TURNS_MS + 300000);
    const silenced = await hold(env.clients[OTHER], { from: env.clients[SUBJECT].ip, dport: API_PORT, syn: true });
    try {
      expect(await reaches(env.clients[SUBJECT], env.clients[OTHER].ip, API_PORT), 'fixture: the subject reaches the other holder\'s API').to.equal(false);
      const updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0].hdd = 2; });
      const mark = markEvents(env, HOLDERS);
      await deliverApp(env, updated, HOLDERS);
      const asks = () => appEvents(env, SUBJECT, 'update:asked', appName, mark).filter((d) => d.hash === updated.hash);

      await mineUntil(() => asks().length >= UNANSWERED_TURNS || asks().some((d) => d.go), `the subject asks in ${UNANSWERED_TURNS} of its turns`, TURNS_MS);
      const asked = asks();
      expect(appEvents(env, SUBJECT, 'update:ready', appName, mark)[0], 'canary: the subject cannot copy').to.include({ inPlace: true });
      asked.forEach((d, turn) => {
        expect(d, `turn ${turn}: the subject asked as shrinking`).to.include({ doing: 'shrinking' });
        expect(d.answers.map((a) => a.unanswered), `turn ${turn}: the other holder answered the subject`).to.deep.equal([true]);
      });
      expect(asked.map((d) => d.go), 'the subject went in each of its turns').to.deep.equal([false, false, true]);

      await mineUntil(async () => await installedHash(SUBJECT, appName) === updated.hash, 'the subject installs the update', 300000);
      await env.clients[SUBJECT].waitForEvent('volume:resized', (d) => d.identifier === identifier && d.hdd === 2, 120000, { afterId: mark[SUBJECT] });
      expect(await filesystemGib(SUBJECT), 'the subject\'s volume after the shrink').to.equal(2);
    } finally {
      await release(silenced);
    }
  });
});
