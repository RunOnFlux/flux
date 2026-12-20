// Facts of the Flux chain that FluxOS counts in.

// One block every 30 s, since the PON fork.
const BLOCK_MS = 30_000;
// fluxd's FLUXNODE_CONFIRM_UPDATE_EXPIRATION_HEIGHT_V4: a node that has not confirmed within
// this many blocks of its last confirmation leaves the node list.
const CONFIRMATION_EXPIRY_BLOCKS = 640;
// Added to a span of blocks counted in time, for blocks slower than BLOCK_MS: the moment
// reached comes no sooner than the chain's.
const SLOW_BLOCKS_MARGIN = 10;

module.exports = { BLOCK_MS, CONFIRMATION_EXPIRY_BLOCKS, SLOW_BLOCKS_MARGIN };
