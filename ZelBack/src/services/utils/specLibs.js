const { load, CONTRACT_VERSION } = require('@runonflux/flux-spec-cjs');

// The lowest flux-spec surface this FluxOS can run against. Raise it in the same change
// that starts calling an export added by a later flux-spec release.
//
// The copy installed on a node can be older than the code reading it. Destructuring an
// absent export yields undefined and fails far away as "<name> is not a function", so a
// node whose flux-spec is too old refuses to start rather than serving traffic it
// rejects for a reason nobody can see.
const REQUIRED_CONTRACT_VERSION = 1;

if (!(CONTRACT_VERSION >= REQUIRED_CONTRACT_VERSION)) {
  throw new Error(
    `flux-spec is too old for this FluxOS: contract ${CONTRACT_VERSION ?? '(none)'}, `
    + `requires ${REQUIRED_CONTRACT_VERSION}.`,
  );
}

/**
 * The flux-spec packages, imported once through the CommonJS bridge and flattened
 * into one frozen namespace.
 * @returns {Promise<Readonly<object>>}
 */
async function getSpec() {
  return load();
}

module.exports = { getSpec };
