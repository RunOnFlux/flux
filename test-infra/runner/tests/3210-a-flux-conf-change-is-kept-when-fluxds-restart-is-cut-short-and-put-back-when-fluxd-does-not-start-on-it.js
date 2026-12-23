/*
 * FluxOS keeps the flux.conf it wrote when something else restarts fluxd in the middle of
 * its own restart, and puts the previous one back when fluxd does not start on it.
 *
 * Two legacy nodes run fluxd as a legacy node does, zelcash.service, and boot held at the
 * step that rewrites flux.conf and restarts it.
 * - CUT_SHORT has no zmqpub setting. Its fluxd stops only once the suite lets it, so the suite
 *   stops and starts the service inside FluxOS's restart, as the watchdog does with a fluxd
 *   that does not answer, and systemd cancels that restart. The node follows the block topic
 *   the new file publishes, which it does only once FluxOS has taken the change as made.
 * - REFUSED holds the topics the released FluxOS writes, and its service does not start while
 *   flux.conf publishes hashblockheight. Each refusal leaves a file.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { setFluxdConfKey } from '../framework/fluxd-conf.js';
import { execInContainer } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const CUT_SHORT = 1;
const REFUSED = 2;
const BEFORE_PUBLISHES = 'fluxd:beforePublishes';
const LOCAL_PUBLISHER = 'tcp://127.0.0.1:16123';
const RELEASED_TOPICS = ['hashtx', 'hashblock', 'rawblock', 'rawtx', 'sequence'];
const PUBLISHED_TOPICS = ['hashblock', 'hashblockheight', 'chainreorg', 'fluxnodestatus', 'fluxnodelistdelta'];
const STOPPING = '/run/suite-fluxd-stopping';
const MAY_STOP = '/run/suite-fluxd-may-stop';
const REFUSED_NEW_CONF = '/run/suite-fluxd-refused';

describe('3210: a flux.conf change whose fluxd restart fails', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const node = (i) => env.clients[i];

  async function inNode(i, command) {
    const r = await execInContainer(node(i).container, command);
    if (r.exitCode !== 0) throw new Error(`${command}: ${r.output}`);
    return r.stdout.trim();
  }
  const fluxdState = (i) => inNode(i, 'systemctl show zelcash.service -p ActiveState --value');
  const fluxConf = (i) => inNode(i, 'cat "$FLUXD_CONFIG_PATH"');
  const zmqSettings = async (i) => (await fluxConf(i)).split('\n').filter((line) => line.startsWith('zmqpub')).sort();
  const settings = (topics) => topics.map((t) => `zmqpub${t}=${LOCAL_PUBLISHER}`).sort();

  const isThere = async (i, file) => (await execInContainer(node(i).container, `test -e ${file}`)).exitCode === 0;

  async function addToFluxdUnit(i, lines) {
    const dir = '/etc/systemd/system/zelcash.service.d';
    const file = Buffer.from(`${lines.join('\n')}\n`).toString('base64');
    await inNode(i, `mkdir -p ${dir} && echo ${file} | base64 -d > ${dir}/suite.conf && systemctl daemon-reload`);
  }

  before(async function () {
    this.timeout(480000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      awaitPolicy: false,
      legacyNodes: [CUT_SHORT, REFUSED],
      legacyFluxdNodes: [CUT_SHORT, REFUSED],
      fluxosHeldNodes: [REFUSED],
      configOverrides: { testCheckpointsHeldAtStart: [BEFORE_PUBLISHES] },
    });
    for (const topic of RELEASED_TOPICS) {
      // eslint-disable-next-line no-await-in-loop
      await setFluxdConfKey(node(REFUSED).container, `zmqpub${topic}`, LOCAL_PUBLISHER);
    }
    await inNode(REFUSED, 'systemctl restart zelcash.service');
    await env.releaseNode(REFUSED);
    await Promise.all([CUT_SHORT, REFUSED].map((i) => node(i).waitForEvent('checkpoint:held', (d) => d.name === BEFORE_PUBLISHES, 300000)));

    await addToFluxdUnit(CUT_SHORT, [
      '[Service]', `ExecStop=/bin/sh -c 'touch ${STOPPING}; until test -e ${MAY_STOP}; do sleep 0.1; done'`,
    ]);
    await addToFluxdUnit(REFUSED, [
      '[Unit]', 'StartLimitIntervalSec=0',
      '[Service]', `ExecStartPre=/bin/sh -c 'if grep -q "^zmqpubhashblockheight=" "$FLUXD_CONFIG_PATH"; then touch ${REFUSED_NEW_CONF}; exit 1; fi'`,
    ]);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('keeps the new file when the restart is cut short, and follows the topic it publishes', async function () {
    this.timeout(180000);
    expect(await zmqSettings(CUT_SHORT), 'fixture: flux.conf publishes a topic').to.deep.equal([]);
    const mark = node(CUT_SHORT).getLastEventId();
    await node(CUT_SHORT).releaseCheckpoint(BEFORE_PUBLISHES);

    await waitFor(() => isThere(CUT_SHORT, STOPPING), { timeout: 60000, label: 'fluxd is stopping for FluxOS\'s restart' });
    await inNode(CUT_SHORT, 'systemctl stop --no-block zelcash.service');
    await inNode(CUT_SHORT, `touch ${MAY_STOP} && systemctl start --no-block zelcash.service`);

    const followed = await node(CUT_SHORT).waitForEvent('daemon:blockNotifications', () => true, 90000, { afterId: mark });
    expect(followed.data.topic).to.equal('hashblockheight');
    expect(await zmqSettings(CUT_SHORT)).to.deep.equal(settings(PUBLISHED_TOPICS));
    expect(await fluxdState(CUT_SHORT)).to.equal('active');
  });

  it('puts the previous file back and starts fluxd on it when fluxd does not start on the new one', async function () {
    this.timeout(180000);
    const previous = await fluxConf(REFUSED);
    expect(await zmqSettings(REFUSED), 'fixture: the topics the released FluxOS writes').to.deep.equal(settings(RELEASED_TOPICS));
    await node(REFUSED).releaseCheckpoint(BEFORE_PUBLISHES);

    await waitFor(() => isThere(REFUSED, REFUSED_NEW_CONF), { timeout: 60000, label: 'fluxd refuses the new flux.conf' });
    await waitFor(async () => (await fluxConf(REFUSED)) === previous && (await fluxdState(REFUSED)) === 'active', {
      timeout: 60000, interval: 500, label: 'the previous flux.conf is back and fluxd runs on it',
    });
  });
});
