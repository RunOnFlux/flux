// weight: heavy
/*
 * A holder that must shrink a volume in place, and that no other holder of the app answers, goes
 * in its third shrink turn: holders that do not answer hold it for at most HELD_SLOTS of its
 * turns, as a node on a FluxOS without /apps/updatestate never answers.
 *
 * Two holders. Only the subject's app disk (appDiskGib) is filled until less is free than the
 * volume's data plus the system reserve, so the subject shrinks in place and the other by a copy.
 * The other holder drops every new connection the subject opens to its API, so each of the
 * subject's asks goes unanswered; the subject still answers the other.
 *
 * The update is one whose turns 1 to OWNED_TURNS are all the subject's, so its three turns follow
 * one another from the turn it is ready for.
 */
import {
  describe, it, before, after,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { mineFleetBlock } from '../framework/fleet-chain.js';
import { execInContainer } from '../framework/container.js';
import {
  appDiskFree, fillAppDisk, folderVolumeImage, folderVolumeRoot,
} from '../framework/volume-fixture.js';
import {
  ROLLOUT_BLOCK_MS, rolloutComponent, installForRollout, markEvents, appEvents, installedHash,
  buildUpdateForTurns, shrinkTurnOf,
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
// The turns holders that do not answer hold a shrink in place for (updateRollout HELD_SLOTS).
const UNANSWERED_TURNS = 3;
// The turns from 1 on that are the subject's: its three, and those that pass before it is ready.
const OWNED_TURNS = 8;
const READY_MS = 300000;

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
    this.timeout(READY_MS + 900000);
    const silenced = await hold(env.clients[OTHER], { from: env.clients[SUBJECT].ip, dport: API_PORT, syn: true });
    try {
      expect(await reaches(env.clients[SUBJECT], env.clients[OTHER].ip, API_PORT), 'fixture: the subject reaches the other holder\'s API').to.equal(false);
      const { updated, owners } = await buildUpdateForTurns(env, app, (spec) => { spec.compose[0].hdd = 2; }, {
        holders: HOLDERS, turns: OWNED_TURNS + 1, suits: (dealt) => dealt.slice(1).every((i) => i === SUBJECT),
      });
      const mark = markEvents(env, HOLDERS);
      await deliverApp(env, updated, HOLDERS);
      const asks = () => appEvents(env, SUBJECT, 'update:asked', appName, mark).filter((d) => d.hash === updated.hash);

      await mineUntil(() => appEvents(env, SUBJECT, 'update:ready', appName, mark).length > 0, 'the subject is ready', READY_MS);
      const [ready] = appEvents(env, SUBJECT, 'update:ready', appName, mark);
      expect(ready, 'canary: the subject cannot copy').to.include({ inPlace: true });
      const turnMs = ready.groups * ready.gap;
      expect(owners[shrinkTurnOf(ready)], 'fixture: the subject is booked into a turn dealt to it').to.equal(SUBJECT);
      expect(shrinkTurnOf(ready) + UNANSWERED_TURNS - 1, 'fixture: the subject was ready with three of its turns left').to.be.at.most(OWNED_TURNS);
      // Its first turn starts within one turn of its being ready; one more is for the last ask to go unanswered.
      await mineUntil(() => asks().length >= UNANSWERED_TURNS || asks().some((d) => d.go), `the subject asks in ${UNANSWERED_TURNS} of its turns`, (UNANSWERED_TURNS + 1) * turnMs);
      const asked = asks();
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
