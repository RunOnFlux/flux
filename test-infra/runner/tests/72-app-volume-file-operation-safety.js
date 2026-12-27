import { describe, it, before, beforeEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { execInContainer } from '../framework/container.js';
import { pushImage, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { waitFor, waitForOperation, restartFluxosAndAwaitRecovery } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import {
  volumeRoot, workRoot, inWork, resetVolume, seedVolumeTree, seedSymlink,
  isSymlink, treeOf, exists, stagingEntries,
} from '../framework/volume-fixture.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// The properties that make these endpoints safe to expose to an app owner, and
// the boot-time recovery that decides whether their data survives a crash.
//
// Every fixture here asserts itself before the test acts on it. Two of this
// feature's security tests have already passed for the wrong reason - one built
// its archive inside a read-only container so no archive existed and every
// "refused" was a missing file, another used `tar -czhf` where -h dereferences,
// so the "symlink" in the archive was a regular file. Both read as clean
// passes. A security test that cannot fail is worse than no test.

const OPERATION_UUID = '11111111-2222-4333-8444-555555555555';
// A fixture uuid for the fake `.flux-op-<uuid>` staging dirs the boot-recovery
// tests plant to prove the sweep's scope. The signal rework deleted this const
// with its old users; the two prefix/own-data tests still plant staging dirs,
// and their first execution (this stack's first full gate) found the hole.
const STAGING_UUID = '66666666-7777-4888-8999-aaaaaaaaaaaa';

describe('app volume file operations - safety and recovery', function () {
  let env;
  let node;
  let auth;
  let executorImage;
  dumpLogsOnFailure(() => env);

  const ts = Date.now();
  const appName = `e2efilesafe${ts}`;
  const volume = volumeRoot(appName);
  const root = workRoot(appName);

  const post = (path, body) => node.request('POST', path, { body, headers: { zelidauth: auth.zelidauth } });

  async function settle(path, body) {
    const accepted = await post(path, body);
    if (accepted.status !== 202) return { accepted, job: null };
    const job = await waitForOperation(node, accepted.data.data.jobId, auth.zelidauth);
    return { accepted, job };
  }

  async function inNode(command) {
    return execInContainer(node.container, command);
  }

  before(async function () {
    this.timeout(600000);
    // The reference is known up front; the COPY has to wait for the fleet,
    // because the registry it copies into is one of the containers
    // createTestEnv starts.
    executorImage = executorImageReference();
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      tickerAutostart: false,
      configOverrides: {
        // A three-node fleet cannot reach the production peer floors: the
        // discovery mesh is a ring needing at least 2*minOutgoing+1 nodes to
        // close, so three can only carry minOutgoing 1. These suites exercise
        // one node's own volume, so the fleet exists to make that node a real
        // one rather than to be peered with.
        fluxapps: {
          minOutgoing: 1,
          minIncoming: 1,
          volumeOperations: { image: executorImage },
        },
      },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });

    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      name: appName,
      compose: [{
        name: appName,
        description: 'file operation safety',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: [80],
        containerData: '/appdata',
        cpu: 0.1,
        ram: 100,
        hdd: 1,
        repoauth: '',
      }],
    });
    await installOnNodes(env, app, [0]);

    node = env.clients[0];
    auth = await authenticate(node.url, appOwnerKey());
    await waitFor(async () => exists(node.container, volume), {
      timeout: 60000, interval: 2000, label: 'app volume mounted',
    });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  beforeEach(async function () {
    this.timeout(60000);
    await resetVolume(node.container, appName);
  });

  describe('symlink containment', () => {
    it('copies a link as a link, so the host file it names is never read', async function () {
      this.timeout(180000);
      await seedVolumeTree(node.container, appName, { 'photos/ordinary.txt': 'plain' });
      // seedSymlink asserts this really IS a link and really points here.
      await seedSymlink(node.container, appName, 'photos/evil', '/etc/shadow');

      // The host's file must be readable from the node for the assertion below
      // to mean anything - if it did not exist, "the copy is not its contents"
      // would be true for the wrong reason.
      const shadow = await inNode('wc -c < /etc/shadow');
      expect(shadow.exitCode, 'the node has no /etc/shadow to protect').to.equal(0);
      const shadowBytes = parseInt(shadow.stdout.trim(), 10);
      expect(shadowBytes).to.be.greaterThan(0);

      const { job } = await settle('/apps/copyobject', {
        appname: appName, component: appName, source: inWork('photos'), destination: inWork('copied'),
      });
      expect(job.status, job.error && JSON.stringify(job.error)).to.equal('Succeeded');

      // cp -a copies the LINK. If it had followed it, this would be a regular
      // file holding the host's shadow file.
      expect(await isSymlink(node.container, `${root}/copied/evil`)).to.equal(true);
      const copied = await inNode(`stat -c '%s' ${root}/copied/evil`);
      expect(parseInt(copied.stdout.trim(), 10)).to.equal('/etc/shadow'.length);
    });

    it('archives a link as a link, in both formats', async function () {
      this.timeout(300000);
      await seedVolumeTree(node.container, appName, { 'photos/ordinary.txt': 'plain' });
      await seedSymlink(node.container, appName, 'photos/evil', '/etc/shadow');

      for (const extension of ['zip', 'tar.gz']) {
        // eslint-disable-next-line no-await-in-loop
        const { job } = await settle('/apps/compressobject', {
          appname: appName, component: appName, source: inWork('photos'), destination: inWork(`archive.${extension}`),
        });
        expect(job.status, `${extension}: ${JSON.stringify(job.error)}`).to.equal('Succeeded');

        // Read the archive's own listing. Info-ZIP without -y follows the link
        // and stores the CONTENTS of what it points at - which is how a link
        // the extract side would refuse becomes ordinary content it accepts.
        //
        // Listed with the executor image rather than with the node's own tools:
        // the node has tar but no unzip, and the image is the toolchain that
        // wrote the archive in the first place.
        // eslint-disable-next-line no-await-in-loop
        const listing = await inNode(
          `docker run --rm -v ${root}:/work --entrypoint sh ${executorImage} -c `
          + `"${extension === 'zip' ? `unzip -l /work/archive.${extension}` : `tar -tvzf /work/archive.${extension}`}"`,
        );
        expect(listing.exitCode, listing.output).to.equal(0);

        if (extension === 'tar.gz') {
          expect(listing.stdout, 'the archive holds a regular file where a link should be')
            .to.match(/lrwxrwxrwx.*evil/);
        } else {
          // zip's listing has no mode column; a stored link is the length of
          // its target, where a followed one is the size of /etc/shadow.
          expect(listing.stdout).to.match(new RegExp(`\\s${'/etc/shadow'.length}\\s.*evil`));
        }

        // The archive must not contain a path naming the container's own mount.
        expect(listing.stdout, 'the archive carries an internal mount path').to.not.match(/\bwork\/photos\b/);
        // eslint-disable-next-line no-await-in-loop
        await inNode(`rm -f ${root}/archive.${extension}`);
      }
    });

    it('archives a link named in a list as a link, in both formats', async function () {
      this.timeout(300000);
      // A list hands the archiver each entry's path, so a listed link is an
      // operand in its own right rather than something met while recursing.
      await seedVolumeTree(node.container, appName, { 'ordinary.txt': 'plain' });
      await seedSymlink(node.container, appName, 'evil', '/etc/shadow');

      for (const extension of ['zip', 'tar.gz']) {
        // eslint-disable-next-line no-await-in-loop
        const { job } = await settle('/apps/compressobject', {
          appname: appName, component: appName, source: [inWork('ordinary.txt'), inWork('evil')], destination: inWork(`listed.${extension}`),
        });
        expect(job.status, `${extension}: ${JSON.stringify(job.error)}`).to.equal('Succeeded');

        // eslint-disable-next-line no-await-in-loop
        const listing = await inNode(
          `docker run --rm -v ${root}:/work --entrypoint sh ${executorImage} -c `
          + `"${extension === 'zip' ? `unzip -l /work/listed.${extension}` : `tar -tvzf /work/listed.${extension}`}"`,
        );
        expect(listing.exitCode, listing.output).to.equal(0);
        if (extension === 'tar.gz') {
          expect(listing.stdout, 'the archive holds a regular file where a link should be')
            .to.match(/lrwxrwxrwx.*evil/);
        } else {
          expect(listing.stdout).to.match(new RegExp(`\\s${'/etc/shadow'.length}\\s.*evil`));
        }
        // eslint-disable-next-line no-await-in-loop
        await inNode(`rm -f ${root}/listed.${extension}`);
      }
    });

    it('refuses a listed path that runs through a link out of the volume', async function () {
      this.timeout(60000);
      // The host file exists, so a refusal is the guard and not a missing file.
      expect((await inNode('test -s /etc/shadow')).exitCode, 'the node has no /etc/shadow to protect').to.equal(0);
      await seedVolumeTree(node.container, appName, { 'ordinary.txt': 'plain' });
      await seedSymlink(node.container, appName, 'escape', '/etc');

      const { accepted } = await settle('/apps/compressobject', {
        appname: appName, component: appName, source: [inWork('ordinary.txt'), inWork('escape/shadow')], destination: inWork('escaped.zip'),
      });

      expect(accepted.status).to.not.equal(202);
      expect(JSON.stringify(accepted.data)).to.match(/outside allowed directory/);
      expect(await exists(node.container, `${root}/escaped.zip`)).to.equal(false);
    });

    for (const [label, reserved] of [
      ['an operation\'s staging', `.flux-op/${STAGING_UUID}/data`],
      ['a syncthing control file', '.stignore'],
    ]) {
      it(`refuses a list naming ${label}, spelled directly or through a link`, async function () {
        this.timeout(60000);
        // Seeded, so each refusal is the reserved-name guard rather than a
        // missing source.
        await seedVolumeTree(node.container, appName, { 'ordinary.txt': 'plain' });
        // An entry of the top folder is the node's to make: its flag is lifted for it,
        // as FluxOS lifts it for a write of its own, and FluxOS fixes it again.
        const seeded = await inNode(`chattr -i ${volume} && mkdir -p "$(dirname ${volume}/${reserved})" && echo "not the owner's" > ${volume}/${reserved}`);
        expect(seeded.exitCode, `FIXTURE: ${reserved} was not made: ${seeded.output}`).to.equal(0);
        // `ln -s ../.. here` in the work folder names the top folder by another spelling.
        await seedSymlink(node.container, appName, 'here', '../..');

        for (const spelling of [reserved, `${inWork('here')}/${reserved}`]) {
          // eslint-disable-next-line no-await-in-loop
          const { accepted } = await settle('/apps/compressobject', {
            appname: appName, component: appName, source: [inWork('ordinary.txt'), spelling], destination: inWork('reserved.zip'),
          });
          expect(accepted.status, spelling).to.not.equal(202);
          expect(JSON.stringify(accepted.data), spelling).to.match(/is not an application's to write/);
        }
        expect(await exists(node.container, `${root}/reserved.zip`)).to.equal(false);
      });
    }

    it('refuses an operation\'s staging as a destination below a link, in a folder that does not exist yet', async function () {
      this.timeout(60000);
      await seedVolumeTree(node.container, appName, { 'ordinary.txt': 'plain' });
      expect(await exists(node.container, `${volume}/.flux-op`), 'FIXTURE: the volume has no staging folder').to.equal(true);
      // `ln -s ../../.flux-op mine` in the work folder: the staging folder by another spelling.
      await seedSymlink(node.container, appName, 'mine', '../../.flux-op');

      const { accepted } = await settle('/apps/compressobject', {
        appname: appName, component: appName, source: [inWork('ordinary.txt')], destination: `${inWork('mine')}/new/out.zip`,
      });

      expect(accepted.status).to.not.equal(202);
      expect(JSON.stringify(accepted.data)).to.match(/is not an application's to write/);
      expect(await exists(node.container, `${volume}/.flux-op/new`), 'a folder was made in the staging folder').to.equal(false);
    });

    it('survives a link pointing at its own parent, in the browser and in a copy', async function () {
      this.timeout(300000);
      // The regression that could take the node down. Measuring a folder used
      // to follow symlinks, so `ln -s .. loop` inside a volume measured itself
      // until the process died - reachable from a copy's capacity check AND
      // from the file browser, which sizes every directory it lists. Both run
      // as the FluxOS process before any container exists, so an app owner
      // could do it by opening their own file manager.
      await seedVolumeTree(node.container, appName, { 'photos/real.txt': 'content' });
      await seedSymlink(node.container, appName, 'photos/loop', '..');

      // The browser must LIST it, promptly, rather than walk forever.
      const listed = await node.request('GET', `/apps/getfolderinfo/${appName}/${appName}/${encodeURIComponent(inWork('photos'))}`, {
        headers: { zelidauth: auth.zelidauth },
      });
      expect(listed.status).to.equal(200);
      const names = (listed.data.data ?? []).map((entry) => entry.name);
      expect(names, JSON.stringify(listed.data)).to.include.members(['real.txt', 'loop']);

      // And a copy of the same folder completes, carrying the link as a link.
      const { job } = await settle('/apps/copyobject', {
        appname: appName, component: appName, source: inWork('photos'), destination: inWork('copied'),
      });
      expect(job.status, JSON.stringify(job.error)).to.equal('Succeeded');
      expect(await isSymlink(node.container, `${root}/copied/loop`)).to.equal(true);
      expect(await treeOf(node.container, `${root}/copied`)).to.deep.equal(['./loop', './real.txt']);

      // FluxOS is still answering, which is the property the whole fix is about.
      const alive = await node.request('GET', '/flux/version');
      expect(alive.status).to.equal(200);
    });

    it('extracts an archive that carries a link, and the link lands as a link', async function () {
      this.timeout(300000);
      await seedVolumeTree(node.container, appName, { 'payload/ordinary.txt': 'plain' });
      await seedSymlink(node.container, appName, 'payload/escape', '/etc/passwd');

      // Built WITHOUT -h. With it, tar dereferences and the archive holds a
      // regular file - which is exactly how the first version of this test
      // passed while proving nothing.
      const built = await inNode(`cd ${root}/payload && tar -czf ${root}/linky.tar.gz .`);
      expect(built.exitCode, built.output).to.equal(0);

      const listing = await inNode(`tar -tvzf ${root}/linky.tar.gz`);
      expect(listing.stdout, 'FIXTURE: the archive does not actually carry a link')
        .to.match(/lrwxrwxrwx.*escape/);

      const { job } = await settle('/apps/extractobject', {
        appname: appName, component: appName, source: inWork('linky.tar.gz'), destination: inWork('unpacked'),
      });

      expect(job.status, JSON.stringify(job.error)).to.equal('Succeeded');

      // A link among an app's own files is data its owner put there, and what
      // bounds a hostile one is the container the extraction runs in. What
      // answers the link left behind is the reader: the walks here lstat and
      // the downloads open with O_NOFOLLOW, so the name is never followed. Had
      // the extraction followed it instead, the volume would now hold the
      // host's file as an ordinary file of its own.
      expect(await isSymlink(node.container, `${root}/unpacked/escape`)).to.equal(true);
      const target = await inNode(`readlink ${root}/unpacked/escape`);
      expect(target.stdout.trim()).to.equal('/etc/passwd');
      expect(await treeOf(node.container, `${root}/unpacked`))
        .to.deep.equal(['./escape', './ordinary.txt']);
    });

    it('refuses to extract an archive carrying an entry that is not data', async function () {
      this.timeout(300000);
      // Where the line is drawn instead. A FIFO is not data: whatever opens one
      // without O_NONBLOCK waits for a writer that never comes, so one
      // published onto a volume is a reader that hangs. tar both carries and
      // recreates them, so an archive is all it takes.
      //
      // Built outside the volume so the archive is all that arrives on it, and
      // on the NODE - the executor's rootfs is read-only, so an archive built
      // there is never created and every "refused" is a missing source file.
      const built = await inNode(
        'rm -rf /tmp/nondata && mkdir -p /tmp/nondata && mkfifo /tmp/nondata/pipe'
        + ' && echo plain > /tmp/nondata/ordinary.txt'
        + ` && (cd /tmp/nondata && tar -czf ${root}/piped.tar.gz .) && rm -rf /tmp/nondata`,
      );
      expect(built.exitCode, built.output).to.equal(0);

      // FIXTURE: without the FIFO this is an archive of one plain file, and the
      // refusal below would be about something else entirely.
      const listing = await inNode(`tar -tvzf ${root}/piped.tar.gz`);
      expect(listing.stdout, 'FIXTURE: the archive does not actually carry a FIFO')
        .to.match(/^p.*pipe$/m);

      const { job } = await settle('/apps/extractobject', {
        appname: appName, component: appName, source: inWork('piped.tar.gz'), destination: inWork('unpacked'),
      });

      expect(job.status).to.equal('Failed');
      expect(await exists(node.container, `${root}/unpacked`)).to.equal(false);

      // And it names the entry, which is what an owner acts on: which of their
      // files did this. Matched on the entry rather than on the reason - the
      // wording belongs to the image, and the image is free to rewrite it.
      const said = JSON.stringify(job.error);
      expect(said, `the refusal does not name the entry: ${said}`).to.match(/pipe/);
    });

    it('gives a different reason for a corrupt archive than for a refused one', async function () {
      this.timeout(300000);
      // The point of capturing the output: two failures a user must respond to
      // differently have to read differently.
      await inNode(`head -c 4096 /dev/urandom > ${root}/rubbish.tar.gz`);

      const { job } = await settle('/apps/extractobject', {
        appname: appName, component: appName, source: inWork('rubbish.tar.gz'), destination: inWork('unpacked'),
      });

      expect(job.status).to.equal('Failed');
      const said = JSON.stringify(job.error);
      expect(said, `no reason given: ${said}`).to.not.match(/^\{"title":"Error","detail":"File operation failed with exit code/);
      expect(said.length, 'the failure carries nothing but a code').to.be.greaterThan(60);
    });
  });

  describe('bounded output', () => {
    it('refuses an archive that expands past the volume, and leaves nothing behind', async function () {
      this.timeout(600000);
      // Built on the NODE, not inside the executor container - that one has a
      // read-only rootfs, so an archive built there is never created and every
      // "refused" is a missing source file.
      //
      // And built OUTSIDE the volume, because the whole point is that it does
      // not fit inside one: the app's volume is a 1 GB loop file, so staging
      // the uncompressed payload there fails before the test begins. Only the
      // finished archive is moved in, which is small.
      const build = await inNode(
        'rm -rf /tmp/bomb && mkdir -p /tmp/bomb'
        + ' && dd if=/dev/zero of=/tmp/bomb/filler bs=1M count=1400 2>/dev/null'
        + ` && (cd /tmp/bomb && tar -czf ${root}/bomb.tar.gz filler)`
        + ' && rm -rf /tmp/bomb',
      );
      expect(build.exitCode, build.output).to.equal(0);

      // FIXTURE: it must be small on disk and large on expansion, or it is not
      // a bomb and the refusal below would be about something else.
      const size = await inNode(`stat -c '%s' ${root}/bomb.tar.gz`);
      const compressed = parseInt(size.stdout.trim(), 10);
      expect(compressed).to.be.lessThan(50 * 1024 * 1024);

      const { job } = await settle('/apps/extractobject', {
        appname: appName, component: appName, source: inWork('bomb.tar.gz'), destination: inWork('unpacked'),
      });

      expect(job.status).to.equal('Failed');
      expect(await exists(node.container, `${root}/unpacked`)).to.equal(false);
      const leftovers = await treeOf(node.container, volume);
      expect(stagingEntries(leftovers), 'staging was not reclaimed').to.deep.equal([]);

      // The user is handed a reason, not a bare exit code: filling the volume,
      // a corrupt archive and one holding non-data are three problems with
      // three answers. A word like "bytes" is not asserted here because tar's
      // own out-of-space message carries it whether or not anything meaningful
      // did - the ceiling itself, refusing BEFORE the volume fills, is proven
      // precisely in flux-op's container suite, where max-bytes is set
      // independent of the disk; here the oversized payload meets the disk
      // first, and what this proves is the refusal and the cleanup.
      const said = JSON.stringify(job.error);
      expect(said, `only a bare exit code: ${said}`).to.not.match(/"detail":"File operation failed with exit code \d+"/);
    });

    it('archives a selection larger than the free space when the archive fits', async function () {
      this.timeout(600000);
      const seed = await inNode(
        `mkdir -p ${root}/big`
        + ` && dd if=/dev/zero of=${root}/big/a bs=1M count=350 2>/dev/null`
        + ` && dd if=/dev/zero of=${root}/big/b bs=1M count=350 2>/dev/null`,
      );
      expect(seed.exitCode, seed.output).to.equal(0);

      // FIXTURE: the sources must be larger than the free space, or this is an
      // ordinary compress and proves nothing about what bounds it.
      const avail = await inNode(`df -B1 --output=avail ${root} | tail -1`);
      const freeBytes = parseInt(avail.stdout.trim(), 10);
      expect(freeBytes).to.be.lessThan(700 * 1024 * 1024);

      const { accepted, job } = await settle('/apps/compressobject', {
        appname: appName, component: appName, source: [inWork('big/a'), inWork('big/b')], destination: inWork('big.zip'),
      });

      expect(accepted.status, JSON.stringify(accepted.data)).to.equal(202);
      expect(job.status, JSON.stringify(job.error)).to.equal('Succeeded');
      const size = await inNode(`stat -c '%s' ${root}/big.zip`);
      expect(parseInt(size.stdout.trim(), 10)).to.be.lessThan(10 * 1024 * 1024);
    });

    it('fails an archive that does not fit, and leaves nothing behind', async function () {
      this.timeout(600000);
      // Random bytes do not compress, so the archive is as large as its source.
      const seed = await inNode(`dd if=/dev/urandom of=${root}/noise.bin bs=1M count=550 2>/dev/null`);
      expect(seed.exitCode, seed.output).to.equal(0);

      // FIXTURE: the archive must be larger than what the volume has left, or
      // it fits and the failure below would be about something else.
      const avail = await inNode(`df -B1 --output=avail ${root} | tail -1`);
      const freeBytes = parseInt(avail.stdout.trim(), 10);
      expect(freeBytes).to.be.lessThan(550 * 1024 * 1024);

      const { accepted, job } = await settle('/apps/compressobject', {
        appname: appName, component: appName, source: inWork('noise.bin'), destination: inWork('noise.zip'),
      });

      expect(accepted.status, JSON.stringify(accepted.data)).to.equal(202);
      expect(job.status).to.equal('Failed');
      expect(await exists(node.container, `${root}/noise.zip`)).to.equal(false);
      const leftovers = await treeOf(node.container, volume);
      expect(stagingEntries(leftovers), 'staging was not reclaimed').to.deep.equal([]);
      const said = JSON.stringify(job.error);
      expect(said, `only a bare exit code: ${said}`).to.not.match(/"detail":"File operation failed with exit code \d+"/);
    });

    it('stops an operation once the volume runs low, so the application keeps room', async function () {
      this.timeout(600000);
      // A large source that compresses to almost nothing, so the archive fits
      // any ceiling and only the free-space floor can stop it.
      const avail = await inNode(`df -B1 --output=avail ${root} | tail -1`);
      const leaveMb = 40;
      const fillMb = Math.floor(parseInt(avail.stdout.trim(), 10) / (1024 * 1024)) - leaveMb;
      const seed = await inNode(`dd if=/dev/zero of=${root}/zeros bs=1M count=${fillMb} 2>/dev/null`);
      expect(seed.exitCode, seed.output).to.equal(0);

      // FIXTURE: the volume must already be under the floor, or the operation
      // runs to completion and this proves nothing about the floor.
      const left = await inNode(`df -B1 --output=avail ${root} | tail -1`);
      const freeBytes = parseInt(left.stdout.trim(), 10);
      expect(freeBytes).to.be.greaterThan(0);
      expect(freeBytes).to.be.lessThan(64 * 1024 * 1024);

      const { accepted, job } = await settle('/apps/compressobject', {
        appname: appName, component: appName, source: inWork('zeros'), destination: inWork('zeros.tar.gz'),
      });

      expect(accepted.status, JSON.stringify(accepted.data)).to.equal(202);
      expect(job.status).to.equal('Failed');
      expect(JSON.stringify(job.error)).to.include('keep free space for the application');
      expect(await exists(node.container, `${root}/zeros.tar.gz`)).to.equal(false);
      const leftovers = await treeOf(node.container, volume);
      expect(stagingEntries(leftovers), 'staging was not reclaimed').to.deep.equal([]);
    });
  });

  describe('boot recovery', () => {
    // What a restart has to put right, and how little that now is.
    //
    // A publish is one atomic exchange, so there is no state where the caller's
    // data is parked under a second name waiting to be placed back - which is
    // what the marker, the recorded identity and most of this block used to be
    // about. Whichever side of the exchange a crash lands on, the destination
    // holds something complete and the staging entry holds something
    // disposable, so the whole of recovery is: delete the staging entry.
    it('reclaims an abandoned staging directory', async function () {
      this.timeout(300000);
      await inNode(`mkdir -p ${volume}/.flux-op/${OPERATION_UUID} && echo scratch > ${volume}/.flux-op/${OPERATION_UUID}/partial`);

      await restartFluxosAndAwaitRecovery(node);

      await waitFor(async () => !await exists(node.container, `${volume}/.flux-op/${OPERATION_UUID}`), {
        timeout: 60000, interval: 2000, label: 'abandoned staging reclaimed',
      });
      expect(await exists(node.container, `${volume}/.flux-op`), 'the staging directory itself was taken').to.equal(true);
    });

    // MIGRATION. A volume that ran an operation before staging moved into its own
    // directory carries the entry at the root instead, and the pass that reads
    // inside the directory looks somewhere it is not. Unreclaimed it also stops
    // being hidden from the owner and starts replicating to every peer.
    it('reclaims a staging directory left at the root by an earlier release', async function () {
      this.timeout(300000);
      // a volume an earlier release left: its top folder took the name
      const left = await inNode(`chattr -i ${volume} && mkdir -p ${volume}/.flux-op-${OPERATION_UUID} && echo scratch > ${volume}/.flux-op-${OPERATION_UUID}/partial`);
      expect(left.exitCode, `FIXTURE: ${left.output}`).to.equal(0);

      await restartFluxosAndAwaitRecovery(node);

      await waitFor(async () => !await exists(node.container, `${volume}/.flux-op-${OPERATION_UUID}`), {
        timeout: 60000, interval: 2000, label: 'legacy staging reclaimed',
      });
    });

    it('leaves a folder whose name merely starts with a reserved prefix', async function () {
      this.timeout(300000);
      // Nothing reserves these prefixes at creation time, so `.flux-op-backups`
      // is a name a user can legitimately choose - and the sweep DELETES what it
      // matches. Matching by prefix alone made that folder vanish on every
      // restart.
      //
      // A negative control needs proof the sweep RAN: "still there" otherwise
      // only means "the sweep has not run yet". So a real staging directory is
      // planted beside the lookalike and waited on - once THAT is reclaimed the
      // sweep has demonstrably run, and the lookalike is asked about then.
      // a folder an owner made at the top before the top folder was fixed
      const made = await inNode(`chattr -i ${volume} && mkdir -p ${volume}/.flux-op-backups && echo mine > ${volume}/.flux-op-backups/keep.txt`);
      expect(made.exitCode, `FIXTURE: ${made.output}`).to.equal(0);
      await inNode(`mkdir -p ${volume}/.flux-op/${STAGING_UUID} && echo scratch > ${volume}/.flux-op/${STAGING_UUID}/partial`);

      await restartFluxosAndAwaitRecovery(node);

      await waitFor(async () => !await exists(node.container, `${volume}/.flux-op/${STAGING_UUID}`), {
        timeout: 60000, interval: 2000, label: 'the sweep has run (its own staging reclaimed)',
      });
      // Nothing names it at the top of the volume, so it is kept where such an
      // entry is kept: where it was, until a reconcile pass moves it into the
      // backup folder.
      const kept = await exists(node.container, `${volume}/.flux-op-backups/keep.txt`)
        || await exists(node.container, `${volume}/backup/unclaimed/.flux-op-backups/keep.txt`);
      expect(kept, 'a lookalike folder was swept').to.equal(true);
    });

    it("leaves the application's own data alone across a restart", async function () {
      this.timeout(300000);
      // The sweep runs over the volume root on every boot, deleting what it
      // recognises. What it must not recognise is anything the app owner put
      // there - including entries named like the artefacts an older image left,
      // which nothing places or reads any more.
      await seedVolumeTree(node.container, appName, {
        'photos/holiday.jpg': 'irreplaceable',
        'notes.txt': 'mine',
      });
      const old = await inNode(`chattr -i ${volume} && mkdir -p ${volume}/.flux-old-${OPERATION_UUID} && echo mine > ${volume}/.flux-old-${OPERATION_UUID}/keep.txt`);
      expect(old.exitCode, `FIXTURE: ${old.output}`).to.equal(0);
      // A real staging directory beside them, so the survival assertions below
      // are made AFTER the sweep has provably run rather than merely after the
      // node is back up - a node that mounts the volume before the sweep fires
      // would pass a premature check trivially.
      await inNode(`mkdir -p ${volume}/.flux-op/${STAGING_UUID} && echo scratch > ${volume}/.flux-op/${STAGING_UUID}/partial`);

      await restartFluxosAndAwaitRecovery(node);
      await waitFor(async () => !await exists(node.container, `${volume}/.flux-op/${STAGING_UUID}`), {
        timeout: 60000, interval: 2000, label: 'the sweep has run (its own staging reclaimed)',
      });

      expect(await exists(node.container, `${root}/photos/holiday.jpg`)).to.equal(true);
      expect(
        await exists(node.container, `${volume}/.flux-old-${OPERATION_UUID}/keep.txt`)
          || await exists(node.container, `${volume}/backup/unclaimed/.flux-old-${OPERATION_UUID}/keep.txt`),
        'the sweep acted on an artefact nothing writes any more',
      ).to.equal(true);
    });
  });
});
