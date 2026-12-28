import { expect } from 'chai';
import { createTestEnv } from './test-env.js';
import { pushTestApp } from './registry-helper.js';
import { buildSeedableApp } from './seed-helper.js';
import { execInContainer, killAppContainer, listAppContainers } from './container.js';
import { followPrimary, resetFdm } from './fdm-control.js';
import {
  electionDecisionCount, waitFor, waitForReconcileActuated, waitHolding,
} from './wait.js';
import { bootAndPeer, installOnNodes } from './reconciler-suite.js';
import { gComponent, watchGComponents } from './g-components.js';
import {
  getFolderConfig, getFolderStatus, isDaemonUp, isFolderSynced, readPath,
} from './syncthing-real.js';
import { REGISTRY_FAULTS_HOST, REGISTRY_REPO_HOST } from './subnet-config.js';

// A g: app on two holders of a three-node fleet on real syncthing, for the suites in which
// its primary loses a container and cannot rebuild it. The app's images are pulled under the
// registry's second name, which a suite closes to one node (closeRegistryApart) or has refuse
// one app everywhere (setRegistryFault). FDM follows the app as the real one does. Node 2
// holds nothing and keeps the discovery ring whole.
//
// FIRST is installed first and is the primary; SECOND has its data and containers.

export const FIRST = 0;
export const SECOND = 1;
export const HOLDERS = [FIRST, SECOND];

// Retries come at most 20 s apart, so a registry opened again is found open soon, and the
// last rung, which hands the app back (4308), is minutes away.
const LADDER_MS = [0, 5000, ...Array(58).fill(20000)];

// How many passes a suite watches a primary decide to stay before it holds that it does.
const STAYED_PASSES = 5;

/**
 * Creates the fleet; bootUnbuiltPrimaryFleet boots it. Two steps, so a suite holds the env,
 * and its teardown covers the fleet, before anything of the boot can fail.
 * @param {object} opts
 * @param {object} opts.hookCtx The suite's `before` context
 * @param {object} [opts.fluxapps] More of the fleet's fluxapps settings
 * @param {object} [opts.env] More of the fleet, as createTestEnv takes it
 * @returns {Promise<object>} The env.
 */
export function createUnbuiltPrimaryFleet({ hookCtx, fluxapps = {}, env: moreFleet = {} }) {
  return createTestEnv({
    hookCtx,
    nodes: 3,
    syncthing: 'binary',
    tickerAutostart: false,
    ...moreFleet,
    configOverrides: {
      fluxapps: {
        minOutgoing: 1, minIncoming: 1, crashBackoffDelaysMs: LADDER_MS, ...fluxapps,
      },
    },
  });
}

/**
 * Peers the fleet and waits for its syncthing daemons, FDM reset.
 * @param {object} env
 * @returns {Promise<void>}
 */
export async function bootUnbuiltPrimaryFleet(env) {
  await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
  await Promise.all(env.clients.map((c, i) => waitFor(() => isDaemonUp(c), {
    timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
  })));
  await resetFdm();
}

/**
 * Places one app of its own on the fleet; a fleet holds as many as a suite places.
 * @param {object} env
 * @param {string} appName
 * @param {string[]} components Names of its g: components, in compose order.
 * @param {object} [opts]
 * @param {boolean} [opts.writes] Whether each component writes `<name>.txt` into its data.
 * @returns {Promise<object>}
 */
export async function placeUnbuiltPrimaryApp(env, appName, components, { writes = true } = {}) {
  const client = (i) => env.clients[i];
  const watch = watchGComponents(() => env, { appName, components, holders: HOLDERS });
  const { folderOf, oneHolderAtMost } = watch;
  const idOf = (name) => `${name}_${appName}`;
  const anchor = idOf(components[0]);
  const roots = {};
  const file = (name, relative) => `${roots[name]}/appdata/${relative}`;
  const hasData = async (i, name) => {
    if (writes) return isFolderSynced(client(i), folderOf(name));
    return (await getFolderStatus(client(i), folderOf(name)).catch(() => null))?.state === 'idle';
  };
  const built = async (i, name) => (await listAppContainers(client(i).container, { all: true })).some((c) => c.name === folderOf(name));

  await pushTestApp(appName, 'v1', appName, { user: 1000 });
  await followPrimary(appName, { nodes: env.clients.map((c) => new URL(c.url).host), gNames: components.map(folderOf) });
  const app = await buildSeedableApp({
    env,
    name: appName,
    instances: HOLDERS.length,
    compose: components.map((name) => {
      const component = gComponent(appName, name);
      return {
        ...component,
        repotag: component.repotag.replace(REGISTRY_REPO_HOST, REGISTRY_FAULTS_HOST),
        ...(writes ? {} : { environmentParameters: [] }),
      };
    }),
  });
  await installOnNodes(env, app, [FIRST]);
  await waitHolding(async () => (await oneHolderAtMost())[FIRST].length === components.length, {
    timeout: 300000, interval: 3000, label: `the first holder runs ${appName}`,
  });
  await installOnNodes(env, app, [SECOND]);
  await Promise.all(components.map(async (name) => {
    roots[name] = (await getFolderConfig(client(FIRST), folderOf(name))).path;
    await waitFor(async () => await hasData(SECOND, name) && built(SECOND, name), {
      timeout: 300000, interval: 3000, label: `the second holder has ${name}'s data and container`,
    });
  }));

  const placed = {
    ...watch,
    appName,
    identifier: anchor,
    built,
    /** Writes a file into a component's data on a node. */
    write: async (i, name, relative, content) => {
      const wrote = await execInContainer(client(i).container, `printf '%s' '${content}' > ${file(name, relative)}`);
      if (wrote.exitCode !== 0) throw new Error(`write ${relative} on node ${i}: ${wrote.output}`);
    },
    read: (i, name, relative) => readPath(client(i), file(name, relative)),
    folderType: async (i, name) => (await getFolderConfig(client(i), folderOf(name)))?.type,
    /** Removes a component's container on a node whose registry is closed, and returns once its rebuild has failed. */
    loseContainer: async (i, name) => {
      const afterId = client(i).getLastEventId();
      const removed = await killAppContainer(client(i).container, appName, name);
      if (removed.exitCode !== 0) throw new Error(`loseContainer ${name} on node ${i}: ${removed.output}`);
      await waitForReconcileActuated(client(i), idOf(name), 'recreateFailedKept', 120000, { afterId });
    },
    /** This node's stand-downs since `afterId`: `{ appName, missing, holder }`. */
    stoodDown: (i, afterId) => client(i).getEventBuffer()
      .filter((e) => e.event === 'masterSlave:stoodDownUnbuilt' && e.id > afterId && e.data.appName === appName)
      .map((e) => e.data),
    waitForStoodDown: (i, afterId, timeout = 120000) => client(i)
      .waitForEvent('masterSlave:stoodDownUnbuilt', (d) => d.appName === appName, timeout, { afterId }),
    waitForRebuilt: (i, name, afterId, timeout = 120000) => waitForReconcileActuated(client(i), idOf(name), 'recreated', timeout, { afterId }),
    /** Holds, asserted on every poll, until node i runs every g: component and no other node any. */
    waitForRunsAll: (i, timeout = 300000) => waitHolding(async () => (await oneHolderAtMost())[i].length === components.length, {
      timeout, interval: 2000, label: `node ${i} runs ${appName}`,
    }),
    /**
     * Holds, asserted on every poll, until one holder runs every g: component, the other none,
     * and both have every container. Which one runs is whichever could first.
     * @returns {Promise<number>} The holder that runs the app.
     */
    waitForOneRunsAll: async (timeout = 300000) => {
      let runner;
      await waitHolding(async () => {
        const running = await oneHolderAtMost();
        runner = HOLDERS.find((i) => running[i].length === components.length);
        if (runner === undefined) return false;
        return (await Promise.all(HOLDERS.flatMap((i) => components.map((name) => built(i, name))))).every(Boolean);
      }, { timeout, interval: 2000, label: `one holder runs ${appName} and both have its containers` });
      return runner;
    },
    /**
     * Returns once node i has decided STAYED_PASSES more times that no holder can take over,
     * and has not stood down since `afterId`, asserted on every poll.
     */
    waitForStayed: async (i, afterId, whilePolling = async () => {}) => {
      const from = await electionDecisionCount(client(i), anchor, 'unbuiltKept');
      await waitHolding(async () => {
        expect(placed.stoodDown(i, afterId), `node ${i} stood down`).to.deep.equal([]);
        await oneHolderAtMost();
        await whilePolling();
        return await electionDecisionCount(client(i), anchor, 'unbuiltKept') >= from + STAYED_PASSES;
      }, { timeout: 180000, interval: 2000, label: `node ${i} finds no holder able to take ${appName} over` });
    },
    installedOn: async (i) => ((await client(i).getInstalledApps()).data ?? []).some((a) => a.name === appName),
  };
  return placed;
}
