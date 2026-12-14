// weight: medium
/*
 * A legacy node's syncthing listens for its peers on its port (the API port + 2)
 * from its first start: FluxOS writes the address into syncthing's config before
 * it launches syncthing, so no listener on another port ever opens, and the node
 * records its listener as listening.
 *
 * Node 1 is legacy and starts with no syncthing config, so its first start is
 * syncthing's first ever: the config is generated, then the address written. The
 * listeners syncthing opened are read from its own log.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { execInContainer } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const SYNCTHING_LOG = '/root/.config/syncthing/syncthing.log';

describe('a legacy node\'s syncthing listens on its port from its first start', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const subject = () => env.clients[SUBJECT];
  const port = () => Number(new URL(subject().url).port) + 2;

  // every TCP listener syncthing has started, by the address it named
  const tcpListeners = async () => {
    const { stdout } = await execInContainer(subject().container, `grep -o 'TCP listener starting (address="[^"]*"' ${SYNCTHING_LOG} || true`);
    return stdout.split('\n').filter(Boolean).map((line) => line.replace(/^.*address="/, '').replace(/"$/, ''));
  };

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      legacyNodes: [SUBJECT],
      syncthing: 'binary',
    });
    await bootAndPeer(env);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('opens its first listener on its port and none on another', async function () {
    this.timeout(300000);
    await waitFor(async () => (await tcpListeners()).length > 0, { timeout: 180000, interval: 2000, label: 'syncthing to start a TCP listener' });

    const listeners = await tcpListeners();
    expect(listeners[0], 'syncthing\'s first listener').to.equal(`[::]:${port()}`);
    expect(listeners.filter((address) => address !== `[::]:${port()}`), 'a listener on another port').to.deep.equal([]);
  });

  it('is recorded as listening', async function () {
    this.timeout(300000);
    const known = await subject().waitForEvent('syncthing:listenerKnown', () => true, 240000);

    expect(known.data, 'the listener the node recorded').to.deep.equal({ state: 'listening', port: port() });
  });
});
