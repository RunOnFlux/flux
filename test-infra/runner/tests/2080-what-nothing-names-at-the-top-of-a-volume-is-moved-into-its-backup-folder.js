/*
 * The top of an app's volume holds the node's own entries and one entry for each
 * mount its specification gives the component. An entry of any other name is
 * moved, as it is, into `backup/unclaimed`, and nothing of it is deleted.
 *
 * Two ways such an entry comes to be there, both taken here:
 *   - it was put at the top under a release that allowed it. That state is made
 *     directly on the volume, with the top folder opened for it, since no door of
 *     this release makes it;
 *   - a specification update drops the mount that named it. That one goes through
 *     the product: an update delivered to the node.
 *
 * The move happens on a reconcile pass of the component, which comes with every
 * announcement, so each case waits on the `volume:unclaimedMoved` event the move
 * publishes, anchored before the entry was made.
 *
 * `mods` is the canary: the specification names it, it sits beside every entry
 * that is moved, and it stays.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { deliverApp } from '../framework/app-delivery.js';
import { dbClient } from '../framework/db-client.js';
import { waitFor } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { execInContainer } from '../framework/container.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { volumeRoot } from '../framework/volume-fixture.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const MOVE_MS = 180000;

describe('what nothing names at the top of a volume is moved into its backup folder', function () {
  let env;
  let app;
  dumpLogsOnFailure(() => env);

  const appName = `e2eunclaimed${Date.now()}`;
  const identifier = `${appName}_${appName}`;
  const volume = volumeRoot(appName);
  const unclaimed = `${volume}/backup/unclaimed`;
  const subject = () => env.clients[SUBJECT];

  const sh = async (command) => (await execInContainer(subject().container, `sh -c '${command}'`)).stdout.trim();
  const atTop = async () => (await sh(`ls -A ${volume} | sort | tr "\\n" " "`)).split(' ').filter(Boolean);
  const topIsFixed = async () => (await sh(`lsattr -d ${volume}`)).split(' ')[0].includes('i');
  // As a release that let an owner write at the top would have left it.
  const putAtTop = (commands) => sh(`chattr -i ${volume} && cd ${volume} && ${commands}; chattr +i ${volume}`);
  const moved = (mark, names) => subject().waitForEvent(
    'volume:unclaimedMoved',
    (d) => d.identifier === identifier && names.every((name) => d.names.includes(name)),
    MOVE_MS,
    { afterId: mark },
  );

  const component = (containerData) => ({
    name: appName,
    description: 'a component whose mounts change',
    repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
    ports: [],
    domains: [''],
    environmentParameters: [],
    commands: [],
    containerPorts: [80],
    containerData,
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    repoauth: '',
  });

  async function update(containerData) {
    const updated = await buildSeedableUpdate(app, (spec) => { spec.compose[0].containerData = containerData; });
    await deliverApp(env, updated, [SUBJECT]);
    await waitFor(async () => (await dbClient(SUBJECT + 1).localApp(appName))?.hash === updated.spec.hash, {
      timeout: 300000, interval: 2000, label: `the node runs the specification with ${containerData}`,
    });
    app = updated;
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      tickerAutostart: false,
      configOverrides: {
        fluxapps: { minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() } },
      },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });

    await pushBusybox(appName, 'v1');
    app = await buildSeedableApp({ name: appName, compose: [component('/appdata|m:mods:/mods|m:logs:/logs')] });
    const mark = subject().getLastEventId();
    await installOnNodes(env, app, [SUBJECT]);
    await subject().waitForEvent(
      'reconciler:actuated', (d) => d.identifier === identifier && d.action === 'firstRunProven', 240000, { afterId: mark },
    );
    expect(await atTop(), 'a new volume holds what the node keeps and what the specification names').to.have.members(
      ['.flux-op', 'appdata', 'backup', 'logs', 'lost+found', 'mods'],
    );
    expect(await topIsFixed()).to.equal(true);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('moves a file, a folder with its tree and a link, each as itself, and leaves what is named', async function () {
    this.timeout(300000);
    const mark = subject().getLastEventId();
    await putAtTop('printf export > export.zip && mkdir -p html/css && printf page > html/index.html && printf style > html/css/site.css'
      + ' && chown -R 33:33 html && ln -s /etc/hostname linked && printf kept > mods/kept.txt');

    await moved(mark, ['export.zip', 'html', 'linked']);

    expect(await atTop()).to.have.members(['.flux-op', 'appdata', 'backup', 'logs', 'lost+found', 'mods']);
    expect(await sh(`cat ${volume}/mods/kept.txt`), 'the mount beside them stays').to.equal('kept');
    expect(await sh(`cat ${unclaimed}/export.zip`)).to.equal('export');
    expect(await sh(`cat ${unclaimed}/html/index.html ${unclaimed}/html/css/site.css`)).to.equal('pagestyle');
    expect(await sh(`stat -c "%u:%g" ${unclaimed}/html/css/site.css`), 'owners travel with the tree').to.equal('33:33');
    expect(await sh(`readlink ${unclaimed}/linked`), 'a link is moved, not followed').to.equal('/etc/hostname');
    expect(await topIsFixed(), 'the top folder is fixed again').to.equal(true);
  });

  it('keeps an entry beside one of its name that is already there', async function () {
    this.timeout(300000);
    const mark = subject().getLastEventId();
    await putAtTop('mkdir html && printf second > html/index.html');

    await moved(mark, ['html']);

    expect(await sh(`cat ${unclaimed}/html/index.html`), 'the first stays as it was').to.equal('page');
    expect(await sh(`cat ${unclaimed}/html.1/index.html`)).to.equal('second');
  });

  it('moves the folder of a mount an update drops, and gives a mount of that name a new folder later', async function () {
    this.timeout(900000);
    await sh(`printf world > ${volume}/logs/run.log`);

    let mark = subject().getLastEventId();
    await update('/appdata|m:mods:/mods');
    await moved(mark, ['logs']);
    expect(await atTop()).to.have.members(['.flux-op', 'appdata', 'backup', 'lost+found', 'mods']);
    expect(await sh(`cat ${unclaimed}/logs/run.log`)).to.equal('world');

    mark = subject().getLastEventId();
    await update('/appdata|m:mods:/mods|m:logs:/logs');
    await waitFor(async () => (await atTop()).includes('logs'), { timeout: 240000, interval: 2000, label: 'the mount added again has a folder' });
    expect(await sh(`ls -A ${volume}/logs | wc -l`), 'the new folder is empty').to.equal('0');
    expect(await sh(`cat ${unclaimed}/logs/run.log`), 'what the dropped mount held is still there').to.equal('world');
    expect(await sh(`cat ${volume}/mods/kept.txt`)).to.equal('kept');
  });
});
