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
 *
 * LOG_STREAMS are never held by listening, since their entries outlive any time
 * a node stays up: a node holds one only by syncing it, or by having been running
 * since before it could hold anything and keeping its peer set since. The session
 * revocations are one (sessionGrants/sessionLog.js), and the app instructions,
 * which no node records before the session log starts (appInstructions).
 */
const STREAMS = Object.freeze(['apptemp', 'apprunning', 'appinstalling', 'apperrors', 'sessionrevocations', 'appinstructions']);

const RESPONSE_TYPES = Object.freeze({
  apptemp: 'fluxapptempsync',
  apprunning: 'fluxapprunningsync',
  appinstalling: 'fluxappinstallingsync',
  apperrors: 'fluxappinstallingerrorssync',
  sessionrevocations: 'fluxsessionrevocationssync',
  appinstructions: 'fluxappinstructionssync',
});

const SPAWNER_STREAMS = Object.freeze(['apprunning', 'appinstalling', 'apptemp']);

const LOG_STREAMS = Object.freeze(['sessionrevocations', 'appinstructions']);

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
  LOG_STREAMS,
  RESPONSE_TYPES,
  SPAWNER_STREAMS,
  STREAMS,
  listenMinutes,
};
