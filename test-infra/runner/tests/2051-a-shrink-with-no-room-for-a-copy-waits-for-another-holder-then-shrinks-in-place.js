// weight: heavy
/*
 * A holder that has no room to copy a volume its update shrinks shrinks it in place, down for as
 * long as that takes. It goes in a shrink turn of its own, once the app's other holders answer
 * that none is switching, shrinking or down and one runs the app; a holder that finds another
 * down shrinking tries again in its next turn. So while one holder is down shrinking in place,
 * the other is not down.
 *
 * Three holders, each with an app disk of its own (appDiskGib) filled until less is free than the
 * volume's data plus the system reserve: none can copy, all shrink in place. Each holder's in-place
 * shrink is held at its checkpoint, so a holder down shrinking is kept down until every holder still
 * to go has asked in a turn of its own and been told so. With three, a holder that went down beside
 * another would still leave one serving: the case records every moment two are down at once.
 *
 * The update is one whose turns let all of that happen within ROLLOUT_TURNS turns, whichever of
 * its first turns the holders are ready for.
 */
import {
  describe, it, before, after, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { mineFleetBlock } from '../framework/fleet-chain.js';
import { execInContainer, isAppContainerRunning } from '../framework/container.js';
import {
  appDiskFree, fillAppDisk, folderVolumeImage, folderVolumeRoot,
} from '../framework/volume-fixture.js';
import {
  ROLLOUT_BLOCK_MS, rolloutComponent, installForRollout, markEvents, appEvents, untilUpdated,
  buildUpdateForTurns, shrinkTurnOf,
} from '../framework/update-rollout.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const HOLDERS = [1, 2, 3];
const GIB = 1024 ** 3;
// The system reserve a copy must leave on the disk, harness config as production's.
const RESERVE_GIB = 20;
const UPDATED_MS = 900000;
// The turns the case may take from the one the holders are ready for, a turn being 90 s with three
// holders, and the turns they may be ready for.
const ROLLOUT_TURNS = 9;
const READY_TURNS = [1, 2, 3, 4];

/**
 * The turn in which the last holder goes, from the first turn that counts: a holder goes in its
 * turn, every holder still to go then asks in one of its own, and the next goes after that.
 * @param {number[]} owners the holder owning each turn
 * @param {number} from
 * @returns {number} Infinity when the turns dealt do not reach it
 */
function lastGoesIn(owners, from) {
  let turn = from;
  let waiting = [...HOLDERS];
  for (;;) {
    const next = owners.findIndex((i, at) => at >= turn && waiting.includes(i));
    if (next === -1) return Infinity;
    waiting = waiting.filter((i) => i !== owners[next]);
    if (!waiting.length) return next;
    const asks = waiting.map((i) => owners.indexOf(i, next + 1));
    if (asks.includes(-1)) return Infinity;
    turn = Math.max(...asks) + 1;
  }
}

describe('a shrink with no room for a copy', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const appName = `e2einplace${stamp}`;
  const identifier = `web_${appName}`;
  const folderId = `flux${identifier}`;
  const root = folderVolumeRoot(folderId);
  const node = (i) => env.clients[i].container;
  const running = (i) => isAppContainerRunning(node(i), appName);
  const held = (i, mark) => env.clients[i].getEventBuffer()
    .some((e) => e.id > mark[i] && e.event === 'checkpoint:held' && e.data?.name === 'shrink:inPlace');
  let app;
  const downTogether = [];
  const twoDown = [];

  async function filesystemGib(i) {
    const result = await execInContainer(node(i), `stat -f -c '%b %S' ${root} | awk '{print $1 * $2}'`);
    expect(result.exitCode, result.output).to.equal(0);
    return Math.ceil(Number(result.stdout.trim()) / GIB);
  }

  // Mines a block every ROLLOUT_BLOCK_MS until the condition holds, noting each moment no holder runs the app.
  async function mineUntil(condition, label, timeout = UPDATED_MS) {
    let minedAt = Date.now();
    await waitFor(async () => {
      const up = await Promise.all(HOLDERS.map(running));
      if (!up.some(Boolean)) downTogether.push(Date.now());
      if (up.filter((u) => !u).length >= 2) twoDown.push(Date.now());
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
    env = await createTestEnv({ hookCtx: this, nodes: 4, appDiskGib: { 1: 4096, 2: 4096, 3: 4096 } });
    await bootAndPeer(env);
    app = await installForRollout(env, {
      appName, holders: HOLDERS, compose: [rolloutComponent(appName, 'v1', { hdd: 4 })],
    });
    for (const i of HOLDERS) {
      // eslint-disable-next-line no-await-in-loop
      const onDisk = await execInContainer(node(i), `test -f ${folderVolumeImage(folderId)}`);
      expect(onDisk.exitCode, 'fixture: the volume\'s image is on the app disk').to.equal(0);
      // eslint-disable-next-line no-await-in-loop
      await fillAppDisk(node(i), 10);
      // eslint-disable-next-line no-await-in-loop
      expect(await appDiskFree(node(i)), 'fixture: less free than any copy plus the reserve').to.be.below(RESERVE_GIB * GIB);
      // eslint-disable-next-line no-await-in-loop
      expect(await filesystemGib(i), 'fixture: the volume is made at 4 GB').to.equal(4);
    }
  });

  afterEach(async function () {
    this.timeout(60000);
    await Promise.all(HOLDERS.map((i) => env.clients[i].releaseAllCheckpoints().catch(() => {})));
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('keeps every other holder up while one is down shrinking in place, then shrinks each in turn', async function () {
    this.timeout(3 * UPDATED_MS);
    for (const i of HOLDERS) {
      // eslint-disable-next-line no-await-in-loop
      await env.clients[i].holdCheckpoint('shrink:inPlace', folderId);
    }
    const { updated, owners } = await buildUpdateForTurns(env, app, (spec) => { spec.compose[0].hdd = 2; }, {
      holders: HOLDERS,
      turns: Math.max(...READY_TURNS) + ROLLOUT_TURNS,
      suits: (dealt) => READY_TURNS.every((from) => lastGoesIn(dealt, from) < from + ROLLOUT_TURNS),
    });
    const mark = markEvents(env, HOLDERS);
    await deliverApp(env, updated, HOLDERS);

    await mineUntil(() => HOLDERS.every((i) => appEvents(env, i, 'update:ready', appName, mark).length), 'every holder is ready');
    for (const i of HOLDERS) {
      const [ready] = appEvents(env, i, 'update:ready', appName, mark);
      expect(ready, `canary: holder ${i} cannot copy`).to.include({ inPlace: true });
      expect(owners[shrinkTurnOf(ready)], `fixture: holder ${i} is booked into a turn dealt to it`).to.equal(i);
    }

    // One holder's answer, by its address (a location row carries the node's own port).
    const answerOf = (answers, i) => answers.find((a) => a.ip === env.clients[i].ip || a.ip.startsWith(`${env.clients[i].ip}:`));
    const gone = [];
    while (gone.length < HOLDERS.length) {
      // eslint-disable-next-line no-await-in-loop
      await mineUntil(() => HOLDERS.some((i) => !gone.includes(i) && held(i, mark)), 'a holder goes down shrinking in place');
      const down = HOLDERS.find((i) => !gone.includes(i) && held(i, mark));
      const [went] = appEvents(env, down, 'update:asked', appName, mark).filter((d) => d.go);
      expect(went, `holder ${down} asked before it went`).to.include({ doing: 'shrinking' });
      expect(HOLDERS.filter((i) => i !== down).some((i) => {
        const answer = answerOf(went.answers, i);
        return answer && !answer.unanswered && !answer.down && !answer.doing;
      }), `another holder answered holder ${down} that it runs the app with nothing under way`).to.equal(true);

      const downMark = markEvents(env, HOLDERS);
      const waiting = HOLDERS.filter((i) => i !== down && !gone.includes(i));
      const refused = (i) => appEvents(env, i, 'update:asked', appName, downMark).filter((d) => !d.go);
      let alsoDown = [];
      // eslint-disable-next-line no-await-in-loop
      await mineUntil(() => {
        alsoDown = waiting.filter((i) => held(i, mark));
        return alsoDown.length > 0 || waiting.every((i) => refused(i).length > 0);
      }, `every holder still to go asks while holder ${down} is down`);
      expect(alsoDown, `holders that went down shrinking while holder ${down} was`).to.deep.equal([]);
      for (const i of waiting) {
        expect(answerOf(refused(i)[0].answers, down), `holder ${down} answered holder ${i} that it is down shrinking`)
          .to.include({ doing: 'shrinking', down: true, unanswered: false });
        expect(appEvents(env, i, 'update:switching', appName, downMark), `holder ${i} switched while holder ${down} was down`).to.have.length(0);
      }
      // eslint-disable-next-line no-await-in-loop
      expect(await running(down), `canary: holder ${down} is still down`).to.equal(false);
      // eslint-disable-next-line no-await-in-loop
      await env.clients[down].releaseCheckpoint('shrink:inPlace', folderId);
      // eslint-disable-next-line no-await-in-loop
      await mineUntil(() => running(down), `holder ${down} is back`);
      gone.push(down);
    }

    downTogether.push(...await untilUpdated(env, {
      appName, holders: HOLDERS, hash: updated.hash, withinMs: UPDATED_MS,
    }));
    for (const i of HOLDERS) {
      // eslint-disable-next-line no-await-in-loop
      await env.clients[i].waitForEvent('volume:resized', (d) => d.identifier === identifier && d.hdd === 2, 120000, { afterId: mark[i] });
      // eslint-disable-next-line no-await-in-loop
      expect(await filesystemGib(i)).to.equal(2);
    }
    expect(twoDown, 'moments at which two holders were down').to.deep.equal([]);
    expect(downTogether, 'moments at which no holder ran the app').to.deep.equal([]);
  });
});
