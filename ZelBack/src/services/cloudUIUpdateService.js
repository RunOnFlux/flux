const config = require('config');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const axios = require('axios');
const log = require('../lib/log');

// The Flux Cloud console (RunOnFlux/fluxcloud-web) replaced fluxos-frontend; it releases from main.
const REPO = 'RunOnFlux/fluxcloud-web';
const RELEASE_BRANCH = 'main';
const RELEASE_API = `${config.github.apiBaseUrl}/repos/${REPO}/releases/latest`;
const PROJECT_ROOT = path.join(__dirname, '..', '..', '..');
const CLOUDUI_DIR = path.join(PROJECT_ROOT, 'CloudUI');
const VERSION_FILE = path.join(CLOUDUI_DIR, 'version');
const TAG_FILE = path.join(CLOUDUI_DIR, 'tag');
// Written by the update script beside the build's own files.
const METADATA_FILES = ['version', 'tag'];

// The part of the script's output kept for the log: a download's progress meter runs for
// as long as the download does.
const MAX_OUTPUT_CHARS = 4000;

// The script's exit status for a run started with --if-idle while another run holds its lock.
const SCRIPT_BUSY = 75;

// ArcaneOS nodes have watchdog handling CloudUI updates
const isArcaneOS = Boolean(process.env.FLUXOS_PATH);

// This process's run in progress, if there is one: a promise of its outcome, 'installed',
// 'failed' or 'busy'. runUpdateScript joins it rather than starting another, and
// rebuildIfIdle answers 'busy' while it is set.
let updateInFlight = null;

/**
 * Checks if CloudUI folder exists and has content
 * @returns {boolean}
 */
function cloudUIExists() {
  try {
    if (!fs.existsSync(CLOUDUI_DIR)) {
      return false;
    }
    const files = fs.readdirSync(CLOUDUI_DIR);
    return files.some((file) => !METADATA_FILES.includes(file));
  } catch (error) {
    log.error(`Error checking CloudUI folder: ${error.message}`);
    return false;
  }
}

/**
 * Gets the local version hash from the version file
 * @returns {string|null}
 */
function getLocalVersionHash() {
  try {
    if (!fs.existsSync(VERSION_FILE)) {
      return null;
    }
    return fs.readFileSync(VERSION_FILE, 'utf8').trim();
  } catch (error) {
    log.error(`Error reading local version file: ${error.message}`);
    return null;
  }
}

/**
 * Gets the release tag of the installed build from the tag file
 * @returns {string|null}
 */
function getLocalVersionTag() {
  try {
    if (!fs.existsSync(TAG_FILE)) {
      return null;
    }
    return fs.readFileSync(TAG_FILE, 'utf8').trim() || null;
  } catch (error) {
    log.error(`Error reading local tag file: ${error.message}`);
    return null;
  }
}

/**
 * Fetches the latest release information from GitHub
 * @returns {Promise<{hash: string, tag: string}|null>}
 */
async function getRemoteVersionInfo() {
  try {
    const response = await axios.get(RELEASE_API, {
      timeout: 30000,
      headers: {
        'User-Agent': 'FluxOS',
      },
    });

    const release = response.data;

    // Verify release is from the release branch
    if (release.target_commitish !== RELEASE_BRANCH) {
      log.info(`CloudUI: Latest release is not from the ${RELEASE_BRANCH} branch, skipping`);
      return null;
    }

    const tagName = release.tag_name || '';

    // Find dist.tar.gz asset
    if (!release.assets || release.assets.length === 0) {
      log.warn('CloudUI: No assets found in release');
      return null;
    }

    const distAsset = release.assets.find((asset) => asset.name === 'dist.tar.gz');
    if (!distAsset) {
      log.warn('CloudUI: dist.tar.gz not found in release assets');
      return null;
    }

    // Extract hash from digest (format: "sha256:hash")
    if (!distAsset.digest) {
      log.warn('CloudUI: No digest found for dist.tar.gz asset');
      return null;
    }

    const remoteHash = distAsset.digest.replace('sha256:', '');

    return {
      hash: remoteHash,
      tag: tagName,
    };
  } catch (error) {
    log.error(`Error fetching remote version info: ${error.message}`);
    return null;
  }
}

/**
 * Whether CloudUI on this node belongs to something else.
 *
 * On ArcaneOS the watchdog installs and updates it, so nothing here may touch it -
 * neither the periodic check nor the operator's rebuild. One definition, because two
 * paths reach the script and a rule only half of them consult is not a rule.
 *
 * @returns {boolean}
 */
function watchdogManagesCloudUI() {
  return isArcaneOS;
}

/**
 * Executes the update:cloudui script. A run already in progress in this process is joined,
 * whatever its options; one in another process (the watchdog's, or one started by hand) is
 * waited for.
 * @param {object} [options]
 * @param {boolean} [options.force] Passes --force, so a release that CloudUI/version
 *   already names is installed again.
 * @returns {Promise<boolean>} Whether the script installed the release.
 */
function runUpdateScript({ force = false } = {}) {
  if (updateInFlight) {
    log.info('CloudUI: an update is already running, waiting for it rather than starting another');
  } else {
    updateInFlight = startUpdateScript({ force }).finally(() => { updateInFlight = null; });
  }

  return updateInFlight.then((outcome) => outcome === 'installed');
}

/**
 * Executes the update:cloudui script with --force, installing the release even where
 * CloudUI/version already names it, unless another run is in progress, in this process or
 * any other, and then answers at once without waiting for it.
 * @returns {Promise<'installed'|'failed'|'busy'>}
 */
function rebuildIfIdle() {
  if (updateInFlight) {
    log.info('CloudUI: an update is already running, not starting a rebuild');
    return Promise.resolve('busy');
  }

  updateInFlight = startUpdateScript({ ifIdle: true, force: true }).finally(() => { updateInFlight = null; });

  return updateInFlight;
}

/**
 * Runs the update:cloudui script, unconditionally. Reached only through runUpdateScript
 * and rebuildIfIdle, which keep two of them in this process from overlapping.
 *
 * There is no time limit: the script gives up on a download that stops moving, and a
 * slow one takes as long as it takes.
 * @param {object} [options]
 * @param {boolean} [options.ifIdle] Passes --if-idle, so a run another process holds the
 *   lock against exits at once.
 * @param {boolean} [options.force] Passes --force, so a release that is already installed
 *   is installed again.
 * @returns {Promise<'installed'|'failed'|'busy'>}
 */
function startUpdateScript({ ifIdle = false, force = false } = {}) {
  return new Promise((resolve) => {
    log.info('CloudUI: Running update script...');

    // The script is handed the API host rather than knowing one. Config is the single
    // source of truth for every endpoint a node reaches, so a hardcoded URL in the script,
    // or one taken from the environment, would sit outside it and be unreachable by the
    // harness.
    const args = ['run', 'update:cloudui', '--', config.github.apiBaseUrl];
    if (ifIdle) args.push('--if-idle');
    if (force) args.push('--force');
    const child = spawn('npm', args, {
      cwd: PROJECT_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const keep = (chunk) => { output = (output + chunk).slice(-MAX_OUTPUT_CHARS); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);

    child.on('error', (error) => {
      log.error(`CloudUI update script error: ${error.message}`);
      resolve('failed');
    });
    child.on('close', (code, signal) => {
      const lastLines = output.trim().split('\n').slice(-5).join('\n');
      if (code === 0) {
        log.info('CloudUI: Update script completed');
        if (lastLines) log.info(`CloudUI update output:\n${lastLines}`);
        resolve('installed');
        return;
      }
      if (ifIdle && code === SCRIPT_BUSY) {
        log.info('CloudUI: another update is in progress, the rebuild did not start');
        resolve('busy');
        return;
      }
      log.error(`CloudUI update script ${signal ? `killed by ${signal}` : `exited with code ${code}`}`);
      if (lastLines) log.error(`CloudUI update output:\n${lastLines}`);
      resolve('failed');
    });
  });
}

/**
 * Main function to check and update CloudUI
 * Called on service manager startup
 */
async function checkAndUpdateCloudUI() {
  try {
    // Skip on ArcaneOS - watchdog handles CloudUI updates
    if (watchdogManagesCloudUI()) {
      log.info('CloudUI: Running on ArcaneOS, skipping update check (handled by watchdog)');
      return;
    }

    log.info('CloudUI: Starting update check...');

    // Check if CloudUI folder exists with content
    const exists = cloudUIExists();

    // A CloudUI holding only its version and tag files still names the release, so the
    // install is forced past the script's already-installed check.
    if (!exists) {
      log.info('CloudUI: Folder missing or empty, installing...');
      const success = await runUpdateScript({ force: true });
      if (success) {
        log.info('CloudUI: Installation completed successfully');
      } else {
        log.error('CloudUI: Installation failed');
      }
      return;
    }

    // CloudUI exists, check for updates
    const localHash = getLocalVersionHash();
    if (!localHash) {
      log.info('CloudUI: No version file found, updating...');
      const success = await runUpdateScript();
      if (success) {
        log.info('CloudUI: Update completed successfully');
      } else {
        log.error('CloudUI: Update failed');
      }
      return;
    }

    // Fetch remote version info
    const remoteInfo = await getRemoteVersionInfo();
    if (!remoteInfo) {
      log.info('CloudUI: Could not fetch remote version info, skipping update check');
      return;
    }

    // Compare versions
    log.info(`CloudUI: Current version: ${localHash.substring(0, 8)}, Latest: ${remoteInfo.tag} (${remoteInfo.hash.substring(0, 8)})`);

    if (remoteInfo.hash !== localHash) {
      log.info('CloudUI: New version detected, updating...');
      log.info(`CloudUI: Local hash: ${localHash}`);
      log.info(`CloudUI: Remote hash: ${remoteInfo.hash}`);
      log.info(`CloudUI: Remote tag: ${remoteInfo.tag}`);

      const success = await runUpdateScript();
      if (success) {
        // Verify update was successful
        const newLocalHash = getLocalVersionHash();
        if (newLocalHash === remoteInfo.hash) {
          log.info(`CloudUI: Successfully updated to version ${remoteInfo.tag}`);
        } else {
          log.warn('CloudUI: Update completed but version hash does not match expected');
        }
      } else {
        log.error('CloudUI: Update failed');
      }
    } else {
      log.info('CloudUI: Already up to date');
    }
  } catch (error) {
    log.error(`CloudUI update check error: ${error.message}`);
  }
}

/**
 * Starts the update check in the background and returns at once, so a slow download
 * holds up nothing that starts after it. The check logs its own outcome.
 */
function startCloudUIUpdateCheck() {
  checkAndUpdateCloudUI();
}

module.exports = {
  checkAndUpdateCloudUI,
  startCloudUIUpdateCheck,
  cloudUIExists,
  runUpdateScript,
  rebuildIfIdle,
  watchdogManagesCloudUI,
  getLocalVersionHash,
  getLocalVersionTag,
  getRemoteVersionInfo,
  // Exported for testing
  CLOUDUI_DIR,
  VERSION_FILE,
  TAG_FILE,
  isArcaneOS,
};
