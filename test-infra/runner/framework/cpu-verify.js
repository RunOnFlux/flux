import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execInContainer } from './container.js';

// The check of a node's CPUs (ZelBack/src/services/cpuVerifyService.js): FluxOS runs
// /usr/libexec/flux/flux-cpuverifyd where it finds it, and a harness node has none until
// a suite installs one here.
//
// The stand-in answers what the suite tells it to, and writes down what was running on
// the node as it ran: which app containers, when it started and when it ended. No
// harness CPU computes wrong, so every failure is the stand-in's.

const PROGRAM = '/usr/libexec/flux/flux-cpuverifyd';
const STATE = '/var/lib/flux-harness/cpuverify';
const DIST = join(dirname(fileURLToPath(import.meta.url)), '../../flux-cpuverifyd/dist/flux-cpuverifyd');

export const CpuAnswer = Object.freeze({ PASS: 'pass', WRONG: 'wrong', HANG: 'hang' });

const STAND_IN = `#!/bin/sh
now_ms() { date +%s%N | cut -c1-13; }
began=$(now_ms)
apps=$(docker ps --format '{{.Names}}' | grep -E '^(flux|zel)' | tr '\\n' ' ')
answer=$(cat ${STATE}/answer)
[ "$answer" = hang ] && exec sleep 600
touch ${STATE}/running
sleep "$(cat ${STATE}/takes)"
echo "$began $(now_ms) $answer $apps" >> ${STATE}/runs
rm -f ${STATE}/running
if [ "$answer" = wrong ]; then
  echo '{"result":"wrong","rounds":1000,"wrong":7,"cpus":[{"cpu":0,"wrong":0},{"cpu":3,"wrong":7}]}'
  exit 1
fi
echo '{"result":"pass","rounds":1000,"wrong":0,"cpus":[{"cpu":0,"wrong":0},{"cpu":3,"wrong":0}]}'
`;

async function inNode(client, command) {
  const r = await execInContainer(client.container, command);
  if (r.exitCode !== 0) throw new Error(`cpu-verify: ${command.slice(0, 80)} failed: ${r.output}`);
  return r.stdout;
}

async function install(client, bytes) {
  // In pieces: one argument holds at most 128 KB.
  const encoded = bytes.toString('base64');
  await inNode(client, `mkdir -p ${dirname(PROGRAM)} ${STATE} && : > ${STATE}/program.b64`);
  for (let i = 0; i < encoded.length; i += 60000) {
    // eslint-disable-next-line no-await-in-loop
    await inNode(client, `printf %s '${encoded.slice(i, i + 60000)}' >> ${STATE}/program.b64`);
  }
  await inNode(client, `base64 -d ${STATE}/program.b64 > ${PROGRAM}.new && chmod 755 ${PROGRAM}.new && mv ${PROGRAM}.new ${PROGRAM}`);
}

/**
 * What the stand-in answers from its next run on.
 * @param {object} client A node client.
 * @param {string} answer A CpuAnswer.
 */
export async function answerCpuCheck(client, answer) {
  await inNode(client, `echo ${answer} > ${STATE}/answer`);
}

/**
 * Gives a node the stand-in. FluxOS runs it at its next check: on its timer, or at its
 * next start.
 * @param {object} client A node client.
 * @param {string} answer A CpuAnswer.
 * @param {object} [opts]
 * @param {number} [opts.takesS] How long a run takes, seconds.
 */
export async function installCpuCheck(client, answer, { takesS = 0.2 } = {}) {
  await inNode(client, `mkdir -p ${STATE} && echo ${takesS} > ${STATE}/takes && : > ${STATE}/runs && rm -f ${STATE}/running`);
  await answerCpuCheck(client, answer);
  await install(client, Buffer.from(STAND_IN));
}

/** Gives a node the real program, built by test-infra/flux-cpuverifyd/build.sh. */
export async function installRealCpuCheck(client) {
  if (!existsSync(DIST)) throw new Error('cpu-verify: no flux-cpuverifyd; run test-infra/flux-cpuverifyd/build.sh');
  await install(client, readFileSync(DIST));
}

/**
 * The stand-in's runs on a node, oldest first.
 * @param {object} client A node client.
 * @returns {Promise<Array<{beganMs: number, endedMs: number, answer: string, apps: string[]}>>}
 *   `apps`: the app containers running as it began.
 */
export async function cpuCheckRuns(client) {
  const text = await inNode(client, `cat ${STATE}/runs`);
  return text.trim().split('\n').filter(Boolean).map((line) => {
    const [began, ended, answer, ...apps] = line.trim().split(/\s+/);
    return {
      beganMs: Number(began), endedMs: Number(ended), answer, apps,
    };
  });
}

/** Whether the stand-in is running on a node now. */
export async function cpuCheckRunning(client) {
  return (await execInContainer(client.container, `test -e ${STATE}/running`)).exitCode === 0;
}

/**
 * The next check that ends on a node with the given verdict.
 * @param {object} client A node client.
 * @param {function(object): boolean} pred Over { state, bad, passes, cpus }.
 */
export async function waitForCpuCheck(client, pred, timeout = 120000, opts = {}) {
  return client.waitForEvent('cpuVerify:checked', pred, timeout, opts);
}
