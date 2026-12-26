/*
 * A container start looks at every mount source and then asks docker, and from
 * before the look until docker has answered nothing can create, rename, replace
 * or remove an entry at the top of a volume the container is given from: not
 * root on the node, and not a container holding the whole volume, as a file
 * operation's does.
 *
 * Two apps on one node, restarted with the start held between its look and its
 * request to docker (`containerStart:beforeDocker`):
 *   - one with a file mount, on a node where an earlier release can still hold
 *     the app: its top folder is open at rest, so the hold is the only time it is
 *     fixed, and it is open again once the start has returned;
 *   - one without: its top folder is fixed at rest and stays fixed.
 *
 * Each attempt is made for real during the hold and must fail there; the same
 * rename inside `appdata` succeeds at the same moment, which is the canary that
 * the attempts ran against a volume that takes writes.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushBusybox } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { waitFor } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { execInContainer } from '../framework/container.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { volumeRoot } from '../framework/volume-fixture.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const BEFORE_DOCKER = 'containerStart:beforeDocker';
const FILE = 'settings.json';

describe('nothing changes the top of a volume between a start\'s look and docker\'s start', function () {
  let env;
  let auth;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const withFile = `e2eheldfile${stamp}`;
  const plain = `e2eheldplain${stamp}`;
  const subject = () => env.clients[SUBJECT];
  const containerOf = (name) => `flux${name}_${name}`;

  const run = (command) => execInContainer(subject().container, `sh -c '${command}'`);
  const sh = async (command) => (await run(command)).stdout.trim();
  const topIsFixed = async (name) => (await sh(`lsattr -d ${volumeRoot(name)}`)).split(' ')[0].includes('i');
  const atTop = (name) => sh(`ls -A ${volumeRoot(name)} | sort | tr "\\n" " "`);

  const app = (name, containerData) => buildSeedableApp({
    name,
    compose: [{
      name,
      description: 'busybox',
      repotag: `${REGISTRY_REPO_HOST}/${name}:v1`,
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
    }],
  });

  // Every way an entry at the top could be changed, tried as root on the node and
  // from a container that holds the whole volume. Answers the ones that succeeded.
  async function attemptsThatSucceeded(name) {
    const volume = volumeRoot(name);
    const image = `${REGISTRY_REPO_HOST}/${name}:v1`;
    const inHelper = (command) => `docker run --rm --entrypoint /bin/busybox -v ${volume}:/work ${image} ${command}`;
    const attempts = {
      'root renames appdata away': `mv ${volume}/appdata ${volume}/appdata.away`,
      'root puts a link where appdata is': `ln -sfn / ${volume}/appdata.link && mv -T ${volume}/appdata.link ${volume}/appdata`,
      'root makes a new entry': `mkdir ${volume}/made-during-the-start`,
      'root removes the backup folder': `rmdir ${volume}/backup`,
      'a container holding the volume renames appdata away': inHelper('mv /work/appdata /work/appdata.away'),
      'a container holding the volume makes a link at the top': inHelper('ln -s / /work/to-the-node'),
    };
    const succeeded = [];
    // eslint-disable-next-line no-restricted-syntax
    for (const [what, command] of Object.entries(attempts)) {
      // eslint-disable-next-line no-await-in-loop
      if ((await run(command)).exitCode === 0) succeeded.push(what);
    }
    return succeeded;
  }

  async function restartHeld(name, during) {
    const identifier = `${name}_${name}`;
    const before = await atTop(name);
    const mark = subject().getLastEventId();
    await subject().holdCheckpoint(BEFORE_DOCKER, containerOf(name));
    // The request answers once the restart has ended, so it is awaited after the hold is released.
    const asked = { answer: subject().request('GET', `/apps/apprestart/${name}`, { headers: { zelidauth: auth.zelidauth } }) };
    asked.answer.catch(() => {});
    await waitFor(() => subject().getEventBuffer()
      .some((e) => e.id > mark && e.event === 'checkpoint:held' && e.data.name === BEFORE_DOCKER && e.data.key === containerOf(name)), {
      timeout: 180000, interval: 500, label: `${name}: the start has looked and not yet asked docker`,
    });
    try {
      await during(before);
    } finally {
      await subject().releaseCheckpoint(BEFORE_DOCKER, containerOf(name));
    }
    expect((await asked.answer).status, 'the restart the owner asked for').to.equal(200);
    await subject().waitForEvent(
      'reconciler:actuated', (d) => d.identifier === identifier && d.action === 'restarted', 180000, { afterId: mark },
    );
    expect(await atTop(name), `${name}: the top of the volume is as the start found it`).to.equal(before);
    expect(await sh(`docker inspect -f "{{.State.Running}}" ${containerOf(name)}`)).to.equal('true');
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      tickerAutostart: false,
      configOverrides: { fluxapps: { minOutgoing: 1, minIncoming: 1 } },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });

    await Promise.all([pushBusybox(withFile, 'v1'), pushBusybox(plain, 'v1')]);
    const mark = subject().getLastEventId();
    await installOnNodes(env, await app(withFile, `/appdata|f:${FILE}:/etc/${FILE}`), [SUBJECT]);
    await installOnNodes(env, await app(plain, '/appdata|m:mods:/mods'), [SUBJECT]);
    await Promise.all([withFile, plain].map((name) => subject().waitForEvent(
      'reconciler:actuated', (d) => d.identifier === `${name}_${name}` && d.action === 'firstRunProven', 240000, { afterId: mark },
    )));
    auth = await authenticate(subject().url, appOwnerKey());
    expect(await topIsFixed(withFile), 'a volume with a file mount is open at rest here').to.equal(false);
    expect(await topIsFixed(plain), 'a volume without one is fixed at rest').to.equal(true);
  });

  afterEach(async function () {
    await env?.clients[SUBJECT].releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  [
    [() => withFile, 'a volume whose top folder is open at rest', false],
    [() => plain, 'a volume whose top folder is fixed at rest', true],
  ].forEach(([nameOf, what, fixedAtRest]) => {
    it(`${what} takes no change at its top while a start is between its look and docker`, async function () {
      this.timeout(600000);
      const name = nameOf();
      await restartHeld(name, async () => {
        expect(await topIsFixed(name), 'fixed while the start is held').to.equal(true);
        expect(await attemptsThatSucceeded(name), 'no attempt on the top folder succeeds').to.deep.equal([]);
        // The canary: the same kind of change, one level down, is taken at the same moment.
        const inside = await run(`mkdir ${volumeRoot(name)}/appdata/made && mv ${volumeRoot(name)}/appdata/made ${volumeRoot(name)}/appdata/moved`);
        expect(inside.exitCode, inside.output).to.equal(0);
      });
      expect(await topIsFixed(name), 'as it is kept at rest once the start has returned').to.equal(fixedAtRest);
    });
  });
});
