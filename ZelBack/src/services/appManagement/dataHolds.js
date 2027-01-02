// Why a component's data on this node is held (appsRuntimeState.dataHold): it is not
// the app's data, and stays held until it is. Every hold keeps the reconciler from
// running the component and this node from claiming anything of it to its peers, in
// every sync mode, across a FluxOS restart. Every hold but one that hands the copy over
// (`sends`) keeps every write from making its folder send.
const DataHold = Object.freeze({
  // A restore began replacing the data and did not finish. Released by a restore that
  // finishes, its owner's start, a new volume, or healing from a peer that holds the data.
  RESTORE_UNFINISHED: 'restoreUnfinished',
  // The volume was found without the data syncthing's index lists for it, or without
  // any file while its folder's index could not be read. Released by healing from a
  // peer that holds the data, a restore that finishes, or a new volume; while no holder
  // lists any data, as it stands; and, held while its index could not be read, once
  // that index is read and lists nothing. Its owner's start does not release it: the
  // folder would send what the volume lost as deletions to every other holder.
  VOLUME_LOST_ITS_DATA: 'volumeLostItsData',
  // The copy cannot take the data the other holders have, and holds changes of its
  // app's that no other holder has. Its folder sends, with its component stopped, so
  // those changes reach the other holders and nothing is written here on files that
  // are behind. Released when the copy has caught up after all; ended by the app's
  // removal from this node once a connected holder needs nothing more of it. Its
  // owner's start does not release it: the app would write on files that are behind,
  // and the later write would replace the newer file on every holder.
  HANDING_OVER: 'handingOver',
  // The filesystem of the volume was repaired, which can leave out files nobody deleted.
  // Released once no file another holder has is missing: at once when none was, and
  // otherwise when they are back from a holder that has them all; by a restore that
  // finishes, or a new volume. What the app last wrote here is kept through it. Its
  // owner's start does not release it: the folder would send the missing files as
  // deletions to every other holder.
  VOLUME_REPAIRED: 'volumeRepaired',
});

// What each hold is, in the words of whoever has to say it, and how it ranks.
//   told       - why, as a clause: what a component not started and a folder not made
//                to send are told
//   ownerTold  - why, and what ends it, for the component's owner
//   backup     - the refusal of a backup of the named components
//   counter    - what the hold's heal passes are counted under
//   rank       - a hold of a higher rank takes over one of a lower rank; never the reverse
//   sends      - whether the folder sends while the hold stands; one that does not receives
const HOLDS = Object.freeze({
  [DataHold.RESTORE_UNFINISHED]: Object.freeze({
    told: 'a restore of its data did not finish',
    ownerTold: 'a restore of its data did not finish: restore it again, or start it to keep its data as it is',
    backup: (names) => `Refused: a restore of ${names} did not finish, so its data is not the app's. Restore it again, or start it to keep its data as it is, before backing it up.`,
    counter: 'syncthing:restoreUnfinished',
    rank: 3,
    sends: false,
  }),
  [DataHold.VOLUME_LOST_ITS_DATA]: Object.freeze({
    told: 'its volume holds none of its data',
    ownerTold: 'its volume holds none of its data: it starts once the data is back from another instance, or restore it',
    backup: (names) => `Refused: the volume of ${names} holds none of its data, so what it holds is not the app's. It can be backed up once the data is back from another instance.`,
    counter: 'syncthing:volumeLostItsData',
    rank: 2,
    sends: false,
  }),
  [DataHold.HANDING_OVER]: Object.freeze({
    told: 'it cannot take its data here and is handing what only it holds to the other instances',
    ownerTold: 'it cannot take its data here and is handing what only it holds to the other instances: it is removed from this node once they have it',
    backup: (names) => `Refused: ${names} cannot take its data on this node, so what it holds is behind the other instances. Back it up on another instance.`,
    counter: 'syncthing:handingOver',
    rank: 0,
    sends: true,
  }),
  [DataHold.VOLUME_REPAIRED]: Object.freeze({
    told: 'its volume was repaired and may lack files another instance has',
    ownerTold: 'its volume was repaired and may lack files another instance has: it starts once none is missing, or restore it',
    backup: (names) => `Refused: the volume of ${names} was repaired and may lack files another instance has. It can be backed up once none is missing.`,
    counter: 'syncthing:volumeRepaired',
    rank: 1,
    sends: false,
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
