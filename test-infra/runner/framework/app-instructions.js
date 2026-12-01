/*
 * App instructions from a suite, built and dated as a website builds them: read the node's
 * time, the app's registration and the newest date it holds from GET
 * /apps/instructions/:appname, date the line at instructionDate of them, sign it with a
 * wallet, and POST it to /apps/instruction.
 *
 * A delegate's instruction carries the owner's delegation; the flux team's and the owner's
 * carry nothing more.
 */
import {
  buildAppInstruction, instructionDate, signLine, walletFromWif,
} from '@runonflux/flux-spec-crypto';
import { HARNESS_NETWORK, resend } from './session-grants.js';

/**
 * What a node holds of an app's instructions (GET /apps/instructions/:appname).
 * @param {object} client - the node
 * @param {string} appName
 * @returns {Promise<{status: number, data: any}>} `data.data` is the answer on success
 */
export async function readInstructions(client, appName) {
  return resend({ url: `${client.url}/apps/instructions/${appName}?_=${Date.now()}`, init: { method: 'GET' } });
}

/**
 * The newest date a node holds among an app's instructions.
 * @param {{app: object, components: object}} answer - readInstructions' data
 * @returns {number|null}
 */
export function newestHeld(answer) {
  const parts = [answer.app, ...Object.values(answer.components ?? {})];
  const dates = parts.flatMap((part) => Object.values(part ?? {}).map((entry) => entry.date));
  return dates.length ? Math.max(...dates) : null;
}

/**
 * Sign an app instruction with a key's wallet.
 * @param {{wif: string}} key - the signer: the owner, the flux team or a delegate
 * @param {{app: string, registration: string, change: string, date: number, component?: string, force?: boolean}} fields
 * @param {{delegation?: string, 'delegation-sig'?: string}} [delegation] - a delegate's
 * @returns {{line: string, sig: string}}
 */
export function signInstruction(key, fields, delegation = {}) {
  const wallet = walletFromWif(key.wif);
  const line = buildAppInstruction({ network: HARNESS_NETWORK, fluxid: wallet.address, ...fields });
  return { line, sig: signLine(line, wallet), ...delegation };
}

/**
 * POST a signed instruction to a node.
 * @param {object} client
 * @param {object} signed - `{line, sig[, delegation, delegation-sig]}`
 * @returns {Promise<{status: number, headers: object, data: any}>}
 */
export async function postInstruction(client, signed) {
  return resend({
    url: `${client.url}/apps/instruction`,
    init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(signed) },
  });
}

/**
 * Build an instruction as a website does, dated on the node it is posted to, and post it.
 * @param {object} client - the node it is posted to
 * @param {{wif: string}} key - the signer
 * @param {string} appName
 * @param {string} change - an APP_CHANGES value
 * @param {{component?: string, force?: boolean, delegation?: object}} [options]
 * @returns {Promise<{signed: object, res: object}>}
 */
export async function instruct(client, key, appName, change, { component, force, delegation } = {}) {
  const read = await readInstructions(client, appName);
  if (read.status !== 200) throw new Error(`GET /apps/instructions/${appName} answered ${read.status}: ${JSON.stringify(read.data)}`);
  const { nodeTime, registration, name } = read.data.data;
  const signed = signInstruction(key, {
    app: name, registration, change, component, force, date: instructionDate(nodeTime, newestHeld(read.data.data)),
  }, delegation);
  return { signed, res: await postInstruction(client, signed) };
}
