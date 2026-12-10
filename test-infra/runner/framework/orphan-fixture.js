/*
 * An app's containers on a node's docker with no app installed: what FluxOS
 * leaves when an app's row is gone and its containers are not. Each piece is put
 * where FluxOS puts it for an installed app - the volume image beside the apps
 * folder, loop-mounted at the component's folder, the app's docker network, the
 * component's container created and never started, publishing its host ports -
 * and each writer asserts what it wrote.
 */
import { expect } from 'chai';
import { execInContainer } from './container.js';

const APPS_FOLDER = '/mnt/appdata/flux-apps';
const VOLUMES = '/mnt/appdata';

export const orphanAppId = (appName, component) => `flux${component}_${appName}`;
export const orphanFolder = (appName, component) => `${APPS_FOLDER}/${orphanAppId(appName, component)}`;
export const orphanImage = (appName, component) => `${VOLUMES}/${orphanAppId(appName, component)}FLUXFSVOL`;
export const orphanNetwork = (appName) => `fluxDockerNetwork_${appName}`;

async function run(container, command, what) {
  const result = await execInContainer(container, command);
  expect(result.exitCode, `${what}: ${result.stderr || result.stdout}`).to.equal(0);
  return result.stdout;
}

/**
 * A component's volume: an ext4 image loop-mounted at its folder, holding a file.
 * @param {string} container
 * @param {string} appName
 * @param {string} component
 */
export async function plantOrphanVolume(container, appName, component) {
  const image = orphanImage(appName, component);
  const folder = orphanFolder(appName, component);
  await run(container, [
    `fallocate -l 64M ${image}`,
    `mke2fs -q -F -t ext4 ${image}`,
    `mkdir -p ${folder}`,
    `chattr +i ${folder}`,
    `mount -o loop,nosuid,nodev ${image} ${folder}`,
    `mkdir -p ${folder}/appdata`,
    `echo ${component} > ${folder}/appdata/data.txt`,
  ].join(' && '), `the volume of ${component}`);
  expect(await orphanMounted(container, appName, component), `${folder} is not mounted`).to.equal(true);
}

/**
 * The app's docker network.
 * @param {string} container
 * @param {string} appName
 */
export async function plantOrphanNetwork(container, appName) {
  await run(container, `docker network create ${orphanNetwork(appName)} >/dev/null`, `the network of ${appName}`);
}

/**
 * Creates each component's container, unstarted, in one call, so the node's docker
 * shows them together.
 * @param {string} container
 * @param {string} appName
 * @param {string} image - pulled onto the node first
 * @param {Array<{component: string, labelled: boolean, owner?: string, ports?: number[]}>} components
 *   labelled: carries the identity labels FluxOS stamps on a container it creates;
 *   one without them is known by its name alone, as a container from before the labels.
 */
export async function plantOrphanContainers(container, appName, image, components) {
  await run(container, `docker pull -q ${image} >/dev/null`, `the image ${image}`);
  const creates = components.map(({
    component, labelled, owner = 'e2eowner', ports = [],
  }) => [
    'docker create',
    `--name ${orphanAppId(appName, component)}`,
    ...(labelled ? [
      '--label runonflux.role=app',
      `--label runonflux.app=${appName}`,
      `--label runonflux.component=${component}`,
      `--label runonflux.owner=${owner}`,
    ] : []),
    `--network ${orphanNetwork(appName)}`,
    ...ports.map((port) => `-p ${port}:${port}`),
    `--mount type=bind,source=${orphanFolder(appName, component)}/appdata,target=/data`,
    image,
    '>/dev/null',
  ].join(' '));
  await run(container, creates.join(' && '), `the containers of ${appName}`);
}

/**
 * The names of the node's containers, running or not.
 * @param {string} container
 * @returns {Promise<string[]>}
 */
export async function containerNames(container) {
  return (await run(container, 'docker ps -a --format "{{.Names}}"', 'the containers')).split('\n').map((line) => line.trim()).filter(Boolean);
}

/**
 * @param {string} container
 * @param {string} appName
 * @returns {Promise<boolean>}
 */
export async function orphanNetworkExists(container, appName) {
  const names = (await run(container, 'docker network ls --format "{{.Name}}"', 'the networks')).split('\n').map((line) => line.trim());
  return names.includes(orphanNetwork(appName));
}

/**
 * @param {string} container
 * @param {string} appName
 * @param {string} component
 * @returns {Promise<boolean>}
 */
export async function orphanMounted(container, appName, component) {
  const { exitCode } = await execInContainer(container, `findmnt -n ${orphanFolder(appName, component)}`);
  return exitCode === 0;
}

/**
 * @param {string} container
 * @param {string} path
 * @returns {Promise<boolean>}
 */
export async function pathExists(container, path) {
  const { exitCode } = await execInContainer(container, `test -e ${path}`);
  return exitCode === 0;
}

/**
 * The IPv4 rules ufw holds for a port, as `ufw status` lists them.
 * @param {string} container
 * @param {number} port
 * @returns {Promise<string[]>}
 */
export async function portRules(container, port) {
  const { stdout } = await execInContainer(container, 'ufw status; true');
  return stdout.split('\n').map((line) => line.trim()).filter((line) => new RegExp(`^${port}\\s+ALLOW`).test(line));
}
