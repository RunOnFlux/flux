'use strict';

/**
 * Counts every change to what an unpaid allowance counts that a read of the store
 * could miss: a place leaving the in-flight count (unpaidAdmission), a held row
 * removed after its check (tempMessageHold), and a payment recorded or removed
 * (explorerService). Each is counted after its write, so a read taken at a lower
 * count may not show it.
 */
let changes = 0;

/**
 * Says that the store may now count differently.
 * @returns {void}
 */
function changed() {
  changes += 1;
}

/**
 * @returns {number} How many changes there have been.
 */
function count() {
  return changes;
}

module.exports = { changed, count };
