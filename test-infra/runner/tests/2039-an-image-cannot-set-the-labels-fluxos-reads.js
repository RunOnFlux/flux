/*
 * An image cannot set a label FluxOS reads. Docker copies an image's own labels
 * onto every container created from it, and keeps any key the create does not
 * set. Every key under runonflux. and flux. is FluxOS's: a container holds
 * FluxOS's value for each, and an empty one for any other the image carries.
 *
 * One image sets them all — the role, app, component, owner and test run a
 * container belongs to, CPU burst and its cores, and two keys FluxOS does not use
 * — beside one label outside the namespace, which must reach the container and is
 * the canary that the image's labels reach it at all.
 *
 * Its app runs on an ordinary node, owned by an ordinary owner. The same image
 * also runs as an enterprise owner's app on the enterprise node the policy allows
 * that owner: CPU burst is applied there, which is the canary that burst is
 * applied on this fleet at all, at the cores of the app's own specification.
 * And a test run of the image, held while its container is up, holds the
 * test-run labels FluxOS writes.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { execInContainer } from '../framework/container.js';
import { pushBusybox } from '../framework/registry-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { buildAppSpec, registerApp } from '../framework/app-helper.js';
import { bootAndPeer, seedSpawnerApp } from '../framework/reconciler-suite.js';
import { waitFor, waitForAppInstalled, waitForBootSettled } from '../framework/wait.js';
import { appOwnerKey, otherOwnerKeys, nodeKey } from '../framework/keys.js';
import { authenticate } from '../auth.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODE = 1;
const ENTERPRISE_NODE = 2;
const IMAGE_REPO = 'e2eimagelabels';
const ENTERPRISE_CPU = 0.3;
const BEFORE_REMOVAL = 'testrun:beforeRemoval';
const IMAGE_LABELS = Object.freeze({
  'runonflux.role': 'fileop',
  'runonflux.app': 'e2eimageapp',
  'runonflux.component': 'e2eimagecomponent',
  'runonflux.owner': '1ImageOwnerXXXXXXXXXXXXXXXXXXXXXX',
  'runonflux.testrun': 'imagerun',
  'flux.burst.eligible': 'true',
  'flux.burst.cores': '4',
  'runonflux.unused': 'image',
  'flux.unused': 'image',
});
const KEPT = Object.freeze({ 'org.e2e.kept': 'yes' });
const RESERVED_IMAGE_LABELS = Object.keys(IMAGE_LABELS).sort();

describe('2039 an image cannot set the labels FluxOS reads', function suite() {
  this.timeout(900000);

  let env;
  let image;
  const stamp = Date.now();
  const ordinary = `e2eimg${stamp}`;
  const enterprise = `e2eimgent${stamp}`;
  const enterpriseOwner = otherOwnerKeys()[0];
  const container = (appName) => `flux${appName}_${appName}`;
  const node = () => env.clients[NODE];
  const enterpriseNode = () => env.clients[ENTERPRISE_NODE];
  dumpLogsOnFailure(() => env);

  const labelsOf = async (client, name) => {
    const { exitCode, stdout, stderr } = await execInContainer(client.container, `docker inspect -f '{{json .Config.Labels}}' ${name}`);
    expect(exitCode, `docker inspect ${name}: ${stderr}`).to.equal(0);
    return JSON.parse(stdout);
  };
  const reserved = (labels) => Object.fromEntries(Object.entries(labels)
    .filter(([key]) => key.startsWith('runonflux.') || key.startsWith('flux.')));
  const eventsAbout = (client, event, name) => client.getEventBuffer()
    .filter((e) => e.event === event && e.data.name === name);

  const app = (name, ownerKey, cpu) => buildSeedableApp({
    name,
    ownerKey,
    compose: [{
      name,
      description: 'an image that sets the labels FluxOS reads',
      repotag: image,
      ports: [],
      domains: [''],
      environmentParameters: [],
      commands: [],
      containerPorts: [8080],
      containerData: '/tmp',
      cpu,
      ram: 100,
      hdd: 1,
      repoauth: '',
    }],
  });

  before(async function hook() {
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      tickerAutostart: false,
      // a test run is registered from NODE, which wants a peer each way
      configOverrides: { fluxapps: { minOutgoing: 1, minIncoming: 1 } },
      policy: { documents: { enterprisenodes: { [nodeKey(ENTERPRISE_NODE + 1).pubkey]: [enterpriseOwner.zelid] } } },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(env.clients.map((client) => waitForBootSettled(client, 240000)));

    await pushBusybox(IMAGE_REPO, 'v1', 'busybox', { labels: { ...IMAGE_LABELS, ...KEPT } });
    image = `${REGISTRY_REPO_HOST}/${IMAGE_REPO}:v1`;

    const marks = [node().getLastEventId(), enterpriseNode().getLastEventId()];
    await seedSpawnerApp(env, await app(ordinary, appOwnerKey(), 0.1), [NODE]);
    await seedSpawnerApp(env, await app(enterprise, enterpriseOwner, ENTERPRISE_CPU), [ENTERPRISE_NODE]);
    await waitForAppInstalled(node(), ordinary, 300000, { afterId: marks[0] });
    await waitForAppInstalled(enterpriseNode(), enterprise, 300000, { afterId: marks[1] });
  });

  afterEach(async () => {
    await node()?.releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async () => {
    await env?.teardown();
  });

  it("holds FluxOS's own value for every reserved label its image sets", async () => {
    const labels = await labelsOf(node(), container(ordinary));

    expect(labels['org.e2e.kept'], 'fixture: the image\'s labels do not reach its container').to.equal('yes');
    expect(reserved(labels)).to.deep.equal({
      'runonflux.role': 'app',
      'runonflux.app': ordinary,
      'runonflux.component': ordinary,
      'runonflux.owner': appOwnerKey().zelid,
      'runonflux.testrun': '',
      'flux.burst.eligible': 'false',
      'flux.burst.cores': '',
      'runonflux.unused': '',
      'flux.unused': '',
    });
  });

  it('says which reserved labels the image tried to set', async () => {
    const [said] = eventsAbout(node(), 'container:imageLabelsOverridden', container(ordinary));

    expect(said, 'no node said the image set reserved labels').to.not.equal(undefined);
    expect(said.data.labels).to.deep.equal(RESERVED_IMAGE_LABELS);
    expect(said.data.image).to.equal(image);
  });

  it('applies CPU burst only to an app FluxOS marked for it', async () => {
    // the canary: burst is applied on this fleet, to the enterprise app on its node
    expect(eventsAbout(enterpriseNode(), 'container:burst', container(enterprise)), 'fixture: burst was never applied').to.not.be.empty;
    expect(eventsAbout(node(), 'container:burst', container(ordinary)), 'burst was applied to an app FluxOS did not mark for it').to.deep.equal([]);
  });

  it("applies an enterprise app's burst at its own cores, not its image's", async () => {
    const labels = await labelsOf(enterpriseNode(), container(enterprise));
    const [burst] = eventsAbout(enterpriseNode(), 'container:burst', container(enterprise));

    expect(burst, 'no burst was applied to the enterprise app').to.not.equal(undefined);
    expect(labels['flux.burst.eligible']).to.equal('true');
    expect(labels['flux.burst.cores']).to.equal(String(ENTERPRISE_CPU));
    expect(labels['runonflux.owner']).to.equal(enterpriseOwner.zelid);
    expect(burst.data.cores).to.equal(ENTERPRISE_CPU);
  });

  it('lists the app as the app its container is', async () => {
    const running = await node().get('/apps/listrunningapps');
    const names = (running.data || []).map((c) => c.Names[0].replace(/^\//, ''));

    expect(names, 'the app\'s container is not listed as an app').to.include(container(ordinary));
    const installed = await node().get('/apps/installedapps');
    expect((installed.data || []).map((a) => a.name)).to.include(ordinary);
  });

  it("holds FluxOS's own test-run labels on a test run of the image", async function test() {
    this.timeout(420000);
    const name = `e2eimgrun${stamp}`;
    const spec = buildAppSpec({
      name,
      compose: [{
        name,
        description: 'a test run of an image that sets the labels FluxOS reads',
        repotag: image,
        ports: [],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: [8080],
        containerData: '/tmp',
        cpu: 0.1,
        ram: 100,
        hdd: 1,
        repoauth: '',
      }],
    });
    await waitFor(async () => {
      const [outgoing, incoming] = await Promise.all([node().getPeers(), node().getIncomingPeers()]);
      return (outgoing.data?.length ?? 0) >= 1 && (incoming.data?.length ?? 0) >= 1;
    }, { timeout: 120000, interval: 2000, label: 'the registering node has a peer each way' });
    const registered = await registerApp(node().url, nodeKey(NODE + 1), spec);
    expect(registered.status, `fixture: the registration was refused: ${JSON.stringify(registered)}`).to.equal('success');
    await waitFor(async () => (await node().getTempMessages(registered.data)).data?.length > 0, {
      timeout: 60000, interval: 2000, label: 'the node holds the temporary message',
    });

    const mark = node().getLastEventId();
    await node().holdCheckpoint(BEFORE_REMOVAL, name);
    const { zelidauth } = await authenticate(node().url, appOwnerKey());
    const testing = node().testAppInstall(registered.data, zelidauth).catch((error) => error);
    const { data: started } = await node().waitForEvent('testrun:started', (d) => d.app === name, 180000, { afterId: mark });
    await node().waitForEvent('checkpoint:held', (d) => d.name === BEFORE_REMOVAL && d.key === name, 60000, { afterId: mark });

    const [runContainer] = started.containers;
    const labels = await labelsOf(node(), runContainer);
    const [said] = eventsAbout(node(), 'container:imageLabelsOverridden', runContainer);
    await node().releaseCheckpoint(BEFORE_REMOVAL, name);
    await testing;

    expect(labels['org.e2e.kept'], 'fixture: the image\'s labels do not reach the run\'s container').to.equal('yes');
    expect(reserved(labels)).to.deep.equal({
      'runonflux.role': 'testrun',
      'runonflux.app': '',
      'runonflux.component': '',
      'runonflux.owner': '',
      'runonflux.testrun': started.runId,
      'flux.burst.eligible': '',
      'flux.burst.cores': '',
      'runonflux.unused': '',
      'flux.unused': '',
    });
    expect(said?.data.labels, 'no node said the run\'s image set reserved labels').to.deep.equal(RESERVED_IMAGE_LABELS);
  });
});
