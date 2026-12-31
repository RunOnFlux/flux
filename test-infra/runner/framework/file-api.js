/*
 * An owner's file operations on a component's volume, through the node's routes,
 * each followed to its end: a route that answers with a job is waited on.
 */
import { waitForOperation } from './wait.js';

/**
 * What a file operation came to.
 * @typedef {object} FileOperationOutcome
 * @property {boolean} done Whether the operation was carried out.
 * @property {string|null} refusal The name of the refusal or failure, when it was not.
 * @property {string|null} message What the node said, when it was not.
 */

/**
 * @param {object} client The node.
 * @param {{status: number, data: object}} answer What the route answered.
 * @param {string} zelidauth The owner's session.
 * @returns {Promise<FileOperationOutcome>}
 */
async function outcomeOf(client, answer, zelidauth) {
  const body = answer.data;
  if (answer.status === 202) {
    const job = await waitForOperation(client, body.data.jobId, zelidauth);
    const done = job.status === 'Succeeded';
    return { done, refusal: done ? null : job.status, message: done ? null : job.error ?? null };
  }
  if (body?.status === 'success') return { done: true, refusal: null, message: null };
  return { done: false, refusal: body?.data?.name ?? `HTTP ${answer.status}`, message: body?.data?.message ?? JSON.stringify(body) };
}

const at = (appName, component, relative) => `${appName}/${component}/${encodeURIComponent(relative)}`;

/**
 * Removes an entry of a component's volume.
 * @param {object} client The node.
 * @param {string} appName
 * @param {string} component
 * @param {string} relative The entry, relative to the volume.
 * @param {string} zelidauth The owner's session.
 * @returns {Promise<FileOperationOutcome>}
 */
export async function removeObject(client, appName, component, relative, zelidauth) {
  const answer = await client.request('GET', `/apps/removeobject/${at(appName, component, relative)}`, { headers: { zelidauth } });
  return outcomeOf(client, answer, zelidauth);
}

/**
 * Makes a folder in a component's volume.
 * @param {object} client The node.
 * @param {string} appName
 * @param {string} component
 * @param {string} relative The folder, relative to the volume.
 * @param {string} zelidauth The owner's session.
 * @returns {Promise<FileOperationOutcome>}
 */
export async function createFolder(client, appName, component, relative, zelidauth) {
  const answer = await client.request('GET', `/apps/createfolder/${at(appName, component, relative)}`, { headers: { zelidauth } });
  return outcomeOf(client, answer, zelidauth);
}

/**
 * Renames an entry of a component's volume where it is.
 * @param {object} client The node.
 * @param {string} appName
 * @param {string} component
 * @param {string} relative The entry, relative to the volume.
 * @param {string} newName Its new name.
 * @param {string} zelidauth The owner's session.
 * @returns {Promise<FileOperationOutcome>}
 */
export async function renameObject(client, appName, component, relative, newName, zelidauth) {
  const answer = await client.request('GET', `/apps/renameobject/${at(appName, component, relative)}/${encodeURIComponent(newName)}`, { headers: { zelidauth } });
  return outcomeOf(client, answer, zelidauth);
}

/**
 * Moves an entry of a component's volume to another path in it.
 * @param {object} client The node.
 * @param {string} appName
 * @param {string} component
 * @param {{source: string, destination: string, overwrite?: boolean}} operands Paths relative to the volume; the destination includes the new name.
 * @param {string} zelidauth The owner's session.
 * @returns {Promise<FileOperationOutcome>}
 */
export async function moveObject(client, appName, component, { source, destination, overwrite = false }, zelidauth) {
  const answer = await client.request('POST', '/apps/moveobject', {
    headers: { zelidauth },
    body: {
      appname: appName, component, source, destination, overwrite,
    },
  });
  return outcomeOf(client, answer, zelidauth);
}
