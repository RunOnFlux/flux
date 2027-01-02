/**
 * Tells of the unmount of an app component's volume as it happens.
 *
 * The kernel announces every change of the mount table, and findmnt --poll waits on that and
 * prints each one. One such process watches every volume of the node. A volume is told of when
 * it leaves the mount table, whether or not a container still holds it through its own mount.
 *
 * A findmnt that ends is started again. Nothing says what was unmounted in between, so its
 * caller is told to look at every volume then.
 */

const { spawn } = require('node:child_process');
const path = require('node:path');
const log = require('../../lib/log');
const { appsFolderPath } = require('./appConstants');

// A findmnt that keeps ending without having told of anything is started at a delay doubling
// from the first to the last of these.
const RESTART_FIRST_DELAY_MS = 1000;
const RESTART_MAX_DELAY_MS = 5 * 60 * 1000;

// Each change is ACTION="umount" TARGET="<mount point>", with no newline after it from some
// releases of findmnt (2.41).
const UNMOUNT = /ACTION="umount" TARGET="([^"]*)"/g;

let listener = null;
let child = null;
let restartTimer = null;
let restartDelayMs = RESTART_FIRST_DELAY_MS;

function read(own, buffered) {
  let end = 0;
  // eslint-disable-next-line no-restricted-syntax
  for (const change of buffered.matchAll(UNMOUNT)) {
    end = change.index + change[0].length;
    restartDelayMs = RESTART_FIRST_DELAY_MS;
    const mountPoint = change[1];
    if (child === own && path.dirname(mountPoint) === appsFolderPath) {
      const appId = path.basename(mountPoint);
      log.warn(`volumeUnmountWatch - the volume of ${appId} at ${mountPoint} was unmounted`);
      listener.onUnmount(appId);
    }
  }
  return buffered.slice(end);
}

function watch({ restarted }) {
  let own = null;
  const ended = (reason) => {
    if (child !== own) return;
    child = null;
    const delayMs = restartDelayMs;
    restartDelayMs = Math.min(delayMs * 2, RESTART_MAX_DELAY_MS);
    log.warn(`volumeUnmountWatch - findmnt ${reason}; started again in ${delayMs / 1000}s`);
    restartTimer = setTimeout(() => watch({ restarted: true }), delayMs);
  };
  const unstarted = (error) => ended(`could not be started: ${error.message}`);
  // A spawn short of memory throws its error. One short of processes or files emits it, and one
  // short of files gives no output to read either.
  try {
    own = spawn('findmnt', ['--poll=umount', '--pairs', '--output', 'ACTION,TARGET'], { stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (error) {
    unstarted(error);
    return;
  }
  child = own;
  own.once('error', unstarted);
  own.once('exit', (code, signal) => ended(`ended (${signal ?? `exit ${code}`})`));
  if (!own.stdout) return;
  let buffered = '';
  own.stdout.setEncoding('utf8');
  own.stdout.on('data', (data) => { buffered = read(own, buffered + data); });
  if (restarted) own.once('spawn', () => { if (child === own) listener.onRestarted(); });
}

/**
 * Starts watching. Once only: a second call changes nothing.
 * @param {object} callbacks
 * @param {(appId: string) => void} callbacks.onUnmount Told the docker app identifier,
 *   flux<component>_<app>, of each volume as it is unmounted.
 * @param {() => void} callbacks.onRestarted Told when the watch is set again after a gap in
 *   which an unmount would not have been heard.
 */
function start(callbacks) {
  if (listener) return;
  listener = callbacks;
  watch({ restarted: false });
}

function stop() {
  const own = child;
  listener = null;
  child = null;
  clearTimeout(restartTimer);
  restartDelayMs = RESTART_FIRST_DELAY_MS;
  own?.kill();
}

module.exports = { start, stop };
