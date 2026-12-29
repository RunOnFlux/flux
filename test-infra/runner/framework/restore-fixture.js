// A component's data as a restore meets it, and the damage a restore that stops part
// way through leaves.
//
// The restore clears appdata with `find <appdata> -mindepth 1 -delete`, in a file
// operation's container, and fails when anything in it cannot be removed. A directory
// made immutable keeps itself and what it holds while every other entry is deleted, so
// the failed clear leaves appdata part deleted and part kept: neither the old copy nor
// the archive.
//
// syncthing rebuilds a missing file from any local block with the same hash, in any
// folder. Each file written here ends with a line naming its component, so no two
// components' data share a block and a copy cut off from its peers cannot heal from
// another app's folder on the same node. readAppdata takes that line off again.

import { expect } from 'chai';
import { execInContainer, isAppContainerRunning } from './container.js';
import { dbClient } from './db-client.js';
import { stageArtifact } from './external-http-control.js';
import { waitFor } from './wait.js';

// A component's volume root, which is the root of its syncthing folder too.
export const componentDir = (appName, component = appName) => `/mnt/appdata/flux-apps/flux${component}_${appName}`;
export const appdataOf = (appName, component = appName) => `${componentDir(appName, component)}/appdata`;
export const localArchiveOf = (appName, component = appName) => `${componentDir(appName, component)}/backup/local/backup_${component.toLowerCase()}.tar.gz`;

// The entries a component's data holds before the restore: three files the clear
// deletes, and one inside the directory it cannot.
export const ORIGINAL = Object.freeze({ 'a.txt': 'original-a', 'b.txt': 'original-b', 'locked/kept.txt': 'original-kept' });
export const DELETED_BY_CLEAR = Object.freeze(['a.txt', 'b.txt']);
// the line that ends every file writeAppdata writes
const identityLine = (appName, component) => `\n${component}_${appName}`;

async function run(client, command, what) {
  const r = await execInContainer(client.container, command);
  expect(r.exitCode, `${what}: ${r.output}`).to.equal(0);
  return r.stdout;
}

const quoted = (text) => `'${String(text).replace(/'/g, "'\\''")}'`;

/**
 * Writes `files` (relative path -> content) into the component's appdata, and reads
 * each back.
 */
export async function writeAppdata(client, appName, component, files = ORIGINAL) {
  const root = appdataOf(appName, component);
  const writes = Object.entries(files).map(([path, content]) => `mkdir -p "$(dirname ${root}/${path})" && printf %s ${quoted(`${content}${identityLine(appName, component)}`)} > ${root}/${path}`);
  await run(client, writes.join(' && '), `writing ${component}'s appdata`);
  expect(await readAppdata(client, appName, component, Object.keys(files)), `${component}'s appdata as written`).to.deep.equal(files);
}

const ABSENT = '__absent__';

/**
 * @returns {Promise<object>} relative path -> content, null for a file that is absent
 */
export async function readAppdata(client, appName, component, paths) {
  const root = appdataOf(appName, component);
  const out = {};
  // eslint-disable-next-line no-restricted-syntax
  for (const path of paths) {
    // eslint-disable-next-line no-await-in-loop
    const r = await execInContainer(client.container, `test -f ${root}/${path} && cat ${root}/${path} || printf %s ${ABSENT}`);
    const suffix = identityLine(appName, component);
    if (r.stdout === ABSENT) out[path] = null;
    else out[path] = r.stdout.endsWith(suffix) ? r.stdout.slice(0, -suffix.length) : r.stdout;
  }
  return out;
}

/**
 * Makes appdata/locked immutable, so a clear removes everything else and fails.
 */
export async function lockPart(client, appName, component = appName) {
  const dir = `${appdataOf(appName, component)}/locked`;
  await run(client, `test -d ${dir} && chattr +i ${dir}`, `locking ${dir}`);
  const attrs = await run(client, `lsattr -d ${dir}`, `reading ${dir}'s attributes`);
  expect(attrs.split(/\s+/)[0], `${dir} is immutable`).to.contain('i');
}

export async function unlockPart(client, appName, component = appName) {
  await execInContainer(client.container, `chattr -i ${appdataOf(appName, component)}/locked 2>/dev/null; true`);
}

/**
 * Puts a local backup archive holding `files` where a local restore reads it.
 */
export async function stageLocalArchive(client, appName, component, files) {
  const stage = `/tmp/stage-${component}_${appName}`;
  const writes = Object.entries(files).map(([path, content]) => `mkdir -p "$(dirname ${stage}/${path})" && printf %s ${quoted(content)} > ${stage}/${path}`);
  const archive = localArchiveOf(appName, component);
  await run(client, `rm -rf ${stage} && mkdir -p ${stage} && ${writes.join(' && ')} `
    + `&& mkdir -p "$(dirname ${archive})" && tar -czf ${archive} -C ${stage} .`, `staging ${component}'s archive`);
  const listed = await run(client, `tar -tzf ${archive}`, `listing ${archive}`);
  Object.keys(files).forEach((path) => expect(listed, `${archive} holds ${path}`).to.contain(path));
}

// The last line a backup or a restore sends when it has run to its end. One that failed sends its error instead.
export const TASK_COMPLETED_LINE = 'Finalizing...';

/**
 * Takes a backup of the app's components, and waits for the app to run again: a
 * backup ends by starting the app.
 * @param {object} client The node.
 * @param {string} appName
 * @param {string} zelidauth The owner's session.
 * @param {{components?: string[]}} [options] The components to back up; the app's one component by default.
 * @returns {Promise<string>} What the node answered.
 */
export async function takeBackup(client, appName, zelidauth, { components = [appName] } = {}) {
  const body = await client.appendBackupTask(appName, components, zelidauth);
  await waitFor(() => isAppContainerRunning(client.container, appName), { timeout: 120000, interval: 2000, label: `${appName} runs after the backup` });
  return body;
}

/**
 * Builds a tar.gz on the node, so it is of the tar the node itself writes, and
 * hands its bytes to the HTTP stub: the node fetches it over a socket from
 * artifactUrl(name).
 * @param {object} client The node the archive is built on.
 * @param {string} name The artifact's name at the stub.
 * @param {object} [options]
 * @param {object} [options.files] Relative path -> content.
 * @param {object} [options.randomFiles] Relative path -> a size as `head -c` takes it ('48K'), of random bytes.
 * @param {number} [options.inflateBy] Bytes the declared content-length is longer than the body by: a download that stops short.
 * @param {number|null} [options.stallAfter] Bytes the stub sends before it holds the transfer.
 * @returns {Promise<{bytes: number, declaredLength: number|null}>}
 */
export async function publishArchive(client, name, {
  files = {}, randomFiles = {}, inflateBy = 0, stallAfter = null,
} = {}) {
  const stage = `/tmp/pub-${name}`;
  const writes = [
    ...Object.entries(files).map(([path, content]) => `mkdir -p "$(dirname ${stage}/${path})" && printf %s ${quoted(content)} > ${stage}/${path}`),
    ...Object.entries(randomFiles).map(([path, size]) => `mkdir -p "$(dirname ${stage}/${path})" && head -c ${size} /dev/urandom > ${stage}/${path}`),
  ];
  expect(writes.length, `the archive ${name} holds no file`).to.be.above(0);
  const base64 = (await run(client, `rm -rf ${stage} && mkdir -p ${stage} && ${writes.join(' && ')} `
    + `&& tar -czf - -C ${stage} . | base64 -w0 && rm -rf ${stage}`, `building the archive ${name}`)).trim();
  expect(base64.length, `the bytes of the archive ${name}`).to.be.above(0);
  const bytes = Buffer.from(base64, 'base64').length;
  const declaredLength = inflateBy ? bytes + inflateBy : null;
  const staged = await stageArtifact(name, base64, { declaredLength, stallAfter });
  expect(staged.ok, `staging the archive ${name}: ${JSON.stringify(staged)}`).to.equal(true);
  return { bytes, declaredLength };
}

export async function archiveDigest(client, appName, component = appName) {
  const r = await execInContainer(client.container, `md5sum ${localArchiveOf(appName, component)} 2>/dev/null | cut -d' ' -f1`);
  return r.stdout.trim() || null;
}

/**
 * Whether an unfinished restore holds the component on node `index` (0-based):
 * true, false, or null where the node keeps no runtime record of it.
 */
export function restoreRecord(index, identifier) {
  return dbClient(index + 1).restoreUnfinished(identifier);
}

/**
 * The node's /apps/componentstates answer for an app, as the holder of `zelidauth`.
 */
export function componentStates(client, appName, zelidauth) {
  return client.getAuthed(`/apps/componentstates/${appName}`, zelidauth);
}

/**
 * Restores `component` from its local archive.
 * @returns {Promise<string>} the restore's response
 */
export function restoreLocal(client, appName, components, zelidauth) {
  return client.appendRestoreTask(appName, components.map((component) => ({ component, restore: true })), 'local', zelidauth);
}

/**
 * The record writes a node published for a component since `afterId`, in order.
 */
export function recordWrites(client, identifier, afterId) {
  return client.getEventBuffer()
    .filter((e) => e.id > afterId && e.event === 'restore:record' && e.data?.identifier === identifier)
    .map((e) => e.data.unfinished);
}
