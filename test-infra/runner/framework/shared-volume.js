// An app whose components share a volume, on one holder: `data` has the volume,
// `web` mounts its folder, a directory and a file of it, and `side` mounts nothing
// of it. What a suite reads of who is on which filesystem.
import { expect } from 'chai';
import { execInContainer } from './container.js';
import { REGISTRY_REPO_HOST } from './subnet-config.js';
import { waitFor } from './wait.js';

export const FILE = 'app.ini';

const component = (appName, name, containerData) => ({
  name,
  description: `${name} of an app whose components share a volume`,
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

/**
 * @param {string} appName
 * @param {{mode?: string}} [options] mode: data's sync flag, `r:` or `g:`; none by default.
 * @returns {object[]} The compose.
 */
export const sharedVolumeCompose = (appName, { mode = '' } = {}) => [
  component(appName, 'data', `${mode}/appdata`),
  component(appName, 'web', `/tmp|0:/shared|c:0:conf:/conf|cf:0:${FILE}:/etc/${FILE}`),
  component(appName, 'side', '/tmp'),
];

/**
 * @param {function(): object} getClient The holder's client.
 * @param {string} appName
 * @returns {object} What a suite reads and does on that holder.
 */
export function sharedVolumeOn(getClient, appName) {
  const container = (name) => `flux${name}_${appName}`;
  const volume = `/mnt/appdata/flux-apps/${container('data')}`;
  const sh = async (command) => (await execInContainer(getClient().container, `sh -c '${command}'`)).stdout.trim();
  const inApp = (name, command) => sh(`docker exec ${container(name)} /bin/busybox ${command} 2>/dev/null`);
  const inspect = (name, format) => sh(`docker inspect -f "${format}" ${container(name)} 2>/dev/null`);
  const id = (name) => inspect(name, '{{.Id}}');
  const startedAt = (name) => inspect(name, '{{.State.StartedAt}}');
  const isRunning = async (name) => (await inspect(name, '{{.State.Running}}')) === 'true';
  const run = (names, label, timeout = 240000) => waitFor(async () => (await Promise.all(names.map(isRunning))).every(Boolean), {
    timeout, interval: 1000, label,
  });
  const read = (relative) => sh(`cat ${volume}/${relative} 2>/dev/null`);

  // What the volume holds, told by content in each place a container mounts of it: written and read
  // by web, and read by data.
  const put = (content) => inApp('web', `sh -c "echo ${content} > /shared/kept; echo ${content} > /conf/kept; echo ${content} > /etc/${FILE}"`);
  async function held() {
    const [folder, conf, file] = await Promise.all([
      inApp('web', 'cat /shared/kept'), inApp('web', 'cat /conf/kept'), inApp('web', `cat /etc/${FILE}`),
    ]);
    return { folder, conf, file };
  }

  // The filesystem under each path, by its device number: the node's volume, and what
  // each container was given of it.
  async function filesystems() {
    const [node, data, shared, conf, file] = await Promise.all([
      sh(`stat -c %d ${volume}`),
      inApp('data', 'stat -c %d /appdata'),
      inApp('web', 'stat -c %d /shared'),
      inApp('web', 'stat -c %d /conf'),
      inApp('web', `stat -c %d /etc/${FILE}`),
    ]);
    return { node, data, shared, conf, file };
  }
  async function expectOneFilesystem(what) {
    const seen = await filesystems();
    expect(seen.node, `${what}: the node's volume is not read`).to.match(/^\d+$/);
    expect(seen, `${what}: who is not on the node's volume`).to.deep.equal({
      node: seen.node, data: seen.node, shared: seen.node, conf: seen.node, file: seen.node,
    });
    return seen.node;
  }
  // Each writes, and the other and the node read it.
  async function expectWritesCross(what) {
    await inApp('data', `sh -c "echo ${what}-data > /appdata/by-data"`);
    await inApp('web', `sh -c "echo ${what}-web > /shared/by-web; echo ${what}-conf > /conf/by-web; echo ${what}-file > /etc/${FILE}"`);
    expect({
      webReadsData: await inApp('web', 'cat /shared/by-data'),
      dataReadsWeb: await inApp('data', 'cat /appdata/by-web'),
      nodeReadsData: await read('appdata/by-data'),
      nodeReadsConf: await read('conf/by-web'),
      nodeReadsFile: await read(`file-mounts/${FILE}`),
    }, what).to.deep.equal({
      webReadsData: `${what}-data`, dataReadsWeb: `${what}-web`, nodeReadsData: `${what}-data`, nodeReadsConf: `${what}-conf`, nodeReadsFile: `${what}-file`,
    });
  }
  return {
    container, volume, sh, inApp, id, startedAt, isRunning, run, put, held, read, filesystems, expectOneFilesystem, expectWritesCross,
  };
}
