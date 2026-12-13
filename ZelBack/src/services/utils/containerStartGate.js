// What stands between FluxOS and starting an app container.
//
// A check of the node's CPUs uses every one of them, so it and a running app never
// overlap: a start asked for during a check waits for it to end, and a check asked
// for during a start does not run. And a node can refuse every start, for as long
// as it has a reason to.
//
// Its own module because dockerService asks it and what runs a check asks
// dockerService.

let checking = null;
let starting = 0;
let refusal = null;

/**
 * Runs a check that no container start may overlap. A refusal it makes stands
 * before any start that waited for it goes on.
 * @param {function(): Promise<*>} check
 * @returns {Promise<*>} What it answered; undefined, and nothing run, while a
 *   container is being started or another check runs.
 */
function whileNoneStarts(check) {
  if (starting || checking) return Promise.resolve(undefined);
  const run = Promise.resolve().then(check);
  checking = run.catch(() => {}).finally(() => { checking = null; });
  return run;
}

/**
 * Starts a container once any check under way has ended.
 * @param {string} name The container, for the refusal.
 * @param {function(): Promise<*>} startContainer
 * @returns {Promise<*>} What the start answered.
 * @throws when this node refuses to start containers.
 */
async function start(name, startContainer) {
  while (checking) {
    // eslint-disable-next-line no-await-in-loop
    await checking;
  }
  if (refusal) throw new Error(`Not starting ${name}: ${refusal}`);
  starting += 1;
  try {
    return await startContainer();
  } finally {
    starting -= 1;
  }
}

/**
 * @param {string|null} reason Why this node starts no container; null to start them again.
 */
function refuse(reason) {
  refusal = reason;
}

/**
 * @returns {string|null} Why this node starts no container, or null when it does.
 */
function refusedBecause() {
  return refusal;
}

module.exports = {
  refuse, refusedBecause, start, whileNoneStarts,
};
