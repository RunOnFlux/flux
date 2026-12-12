/*
 * The app swap pool of a swapPoolNodes node, read and driven from inside it.
 *
 * A pool node's chunks are swap areas of the host's kernel: a suite using this
 * runs alone on its host, with E2E_HOST_KERNEL=1.
 */
import { readFileSync } from 'node:fs';
import { execInContainer, crashFluxos } from './container.js';
import { REGISTRY_REPO_HOST } from './subnet-config.js';

export const POOL = '/dat/app-swap';
export const GB = 1000 * 1000 * 1000;
export const BEFORE_SWAPOFF = 'swapPool:beforeSwapoff';

export const chunkName = (n) => `chunk-${String(n).padStart(4, '0')}.swap`;

/**
 * Swap areas the host's kernel has switched on now, the pool's none: a suite
 * reads it before its fleet boots to size fluxapps.swapPoolMaxAreas.
 */
export function hostSwapAreas() {
  return readFileSync('/proc/swaps', 'utf-8').trim().split('\n').length - 1;
}

/**
 * A component of `app`, its image the test app pushed under the app's name.
 */
export function poolComponent(app, name, { hdd = 1 } = {}) {
  return {
    name,
    description: `${name} of the swap pool app`,
    repotag: `${REGISTRY_REPO_HOST}/${app}:v1`,
    ports: [],
    domains: [''],
    environmentParameters: [],
    commands: [],
    containerPorts: [80],
    containerData: '/tmp',
    cpu: 0.1,
    ram: 100,
    hdd,
    repoauth: '',
  };
}

/**
 * The pool of the node `client` drives.
 */
export function swapPool(client) {
  const sh = async (command) => execInContainer(client.container, command);
  const lines = (out) => out.stdout.split('\n').map((l) => l.trim()).filter(Boolean);

  return {
    sh,
    /** Chunk files by name and size in bytes, part-made ones included. */
    async files() {
      const out = await sh(`cd ${POOL} 2>/dev/null && stat -c '%n %s' * 2>/dev/null; true`);
      return Object.fromEntries(lines(out).map((l) => l.split(' ')).map(([n, s]) => [n, Number(s)]));
    },
    /** Names of the pool's chunks the kernel has switched on. */
    async active() {
      const out = await sh(`swapon --show=NAME --noheadings | grep '^${POOL}/'; true`);
      return lines(out).map((p) => p.slice(POOL.length + 1)).sort();
    },
    async containersOf(app) {
      const out = await sh(`docker ps -a --format '{{.Names}}' | grep '_${app}$'; true`);
      return lines(out);
    },
    covered(afterId, pred = () => true, timeout = 120000) {
      return client.waitForEvent('appSwapPool:covered', pred, timeout, { afterId });
    },
    removed(afterId, pred = () => true, timeout = 120000) {
      return client.waitForEvent('appSwapPool:chunkRemoved', pred, timeout, { afterId });
    },
    /**
     * FluxOS stopped, then every pool chunk switched off: a chunk left on is a swap
     * area of the host's kernel, and holds the node's /dat image after teardown.
     * Stopped first, as any reconcile switches every chunk on disk back on.
     */
    async stopAndSwitchOff() {
      await crashFluxos(client.container, { hold: true }).catch(() => {});
      await sh(`for f in ${POOL}/chunk-*.swap; do swapoff "$f" 2>/dev/null; done; true`);
    },
  };
}

export const total = (files) => Object.entries(files)
  .filter(([n]) => n.endsWith('.swap'))
  .reduce((sum, [, bytes]) => sum + bytes, 0);
