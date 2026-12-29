// Why a component's data on this node is held (appsRuntimeState.dataHold): it is not
// the app's data, and stays held until it is. Every hold keeps the reconciler from
// running the component, every write from making its folder send, and this node from
// claiming anything of it to its peers, in every sync mode, across a FluxOS restart.
const DataHold = Object.freeze({
  // A restore began replacing the data and did not finish. Released by a restore that
  // finishes, its owner's start, a new volume, or healing from a peer that holds the data.
  RESTORE_UNFINISHED: 'restoreUnfinished',
  // The volume was found without the data syncthing's index lists for it, or without
  // any data while its folder could not be read. Released by healing from a peer that
  // holds the data, a restore that finishes, or a new volume; and, while no holder
  // lists any data, as it stands. Its owner's start does not release it: the folder
  // would send what the volume lost as deletions to every other holder.
  VOLUME_LOST_ITS_DATA: 'volumeLostItsData',
});

// What each hold is, in the words of whoever has to say it, and how it ranks.
//   told       - why, as a clause: what a component not started and a folder not made
//                to send are told
//   ownerTold  - why, and what ends it, for the component's owner
//   backup     - the refusal of a backup of the named components
//   counter    - what the hold's heal passes are counted under
//   rank       - a hold of a higher rank takes over one of a lower rank; never the reverse
const HOLDS = Object.freeze({
  [DataHold.RESTORE_UNFINISHED]: Object.freeze({
    told: 'a restore of its data did not finish',
    ownerTold: 'a restore of its data did not finish: restore it again, or start it to keep its data as it is',
    backup: (names) => `Refused: a restore of ${names} did not finish, so its data is not the app's. Restore it again, or start it to keep its data as it is, before backing it up.`,
    counter: 'syncthing:restoreUnfinished',
    rank: 2,
  }),
  [DataHold.VOLUME_LOST_ITS_DATA]: Object.freeze({
    told: 'its volume holds none of its data',
    ownerTold: 'its volume holds none of its data: it starts once the data is back from another instance, or restore it',
    backup: (names) => `Refused: the volume of ${names} holds none of its data, so what it holds is not the app's. It can be backed up once the data is back from another instance.`,
    counter: 'syncthing:volumeLostItsData',
    rank: 1,
  }),
});

/**
 * @param {string} reason A DataHold.
 * @param {string|null|undefined} held The hold in place, if any.
 * @returns {boolean} Whether `reason` takes over from `held`.
 */
function outranks(reason, held) {
  return !held || HOLDS[reason].rank > HOLDS[held].rank;
}

module.exports = { DataHold, HOLDS, outranks };
