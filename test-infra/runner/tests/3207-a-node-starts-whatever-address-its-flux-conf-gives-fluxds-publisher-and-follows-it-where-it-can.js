/*
 * A node starts whatever address its flux.conf gives fluxd's publisher. Where the
 * publisher is on every interface (tcp://*), which no subscriber can connect to as it
 * is written, the node connects to it where it reaches fluxd and reads each block as
 * it is announced. Where the address is none a publisher can be on, the node reads
 * fluxd's height every INTERVAL_MS.
 *
 * Both nodes run beside a fluxd with no getzmqnotifications, which is when FluxOS
 * takes the address from flux.conf, and start only once theirs is written. With
 * SILENCE_MS and INTERVAL_MS as long as they are here, a block read inside READ_MS of
 * being made, twice running, was read because it was announced. What fluxd itself does
 * with such a flux.conf is not covered: the stub publishes whatever the file says.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { advanceBlock, runReleasedFluxd } from '../framework/daemon-control.js';
import { setFluxdConfKey } from '../framework/fluxd-conf.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const EVERY_INTERFACE = 0;
const NO_ADDRESS = 1;
const ADDRESSES = { [EVERY_INTERFACE]: 'tcp://*:16123', [NO_ADDRESS]: 'tcp:/127.0.0.1:16123' };
const INTERVAL_MS = 10000;
const READ_MS = 3000;

describe('a node starts whatever address its flux.conf gives fluxd\'s publisher, and follows it where it can', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const node = (i) => env.clients[i];

  // Makes a block and resolves once node `i` has read and processed it.
  async function blockProcessed(i, readMs) {
    const mark = node(i).getLastEventId();
    const { currentHeight } = await advanceBlock();
    await node(i).waitForEvent('daemon:polled', (d) => d.height === currentHeight, readMs, { afterId: mark });
    await node(i).waitForEvent('block:processed', (d) => d.height === currentHeight, READ_MS, { afterId: mark });
  }

  before(async function () {
    this.timeout(420000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 2,
      awaitPolicy: false,
      fluxosHeldNodes: [EVERY_INTERFACE, NO_ADDRESS],
      configOverrides: { fluxapps: { daemonInfoIntervalMs: INTERVAL_MS } },
    });
    for (const i of [EVERY_INTERFACE, NO_ADDRESS]) {
      // eslint-disable-next-line no-await-in-loop
      await runReleasedFluxd(node(i).ip);
      // eslint-disable-next-line no-await-in-loop
      await setFluxdConfKey(node(i).container, 'zmqpubhashblock', ADDRESSES[i]);
    }
    await Promise.all([EVERY_INTERFACE, NO_ADDRESS].map((i) => env.releaseNode(i)));
  });

  after(async function () {
    this.timeout(60000);
    await env?.teardown();
  });

  it('starts, with fluxd ready and the explorer running, on both', async function () {
    this.timeout(330000);
    await Promise.all([EVERY_INTERFACE, NO_ADDRESS].map((i) => node(i).waitForEvent('explorer:ready', () => true, 300000)));
    const followed = async (i) => (await node(i).waitForEvent('daemon:blockNotifications', () => true, READ_MS)).data.topic;
    expect(await Promise.all([EVERY_INTERFACE, NO_ADDRESS].map(followed))).to.deep.equal(['hashblock', null]);
  });

  it('reads each block as it is announced by a publisher on every interface', async function () {
    this.timeout(120000);
    await waitFor(async () => {
      await blockProcessed(EVERY_INTERFACE, READ_MS);
      await blockProcessed(EVERY_INTERFACE, READ_MS);
      return true;
    }, { timeout: 90000, interval: 0, label: 'two blocks running read as they are announced' });
    const mode = node(EVERY_INTERFACE).getEventBuffer().filter((e) => e.event === 'daemon:heightMode').at(-1);
    expect(mode?.data.mode).to.equal('announced');
  });

  it('reads the height each interval where the address is none a publisher can be on', async function () {
    this.timeout(120000);
    await blockProcessed(NO_ADDRESS, INTERVAL_MS + READ_MS);
    await blockProcessed(NO_ADDRESS, INTERVAL_MS + READ_MS);
    expect(node(NO_ADDRESS).getEventBuffer().filter((e) => e.event === 'daemon:heightMode'), 'the node left polling').to.have.length(0);
  });
});
