// This node withdraws the app locations it has announced: they end within the absence
// grace unless it announces them again. It does so whenever it stops serving its apps:
// its machine shutting down, and its apps stopped for a lost local database.
//
// WHY THE MESSAGE IS `fluxnodesigterm`. Its name says the node is shutting down, which is
// true of only one of the two. What every node does on receiving it is what withdrawing
// needs, and nothing more:
//   - it records it, and passes it on to its peers;
//   - it shortens each location row the sender broadcast before it to expire within the
//     absence grace (messageStore.expireLocationsForSigterm);
//   - a later apprunning broadcast from the sender is the sender running again, and keeps
//     its own expiry: a node that comes back undoes the withdrawal by announcing.
// No row is removed, so a node whose apps run again within the grace loses nothing on
// the network, and one that does not has its apps placed elsewhere once the grace has
// passed instead of once their records lapse (locationTtlS, two hours). Every FluxOS
// version acts on this message; a type of its own would reach only the nodes that know
// it.

const log = require('../../lib/log');
const nodeConfirmationService = require('../nodeConfirmationService');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const fluxCommunicationMessagesSender = require('../fluxCommunicationMessagesSender');
const messageStore = require('./messageStore');

const WithdrawalOutcome = Object.freeze({
  SENT: 'sent',
  // The node cannot be heard: the network cannot hear it, and its own records keep
  // matching the network's.
  UNHEARD: 'unheard',
  NO_ADDRESS: 'noAddress',
});

/**
 * Withdraws the app locations this node has announced: sends `fluxnodesigterm` to its
 * peers, and records it here. A node that cannot be heard neither sends nor records
 * it. The record is written only where the local database takes it: a node whose
 * database is lost holds the network's rows once its app database is synced again.
 * @param {string} cause Why the node stops serving its apps, for the log.
 * @returns {Promise<string>} A WithdrawalOutcome.
 */
async function withdrawOwnAnnouncements(cause) {
  if (!nodeConfirmationService.canSendMessages()) {
    log.info(`announcementWithdrawal - ${cause}: this node cannot be heard; its announcements are neither withdrawn nor recorded as withdrawn`);
    return WithdrawalOutcome.UNHEARD;
  }
  const ip = await fluxNetworkHelper.getLocalSocketAddress();
  if (!ip) {
    log.warn(`announcementWithdrawal - ${cause}: this node has no address; its announcements are not withdrawn`);
    return WithdrawalOutcome.NO_ADDRESS;
  }

  const message = {
    type: 'fluxnodesigterm',
    version: 1,
    ip,
    broadcastedAt: Date.now(),
  };
  log.info(`announcementWithdrawal - ${cause}: withdrawing this node's announcements: ${JSON.stringify(message)}`);
  const signed = await fluxCommunicationMessagesSender.broadcastMessageToAll(message);

  try {
    const envelope = {
      version: signed.version, timestamp: signed.timestamp, pubKey: signed.pubKey, signature: signed.signature,
    };
    await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.SIGTERM, { message, envelope });
    await messageStore.expireLocationsForSigterm(ip, message.broadcastedAt);
  } catch (error) {
    log.warn(`announcementWithdrawal - ${cause}: the withdrawal was sent and not recorded here: ${error.message}`);
  }
  return WithdrawalOutcome.SENT;
}

module.exports = {
  WithdrawalOutcome,
  withdrawOwnAnnouncements,
};
