/*
 * A copy leaving an r: or s: app takes what it wrote last with it: a file written just before
 * the pass, which no index shows yet, and the save the app makes on SIGTERM. A copy that
 * cannot show a peer holds it serves again.
 *
 * Three holders of an app wanting two, so the newest leaves on the surplus trim. Each
 * holder's give-up pass is held while a unique file goes onto each volume, and released
 * at once: the leaver's file is younger than syncthing's ten second watcher batch. The
 * staying copies' files reaching each other show sync works in the same window.
 *
 * A copy that cannot show a peer holds it is cut off from its peers while its attempt
 * is held before the scan; it serves again, in each mode, once the attempt gives up.
 *
 * Real syncthing, because the property is what a daemon's index shows; run it on both of
 * test-infra/syncthing-versions.
 *
 * Not here: a copy that runs again after its scan, which needs a start and an exit
 * inside the attempt. That is unit-tested.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { execInContainer } from '../framework/container.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { surplusCopies } from '../framework/surplus-copy.js';
import { waitFor } from '../framework/wait.js';
import { isDaemonUp, readPath } from '../framework/syncthing-real.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

describe('a copy leaving an r: or s: app takes its last writes with it', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const leavingApp = `e2eleaving${stamp}`;
  const stayingApp = `e2estaying${stamp}`;
  const stayingSharedApp = `e2estayshared${stamp}`;
  const sharedApp = `e2eshared${stamp}`;
  const HOLDERS = [0, 1, 2];
  const FINAL_SAVE = 'final-save.txt';
  const {
    running, place, letOneLeave, stopOneBeforeItsScan, attemptEnded,
  } = surplusCopies(() => env, { holders: HOLDERS, observer: 3 });

  const placeOnEveryHolder = async (name, mode = 'r') => {
    const volume = await place(await buildSeedableApp({
      env,
      name,
      instances: 2,
      compose: [{
        name,
        description: 'a component that can write',
        repotag: `${REGISTRY_REPO_HOST}/${name}:v1`,
        ports: [],
        domains: [''],
        environmentParameters: ['WRITE_FILE=/appdata/placed.txt', 'WRITE_CONTENT=placed', `WRITE_ON_SIGNAL=/appdata/${FINAL_SAVE}`],
        commands: [],
        containerPorts: [80],
        containerData: `${mode}:/appdata`,
        cpu: 0.1,
        ram: 100,
        hdd: 1,
        repoauth: '',
      }],
    }));
    return `${volume}/appdata`;
  };

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 4,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: { fluxapps: { minOutgoing: 1, minIncoming: 1 }, syncthing: { leavingCopyWaitMs: 30000 } },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(env.clients.map((c, i) => waitFor(() => isDaemonUp(c), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));
    await Promise.all([leavingApp, stayingApp, sharedApp, stayingSharedApp].map((name) => pushTestApp(name, 'v1', name, { user: 1000 })));
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  const leavesWithItsWrites = async (name, mode) => {
    const path = await placeOnEveryHolder(name, mode);
    await Promise.all(HOLDERS.map(async (i) => {
      const write = await execInContainer(env.clients[i].container,
        `echo last > "${path}/last-${i}.txt" && chown 1000:1000 "${path}/last-${i}.txt"`);
      expect(write.exitCode, `the last file on node ${i}`).to.equal(0);
    }));
    const { leaver, staying, mark } = await letOneLeave(name);

    await waitFor(async () => (await readPath(env.clients[staying[0]], `${path}/last-${staying[1]}.txt`)) !== null
      && (await readPath(env.clients[staying[1]], `${path}/last-${staying[0]}.txt`)) !== null, {
      timeout: 120000, interval: 1000, label: 'the staying copies hold each other\'s last file',
    });
    const reads = await Promise.all(staying.map(async (i) => ({
      last: await readPath(env.clients[i], `${path}/last-${leaver}.txt`),
      save: await readPath(env.clients[i], `${path}/${FINAL_SAVE}`),
    })));
    expect(reads.some(({ last }) => last !== null), 'the leaver\'s last file on a staying copy').to.equal(true);
    expect(reads.some(({ save }) => save !== null), 'the leaver\'s final save on a staying copy').to.equal(true);
    expect(await attemptEnded(leaver, name, mark)).to.include({ proven: true, reason: 'SURPLUS' });
  };

  it('a surplus r: copy\'s last file and final save reach a copy that stays', async function () {
    this.timeout(600000);
    await leavesWithItsWrites(leavingApp, 'r');
  });

  it('a surplus s: copy\'s last file and final save reach a copy that stays', async function () {
    this.timeout(600000);
    await leavesWithItsWrites(sharedApp, 's');
  });

  const servesAgain = async (name, mode) => {
    const path = await placeOnEveryHolder(name, mode);
    const {
      leaver, staying: peers, mark, proceed,
    } = await stopOneBeforeItsScan(name);
    expect(await running(leaver, name), 'the attempt stopped the copy').to.equal(false);

    await env.partitionGroups([leaver], peers, { awaitSever: false });
    try {
      await proceed();
      expect(await attemptEnded(leaver, name, mark)).to.include({ proven: false, code: 'COPY_NOT_HELD' });
      await waitFor(() => running(leaver, name), {
        timeout: 120000, interval: 2000, label: 'the copy serving again',
      });
      expect(await readPath(env.clients[leaver], `${path}/${FINAL_SAVE}`), 'the save the stop made, which no peer holds').to.not.equal(null);
    } finally {
      await env.healPartition([leaver], peers);
    }
  };

  it('an r: copy no peer can be shown to hold serves again and deletes nothing', async function () {
    this.timeout(600000);
    await servesAgain(stayingApp, 'r');
  });

  it('an s: copy no peer can be shown to hold serves again and deletes nothing', async function () {
    this.timeout(600000);
    await servesAgain(stayingSharedApp, 's');
  });
});
