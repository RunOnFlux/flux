/*
 * A copy of a folder that holds nothing but empty files is given up only to a connected
 * peer that holds every one of them.
 *
 * Three holders of an r: app wanting two, whose data is two empty files, so the newest
 * leaves on the surplus trim if a peer can be shown to hold its folder. Syncthing's
 * completion is of bytes and does not say: it reads 100 for a peer that lacks one of the
 * files.
 *   - with both files on every holder, the newest leaves and the two that stay have them;
 *   - with a third file the leaving copy alone has, while its peers are connected and
 *     cannot take it, the copy is not given up: it runs again and the file is still there,
 *     and the peers have it once they can take it.
 *
 * Real syncthing, because what a daemon reports of a peer's copy is the subject; run it on
 * both of test-infra/syncthing-versions. Before v2.1.2 a directory counts as 128 bytes and
 * is sent again when a file is put into it, so there a peer that lacks the file has not the
 * directory's record either, and its completion shows it.
 *
 * Not here: what else asks whether a peer holds the folder - the seed of a new folder and
 * the heal after an unfinished restore. They read the same answer.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { execInContainer } from '../framework/container.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { surplusCopies } from '../framework/surplus-copy.js';
import { waitFor } from '../framework/wait.js';
import {
  isDaemonUp, getDeviceId, getFolderStatus, getPeerCompletion, holdsEveryFile, readPath, scanFolder,
} from '../framework/syncthing-real.js';
import { fixEntries } from '../framework/volume-fixture.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDERS = [0, 1, 2];
const EMPTY_FILES = ['a.lock', 'b.marker'];
const UNSENT = 'c.unsent';

describe('a surplus copy of a folder of empty files', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const heldApp = `e2eemptyheld${stamp}`;
  const unheldApp = `e2eemptyunheld${stamp}`;
  const {
    folderOf, running, place, letOneLeave, stopOneBeforeItsScan, attemptEnded, verdicts,
  } = surplusCopies(() => env, { holders: HOLDERS, observer: 3 });
  const client = (node) => env.clients[node];

  // An empty file reads as '', one that is not there as null.
  const has = async (node, appdata, name) => (await readPath(client(node), `${appdata}/${name}`)) === '';
  const makeEmpty = async (node, appdata, names) => {
    const made = await execInContainer(client(node).container, `cd "${appdata}" && touch ${names.join(' ')} && chown 1000:1000 ${names.join(' ')}`);
    expect(made.exitCode, `the empty files on node ${node}: ${made.output}`).to.equal(0);
  };

  // The app on every holder, its data the two empty files and no byte more.
  const placeWithEmptyFiles = async (name) => {
    const appdata = `${await place(await buildSeedableSyncthingApp({ name, mode: 'r', instances: HOLDERS.length - 1 }))}/appdata`;
    await makeEmpty(HOLDERS[0], appdata, EMPTY_FILES);
    await scanFolder(client(HOLDERS[0]), folderOf(name));
    await Promise.all(HOLDERS.map(async (node) => {
      await waitFor(() => holdsEveryFile(client(node), folderOf(name), EMPTY_FILES.length), {
        timeout: 120000, interval: 1000, label: `node ${node}'s index lists every file of ${name}`,
      });
      const status = await getFolderStatus(client(node), folderOf(name));
      expect(status.globalFiles, `fixture: files in ${name} on node ${node}`).to.equal(EMPTY_FILES.length);
      const bytes = await execInContainer(client(node).container, `find "${appdata}" -type f -size +0 | wc -l`);
      expect(bytes.stdout.trim(), `fixture: files with bytes in ${name} on node ${node}`).to.equal('0');
    }));
    return appdata;
  };

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: HOLDERS.length + 1,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: { fluxapps: { minOutgoing: 1, minIncoming: 1 }, syncthing: { leavingCopyWaitMs: 30000 } },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(env.clients.map((c, i) => waitFor(() => isDaemonUp(c), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));
    await Promise.all([heldApp, unheldApp].map((name) => pushTestApp(name, 'v1', name, { user: 1000 })));
  });

  afterEach(async function () {
    await Promise.all(HOLDERS.map((node) => client(node).releaseAllCheckpoints()));
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('leaves when a connected peer holds every empty file', async function () {
    this.timeout(900000);
    const appdata = await placeWithEmptyFiles(heldApp);
    const { leaver, staying, mark } = await letOneLeave(heldApp);

    expect(await attemptEnded(leaver, heldApp, mark)).to.include({ proven: true, reason: 'SURPLUS' });
    expect(verdicts(leaver, heldApp, mark).pop(), 'the verdict the copy was removed on').to.include({ safe: true, code: 'SYNCED_ELSEWHERE' });
    const kept = await Promise.all(staying.map((node) => Promise.all(EMPTY_FILES.map((name) => has(node, appdata, name)))));
    expect(kept, 'the empty files on the copies that stay').to.deep.equal(staying.map(() => EMPTY_FILES.map(() => true)));
  });

  it('stays while its connected peers lack one of its empty files', async function () {
    this.timeout(900000);
    const appdata = await placeWithEmptyFiles(unheldApp);
    const {
      leaver, staying, mark, proceed,
    } = await stopOneBeforeItsScan(unheldApp);
    const release = await Promise.all(staying.map((node) => fixEntries(client(node).container, appdata)));
    try {
      await makeEmpty(leaver, appdata, [UNSENT]);
      await proceed();

      expect(await attemptEnded(leaver, unheldApp, mark), 'what the attempt to leave came to').to.include({ proven: false, code: 'COPY_NOT_HELD' });
      expect(await has(leaver, appdata, UNSENT), 'the file only the leaving copy has').to.equal(true);
      // What the copy was judged against: peers that are connected and lack the file, and
      // read as complete wherever the folder holds no bytes.
      const peers = await Promise.all(staying.map(async (node) => getPeerCompletion(client(leaver), folderOf(unheldApp), await getDeviceId(client(node)))));
      peers.forEach((peer, k) => {
        const what = `fixture: node ${staying[k]}'s copy, as the leaving copy's syncthing has it: ${JSON.stringify(peer)}`;
        expect(peer.remoteState, what).to.equal('valid');
        expect(peer.needItems, what).to.be.at.least(1);
        if (peer.globalBytes === 0) expect(peer.completion, what).to.equal(100);
      });
      await waitFor(() => running(leaver, unheldApp), {
        timeout: 120000, interval: 2000, label: 'the copy that was not given up runs again',
      });
    } finally {
      await Promise.all(release.map((letGo) => letGo()));
    }
    await Promise.all(staying.map(async (node) => {
      // A folder with an item it could not place tries again on its own schedule; a scan brings that forward.
      await scanFolder(client(node), folderOf(unheldApp));
      await waitFor(() => has(node, appdata, UNSENT), {
        timeout: 180000, interval: 1000, label: `node ${node} has the file once it can take it`,
      });
    }));
  });
});
