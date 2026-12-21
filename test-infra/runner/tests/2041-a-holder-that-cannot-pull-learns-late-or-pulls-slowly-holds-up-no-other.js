// weight: heavy
/*
 * A holder that cannot pull an update, learns of it late, or pulls it slowly holds up no other
 * holder, and switches in its own group's slot once it can.
 *
 * Four holders of each app, one component: four groups of one, so a slot is 30 s and the slots
 * take the groups in turn from the update block's chain timestamp. A block is mined every 5 s
 * while a rollout is waited for.
 *
 * - Cannot pull: its connections to the registry are refused. The other holders switch; it keeps
 *   running the version it has and asks again after 1, 2, 4 ... blocks. Once the registry is
 *   reachable it switches at a slot of its own group.
 * - Learns late: the update reaches it only after the other holders run it. It switches at its
 *   group's first slot after it has pulled.
 * - Pulls slowly: its link from the registry is slowed so the pull outlasts the other holders'
 *   switches. It switches at its group's first slot after the pull, not at once.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import {
  execInContainer, isAppContainerRunning, shapeTraffic, clearTrafficShaping,
} from '../framework/container.js';
import { REGISTRY_ALIAS, REGISTRY_PORT } from '../framework/subnet-config.js';
import { driveFleetUntil } from '../framework/fleet-chain.js';
import {
  rolloutComponent, installForRollout, markEvents, appEvents, installedHash, untilUpdated, slotOf,
} from '../framework/update-rollout.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDERS = [1, 2, 3, 4];
const ALL = [0, ...HOLDERS];
// 60 MB pulled at 2 Mbit/s: about four minutes, past the other holders' switches.
const SLOW_PAD_BYTES = 60 * 1024 * 1024;
const SLOW_RATE_KBIT = 2000;
// Each group's slot after the pull, a slot apart, and the switch.
const ROLLOUT_MS = 240000;
// A retry up to 32 blocks out at a block every 5 s, then its slot.
const AFTER_RETRY_MS = 420000;
// The slow pull, then its slot.
const SLOW_MS = 600000;

describe('a holder that cannot pull, learns late or pulls slowly holds up no other', function () {
  let env;
  let registryIp;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const client = (i) => env.clients[i];

  before(async function () {
    this.timeout(420000);
    env = await createTestEnv({ hookCtx: this, nodes: 5 });
    await bootAndPeer(env);
    const resolved = await execInContainer(client(1).container, `getent hosts ${REGISTRY_ALIAS}`);
    [registryIp] = resolved.output.trim().split(/\s+/);
    expect(registryIp, `${REGISTRY_ALIAS} resolved on the node`).to.match(/^\d+\.\d+\.\d+\.\d+$/);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  // Refused, not dropped: a pull fails at once, as one from a registry that does not answer does.
  const refuseRegistry = async (i, action) => {
    const r = await execInContainer(client(i).container, `iptables ${action} OUTPUT -p tcp -d ${registryIp} --dport ${REGISTRY_PORT} -j REJECT --reject-with tcp-reset`);
    expect(r.exitCode, `iptables ${action}: ${r.output}`).to.equal(0);
  };

  // The slot rule: switched inside a slot of its own group, the first starting at or after it was ready.
  const expectOwnSlot = (ready, switched, who) => {
    const {
      startsAt, gap, group, groups, readyAt, switchAt,
    } = ready;
    const { slot } = slotOf(ready, switched);
    expect(slot % groups, `${who} switched in a slot of group ${group}`).to.equal(group);
    expect(switchAt, `${who} booked a slot before it was ready`).to.be.at.least(readyAt);
    expect(switchAt - readyAt, `${who} waited past its group's first slot`).to.be.below(groups * gap);
    expect(startsAt + slot * gap, `${who} switched in the slot it booked`).to.equal(switchAt);
  };
  const expectNeverAllDown = (downTogether) => expect(downTogether.map((at) => new Date(at).toISOString()), 'times at which no holder ran the app').to.deep.equal([]);

  it('keeps a holder that cannot pull on the version it has, asking again later, while the others switch', async function () {
    this.timeout(900000);
    const appName = `e2enopull${stamp}`;
    const CUT = 2;
    const others = HOLDERS.filter((i) => i !== CUT);
    const app = await installForRollout(env, {
      appName, holders: HOLDERS, compose: [rolloutComponent(appName, 'v1')], tags: ['v1', 'v2'],
    });
    await refuseRegistry(CUT, '-I');
    let refused = true;
    try {
      const updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0] = rolloutComponent(appName, 'v2'); });
      const mark = markEvents(env, ALL);
      await deliverApp(env, updated, HOLDERS);

      expectNeverAllDown(await untilUpdated(env, {
        appName, holders: HOLDERS, hash: updated.hash, withinMs: ROLLOUT_MS, nodes: others,
      }));
      // Asked at once, then 1 and 2 blocks later; each attempt the app is busy for is asked again
      // at the next block. Driven until the third decline, within a bound well past both.
      await driveFleetUntil(env, async () => appEvents(env, CUT, 'update:retry', appName, mark).filter((d) => d.kind === 'declined').length >= 3, {
        blocks: 20, label: 'the cut holder declines the update three times',
      });
      expect(await installedHash(CUT, appName), 'the cut holder left the version it runs').to.equal(app.hash);
      expect(await isAppContainerRunning(client(CUT).container, appName), 'the cut holder stopped running the app').to.equal(true);
      // Each decline waits twice the one before; an attempt the app was busy for is asked again
      // at the next block and is no decline.
      const waits = appEvents(env, CUT, 'update:retry', appName, mark).filter((d) => d.kind === 'declined').map((d) => d.retryAt - d.height);
      expect(waits, 'the blocks each decline waits').to.deep.equal([1, 2, 4, 8, 16, 32].slice(0, waits.length));

      await refuseRegistry(CUT, '-D');
      refused = false;
      await untilUpdated(env, {
        appName, holders: HOLDERS, hash: updated.hash, withinMs: AFTER_RETRY_MS, nodes: [CUT],
      });
      const ready = appEvents(env, CUT, 'update:ready', appName, mark).find((d) => d.hash === updated.hash);
      const switched = appEvents(env, CUT, 'update:switching', appName, mark).find((d) => d.hash === updated.hash);
      expectOwnSlot(ready, switched, 'the holder that could pull again');
    } finally {
      if (refused) await refuseRegistry(CUT, '-D');
    }
  });

  it('switches a holder that learns of the update late in its group\'s first slot after it', async function () {
    this.timeout(900000);
    const appName = `e2elate${stamp}`;
    const LATE = 3;
    const others = HOLDERS.filter((i) => i !== LATE);
    const app = await installForRollout(env, {
      appName, holders: HOLDERS, compose: [rolloutComponent(appName, 'v1')], tags: ['v1', 'v2'],
    });
    const updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0] = rolloutComponent(appName, 'v2'); });
    const mark = markEvents(env, ALL);
    await deliverApp(env, updated, others);
    await untilUpdated(env, {
      appName, holders: HOLDERS, hash: updated.hash, withinMs: ROLLOUT_MS, nodes: others,
    });
    expect(await installedHash(LATE, appName), 'canary: the late holder had not heard of the update').to.equal(app.hash);

    await deliverApp(env, updated, [LATE]);
    await untilUpdated(env, {
      appName, holders: HOLDERS, hash: updated.hash, withinMs: ROLLOUT_MS, nodes: [LATE],
    });
    const ready = appEvents(env, LATE, 'update:ready', appName, mark).find((d) => d.hash === updated.hash);
    const switched = appEvents(env, LATE, 'update:switching', appName, mark).find((d) => d.hash === updated.hash);
    expectOwnSlot(ready, switched, 'the late holder');
  });

  it('switches a holder that pulls slowly in its group\'s first slot after the pull, holding up no other', async function () {
    this.timeout(1200000);
    const appName = `e2eslow${stamp}`;
    const SLOW = 4;
    const others = HOLDERS.filter((i) => i !== SLOW);
    const app = await installForRollout(env, {
      appName, holders: HOLDERS, compose: [rolloutComponent(appName, 'v1')], tags: ['v1', 'v2'], padBytes: SLOW_PAD_BYTES,
    });
    await shapeTraffic(client(SLOW).container, { from: registryIp, rateKbit: SLOW_RATE_KBIT });
    try {
      const updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0] = rolloutComponent(appName, 'v2'); });
      const mark = markEvents(env, ALL);
      await deliverApp(env, updated, HOLDERS);
      const downTogether = await untilUpdated(env, {
        appName, holders: HOLDERS, hash: updated.hash, withinMs: ROLLOUT_MS, nodes: others,
      });
      expect(await installedHash(SLOW, appName), 'canary: the slow holder was still pulling when the others had switched').to.equal(app.hash);
      downTogether.push(...await untilUpdated(env, {
        appName, holders: HOLDERS, hash: updated.hash, withinMs: SLOW_MS, nodes: [SLOW],
      }));
      expectNeverAllDown(downTogether);
      const ready = appEvents(env, SLOW, 'update:ready', appName, mark).find((d) => d.hash === updated.hash);
      const switched = appEvents(env, SLOW, 'update:switching', appName, mark).find((d) => d.hash === updated.hash);
      expect(ready.readyAt, 'canary: the slow holder was ready only after its first slot').to.be.above(ready.startsAt + (ready.group + 1) * ready.gap);
      expectOwnSlot(ready, switched, 'the slow holder');
    } finally {
      await clearTrafficShaping(client(SLOW).container);
    }
  });
});
