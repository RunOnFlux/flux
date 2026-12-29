/*
 * On a system shutdown a component whose description carries `stopTimeout:<seconds>` has that
 * long to end, on a node systemd stops and on one pm2 stops, and what it wrote as it ended is on
 * the standby before FluxOS has exited. One that names none has FluxOS's own 9 seconds.
 *
 * One app on each kind of node, its standby on a third. Its component `asks` keeps single-writer
 * data and takes 42 s over its last save, close to the 45 s it asks for, the most there is: the
 * save, and its way to the standby, have to fit what pm2 leaves FluxOS, 60 s from the signal.
 * `bare` takes 15 s over its own and asks for nothing. Each places a file as it starts, which gives
 * the standby data to hold and shows that the component ran.
 *
 * Out of reach: that systemd itself signals an app's containers as a machine goes down.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { shutdownFluxosGracefully, shutdownFluxosUnderPm2 } from '../framework/container.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { isDaemonUp, isFolderSynced, readPath } from '../framework/syncthing-real.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const [ARCANE, LEGACY, STANDBY] = [0, 1, 2];
const KILLED_AFTER_MS = { [ARCANE]: 90000, [LEGACY]: 60000 };
const SAVE = 'saved-on-stop.txt';
const PLACED = 'placed.txt';
const ASKED_SECONDS = 45;
const SAVE_TAKES_MS = { asks: 42 * 1000, bare: 15 * 1000 };
// The node's event stream carries the rest after FluxOS has exited.
const DELIVERY_MS = 10000;

describe('a node\'s shutdown gives a component the time it asks for', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const names = { [ARCANE]: `e2estoparc${stamp}`, [LEGACY]: `e2estoppm2${stamp}` };
  const client = (i) => env.clients[i];
  const folder = (node, component) => `flux${component}_${names[node]}`;
  const read = (holder, node, component, file) => readPath(client(holder), `/mnt/appdata/flux-apps/${folder(node, component)}/appdata/${file}`);
  const stops = {
    [ARCANE]: async () => {
      const started = Date.now();
      const { exitedAt } = await shutdownFluxosGracefully(client(ARCANE).container, { hold: true, stopSyncthingAfter: true });
      return exitedAt - started;
    },
    [LEGACY]: async () => (await shutdownFluxosUnderPm2(client(LEGACY).container, { stopSyncthingAfter: true })).stopMs,
  };

  const install = async (node) => {
    const name = names[node];
    await pushTestApp(name, 'v1');
    const component = (each, description, containerData) => ({
      name: each,
      description,
      repotag: `${REGISTRY_REPO_HOST}/${name}:v1`,
      ports: [],
      domains: [''],
      environmentParameters: [
        `WRITE_FILE=/appdata/${PLACED}`, 'WRITE_CONTENT=placed',
        `WRITE_ON_SIGNAL=/appdata/${SAVE}`, `WRITE_ON_SIGNAL_DELAY_MS=${SAVE_TAKES_MS[each]}`,
      ],
      commands: [],
      containerPorts: [80],
      containerData,
      cpu: 0.1,
      ram: 100,
      hdd: 1,
      repoauth: '',
    });
    const app = await buildSeedableApp({
      env,
      name,
      instances: 2,
      compose: [component('asks', `slow to save, stopTimeout:${ASKED_SECONDS}`, 'g:/appdata'), component('bare', 'slow to save', '/appdata')],
    });
    await installOnNodes(env, app, [node]);
    await Promise.all(Object.keys(SAVE_TAKES_MS).map((each) => waitForUp(client(node), folder(node, each), `node ${node} runs ${each} of ${name}`, {
      timeout: 300000, interval: 3000,
    })));
    await installOnNodes(env, app, [STANDBY]);
    await waitFor(() => isFolderSynced(client(STANDBY), folder(node, 'asks')), {
      timeout: 300000, interval: 3000, label: `the standby holds ${name}`,
    });
  };

  before(async function () {
    this.timeout(1200000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      legacyNodes: [LEGACY],
      pm2Nodes: { [LEGACY]: KILLED_AFTER_MS[LEGACY] },
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: { fluxapps: { minOutgoing: 1, minIncoming: 1 } },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(env.clients.map((c, i) => waitFor(() => isDaemonUp(c), {
      timeout: 300000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));
    await install(ARCANE);
    await install(LEGACY);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  [[ARCANE, 'systemd'], [LEGACY, 'pm2']].forEach(([node, stoppedBy]) => {
    it(`on a node ${stoppedBy} stops`, async function () {
      this.timeout(300000);
      await Promise.all(Object.keys(SAVE_TAKES_MS).map(async (each) => {
        expect(await read(node, node, each, PLACED), `fixture: ${each} ran`).to.equal('placed');
        expect(await read(node, node, each, SAVE), `fixture: ${each} saved before the stop`).to.equal(null);
      }));
      const mark = client(node).getLastEventId();

      const stopMs = await stops[node]();

      expect(await read(node, node, 'asks', SAVE), 'the component that asks for longer').to.equal('written on signal\n');
      expect(await read(node, node, 'bare', SAVE), 'the component that asks for nothing').to.equal(null);
      expect(stopMs, 'FluxOS ended by itself').to.be.below(KILLED_AFTER_MS[node]);
      const drained = await client(node).waitForEvent('shutdown:drained', () => true, DELIVERY_MS, { afterId: mark });
      expect(drained.data, 'the folders reached the standby').to.include({ complete: true });
      await waitFor(async () => (await read(STANDBY, node, 'asks', SAVE)) === 'written on signal\n', {
        timeout: 30000, interval: 1000, label: 'the last save on the standby',
      });
    });
  });
});
