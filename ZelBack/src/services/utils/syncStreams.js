const config = require('config');

/**
 * The app-state sync streams a node asks its peers for, and the facts each one
 * carries.
 *
 * Each stream is synced, completed, answered and fallen back on by itself:
 * - `responseType`: the wire type a peer answers it with.
 * - `listenMinutes`: how long a node must hear the stream's gossip, with its
 *   peer set up, to hold everything still alive in it without having synced it.
 *   It is the lifetime of the stream's messages (`fluxapps.appSyncListenMinutes`).
 *
 * SPAWNER_STREAMS are the streams the spawner reads before placing an app.
 */
const STREAMS = Object.freeze(['apptemp', 'apprunning', 'appinstalling', 'apperrors']);

const RESPONSE_TYPES = Object.freeze({
  apptemp: 'fluxapptempsync',
  apprunning: 'fluxapprunningsync',
  appinstalling: 'fluxappinstallingsync',
  apperrors: 'fluxappinstallingerrorssync',
});

const SPAWNER_STREAMS = Object.freeze(['apprunning', 'appinstalling', 'apptemp']);

/**
 * How long a node must hear a stream, with its peer set up, to hold all of it.
 * @param {string} stream
 * @returns {number} minutes
 */
function listenMinutes(stream) {
  const minutes = config.fluxapps.appSyncListenMinutes[stream];
  if (!Number.isFinite(minutes) || minutes < 0) {
    throw new Error(`fluxapps.appSyncListenMinutes.${stream} is not a number of minutes`);
  }
  return minutes;
}

module.exports = {
  RESPONSE_TYPES,
  SPAWNER_STREAMS,
  STREAMS,
  listenMinutes,
};
