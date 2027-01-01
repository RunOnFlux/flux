/*
 * A backup archives a synced folder whose index holds nothing once every node sharing
 * the folder is shown to hold nothing either, and refuses it while one cannot be.
 *
 * An empty index is this node's view, and a node that has not heard a peer's index sees
 * nothing where the peer holds files. The backup asks each other holder of the app for
 * its device and its position in its own index of the folder, and archives only when
 * this node holds every other device's index up to that position, with the device
 * connected.
 *
 * Three nodes hold an s: app whose folder no one writes. The subject is the middle of
 * the ring. Its first backup finds the folder empty everywhere and archives it. Then its
 * syncthing is cut from both peers and one of them writes a file: the subject's index is
 * still empty, and the backup refuses, naming the peer it cannot reach.
 *
 * A device connected whose index has not yet arrived is the window between syncthing's
 * hello and its first index message, which the harness cannot hold open; the unit
 * suite covers that refusal.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { execInContainer, blockTraffic, unblockTraffic } from '../framework/container.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import {
  isDaemonUp, getFolderConfig, getFolderStatus, getDeviceId, getRemoteState, dropConnections,
} from '../framework/syncthing-real.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const API_PORT = 16127;
const SYNCTHING_PORT = API_PORT + 2;
const HOLDERS = [0, 1, 2];
const SUBJECT = 1;
const WRITER = 2;

describe('an empty synced folder is archived once every node sharing it holds nothing', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2eemptybk${Date.now()}`;
  const comp = 'dumps';
  const folder = `flux${comp}_${appName}`;
  const root = `/mnt/appdata/flux-apps/${folder}`;
  const archive = `${root}/backup/local/backup_${comp}.tar.gz`;
  const client = (i) => env.clients[i];
  const peers = HOLDERS.filter((i) => i !== SUBJECT);
  let auth;

  const archiveExists = async () => (await execInContainer(client(SUBJECT).container, `test -f ${archive}`)).exitCode === 0;

  // What the backup's own check needs, read from the daemons: every peer connected to
  // the subject, and the subject holding each peer's index to the position that peer's
  // own daemon reports.
  const subjectHoldsEveryIndex = async () => {
    const checks = await Promise.all(peers.map(async (i) => {
      const device = await getDeviceId(client(i));
      const own = (await getFolderStatus(client(i), folder)).sequence;
      const held = (await getFolderStatus(client(SUBJECT), folder)).remoteSequence?.[device] ?? 0;
      return held === own && (await getRemoteState(client(SUBJECT), folder, device)) === 'valid';
    }));
    return checks.every(Boolean);
  };

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: {
        fluxapps: { minOutgoing: 1, minIncoming: 1 },
      },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(env.clients.map((c, i) => waitFor(() => isDaemonUp(c), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));

    await pushTestApp(appName, 'v1', 'emptybk');
    const app = await buildSeedableApp({
      env,
      name: appName,
      instances: HOLDERS.length,
      compose: [{
        name: comp,
        description: 'a synced folder no one writes',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: [80],
        containerData: 's:/appdata',
        cpu: 0.1,
        ram: 100,
        hdd: 1,
        repoauth: '',
      }],
    });
    await installOnNodes(env, app, HOLDERS);
    await Promise.all(HOLDERS.map((i) => waitForUp(client(i), appName, `node ${i} runs the app`, { timeout: 300000, interval: 3000 })));
    await waitFor(async () => ((await getFolderConfig(client(SUBJECT), folder))?.devices ?? []).length === HOLDERS.length, {
      timeout: 180000, interval: 2000, label: 'the subject shares the folder with both peers',
    });
    await waitFor(subjectHoldsEveryIndex, {
      timeout: 180000, interval: 2000, label: 'the subject holds both peers\' indexes, connected',
    });
    const status = await getFolderStatus(client(SUBJECT), folder);
    expect(status.globalFiles, 'the folder starts with no files').to.equal(0);

    auth = await authenticate(client(SUBJECT).url, appOwnerKey());
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('archives the folder when both peers hold nothing either', async function () {
    this.timeout(300000);
    const mark = client(SUBJECT).getLastEventId();

    const body = await client(SUBJECT).appendBackupTask(appName, [comp], auth.zelidauth);

    expect(body).to.not.match(/Refusing/i);
    const decided = await client(SUBJECT).waitForEvent('backup:emptyFolder', (e) => e.folderId === folder, 60000, { afterId: mark });
    expect(decided.data.code).to.equal('EMPTY_EVERYWHERE');
    await waitFor(() => archiveExists(), { timeout: 120000, interval: 2000, label: 'archive written' });
  });

  it('refuses the folder while a peer holding a file it has not received cannot be reached', async function () {
    this.timeout(420000);
    await execInContainer(client(SUBJECT).container, `rm -f ${archive}`);
    const others = peers.map((i) => client(i).ip);
    await blockTraffic(client(SUBJECT).container, others, SYNCTHING_PORT);
    try {
      await dropConnections(client(SUBJECT), peers.map(client));
      await execInContainer(client(WRITER).container, `printf 'a-dump\\n' > ${root}/appdata/B_1.sql`);
      await waitFor(async () => (await getFolderStatus(client(WRITER), folder)).globalFiles === 1, {
        timeout: 120000, interval: 2000, label: 'the writer has indexed its file',
      });
      expect((await getFolderStatus(client(SUBJECT), folder)).globalFiles, 'the subject has not heard of the file').to.equal(0);
      const mark = client(SUBJECT).getLastEventId();

      const body = await client(SUBJECT).appendBackupTask(appName, [comp], auth.zelidauth);

      expect(body).to.match(/Refusing to back up an incomplete copy/i);
      expect(body).to.match(/nothing in the sync index yet/i);
      const decided = await client(SUBJECT).waitForEvent('backup:emptyFolder', (e) => e.folderId === folder, 60000, { afterId: mark });
      expect(decided.data.code).to.equal('PEER_NOT_CONNECTED');
      expect(await archiveExists(), 'an archive was written anyway').to.equal(false);
    } finally {
      await unblockTraffic(client(SUBJECT).container, others, SYNCTHING_PORT);
    }
  });
});
