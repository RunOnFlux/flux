// Why a component's data on this node is held (appsRuntimeState.dataHold): it is not
// the app's data, and stays held until it is. Both holds keep the reconciler from running the component, every
// write from making its folder send, and this node from claiming anything of it to
// its peers, in every sync mode, across a FluxOS restart.
const DataHold = Object.freeze({
  // A restore began replacing the data and did not finish. Released by a restore that
  // finishes, its owner's start, a new volume, or healing from a peer that holds the data.
  RESTORE_UNFINISHED: 'restoreUnfinished',
  // The volume was found without the data syncthing's index lists for it. Released by
  // healing from a peer that holds the data, a restore that finishes, or a new volume;
  // and, while no holder lists any data, as it stands. Its owner's start does not
  // release it: the folder would send what the volume lost
  // as deletions to every other holder.
  VOLUME_LOST_ITS_DATA: 'volumeLostItsData',
});

module.exports = { DataHold };
