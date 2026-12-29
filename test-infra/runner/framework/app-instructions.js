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
 * Build an instruction as a website does, dated on a node's clock and the newest date it
 * holds for the app, without posting it. `date` and `registration` replace what a website
 * would sign, for an instruction a node is to refuse or to tie with another.
 * @param {object} client - the node it is dated on
 * @param {{wif: string}} key - the signer
 * @param {string} appName
 * @param {string} change - an APP_CHANGES value
 * @param {{component?: string, force?: boolean, delegation?: object, date?: number, registration?: string}} [options]
 * @returns {Promise<object>} the signed instruction
 */
export async function signedInstruction(client, key, appName, change, {
  component, force, delegation, date, registration,
} = {}) {
  const read = await readInstructions(client, appName);
  if (read.status !== 200) throw new Error(`GET /apps/instructions/${appName} answered ${read.status}: ${JSON.stringify(read.data)}`);
  const answer = read.data.data;
  return signInstruction(key, {
    app: answer.name,
    registration: registration ?? answer.registration,
    change,
    component,
    force,
    date: date ?? instructionDate(answer.nodeTime, newestHeld(answer)),
  }, delegation);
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
export async function instruct(client, key, appName, change, options = {}) {
  const signed = await signedInstruction(client, key, appName, change, options);
  return { signed, res: await postInstruction(client, signed) };
}

// Where a pass over an app's instructions waits before it reads any (fluxEventBus).
const BEFORE_PASS = 'instructions:beforePass';

/**
 * Has a node hold several instructions for an app before it acts on any: its passes over the app
 * are held, each instruction is posted to it, and the passes go on.
 * @param {object} client - the node
 * @param {{wif: string}} key - the signer
 * @param {string} appName
 * @param {Array<[string, object?]>} given - [change, options] in signing order, as `instruct` takes them
 * @returns {Promise<Array<{change: string, component: string|null, date: number}>>}
 */
export async function giveTogether(client, key, appName, given) {
  await client.holdCheckpoint(BEFORE_PASS, appName);
  const instructions = [];
  try {
    for (const [change, options = {}] of given) {
      // eslint-disable-next-line no-await-in-loop
      const { signed, res } = await instruct(client, key, appName, change, options);
      if (res.status !== 200) throw new Error(`giveTogether: ${change} answered ${res.status}: ${JSON.stringify(res.data)}`);
      instructions.push({ change, component: options.component ?? null, date: Number(/ date=(\d+)/.exec(signed.line)[1]) });
    }
  } finally {
    await client.releaseCheckpoint(BEFORE_PASS, appName);
  }
  return instructions;
}

/**
 * What a node did to an app since an event, in order: `reinstall app`, `redeploy app`,
 * `reinstall <component>`, `redeploy <component>`, `restart <component>`, `remove app`.
 * @param {object} client
 * @param {string} appName
 * @param {number} after - an event id
 * @returns {string[]}
 */
export function operationsOn(client, appName, after) {
  const what = {
    'app:rebuilt': (d) => d.name === appName && 'reinstall app',
    'app:softRedeployed': (d) => d.name === appName && 'redeploy app',
    'app:componentRedeployed': (d) => d.name === appName && `${d.hard ? 'reinstall' : 'redeploy'} ${d.component}`,
    'app:restartRequested': (d) => d.restarted && d.identifier.endsWith(`_${appName}`) && `restart ${d.identifier.split('_')[0]}`,
    'apps:instructionApplied': (d) => d.app === appName && d.kind === 'remove' && d.done === 'carried out' && 'remove app',
  };
  return client.getEventBuffer().filter((e) => e.id > after).map((e) => what[e.event]?.(e.data)).filter(Boolean);
}

/**
 * Whether a node has settled an instruction since an event: for the app, or for each of its components.
 * @param {object} client
 * @param {string} appName
 * @param {{change: string, component: string|null, date: number}} instruction - a one-off
 * @param {string[]} components - the app's; none for an app of one, whose instructions are all the app's
 * @param {number} after - an event id
 * @returns {boolean}
 */
export function hasSettled(client, appName, instruction, components, after) {
  const settledFor = client.getEventBuffer().filter((e) => e.id > after && e.event === 'apps:instructionApplied'
    && e.data.app === appName && e.data.kind === instruction.change && e.data.date >= instruction.date)
    .map((e) => e.data.component);
  if (instruction.component !== null) return settledFor.includes(instruction.component);
  return settledFor.includes(null) || (components.length > 0 && components.every((name) => settledFor.includes(name)));
}
