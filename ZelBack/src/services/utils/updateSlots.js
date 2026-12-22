// How an app's update is timed across its holders (appLifecycle/updateRollout): the holders
// are dealt into groups of at most a minority, each group switches in a slot of its own,
// and holders that are down or do not answer hold a switch for at most HELD_SLOTS of its
// slots. Required by nothing but plain values, so the harness reads the same rule.

// An update that is declined, or whose switch leaves the app out of date, is tried again after
// 1, 2, 4 ... blocks, at most this many.
const MAX_RETRY_BLOCKS = 64;
// A slot's length per component the update changes, and what a switch takes of it per component.
const SLOT_MS_PER_COMPONENT = 30000;
const SWITCH_MS_PER_COMPONENT = 20000;
// The slots (a shrink in place: its turns) holders that are shrinking, switching or do not answer
// hold a switch for, at most, counted together.
const HELD_SLOTS = 3;

/**
 * The most of an app's holders an update takes down at once: a minority of them, so that a quorum
 * kept among its instances (a Raft cluster across its holders) survives.
 * @param {number} holders
 * @returns {number} max(1, floor((holders - 1) / 2))
 */
function mostDown(holders) {
  return Math.max(1, Math.floor((holders - 1) / 2));
}

/**
 * How many groups an app's holders are dealt into for an update, so that a group, which goes down
 * in a slot of its own, is at most mostDown of them.
 * @param {number} holders
 * @returns {number}
 */
function groupsOf(holders) {
  return Math.max(1, Math.ceil(holders / mostDown(holders)));
}

module.exports = {
  MAX_RETRY_BLOCKS,
  SLOT_MS_PER_COMPONENT,
  SWITCH_MS_PER_COMPONENT,
  HELD_SLOTS,
  mostDown,
  groupsOf,
};
