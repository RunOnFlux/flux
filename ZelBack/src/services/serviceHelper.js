/* eslint no-bitwise: 0 */

const util = require('node:util');
const path = require('node:path');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const execFile = util.promisify(require('node:child_process').execFile);
const { spawn } = require('node:child_process');

const axios = require('axios').default;

const asyncLock = require('./utils/asyncLock');
const log = require('../lib/log');

const fluxController = require('./utils/fluxController');
const { formFields } = require('./utils/formFields');

/**
 * The Service Helper controller
 */
const shc = new fluxController.FluxController();

/**
 * The max time a child process can run for (15 minutes)
 */
const MAX_CHILD_PROCESS_TIME = 15 * 60 * 1000;

/**
 * Allows for exclusive locks when running child processes
 */
const locks = new Map();

/**
 *
 * @param {string} initializer
 * @returns {Array}
 */
function cyrb128(initializer) {
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;

  for (let i = 0, k; i < initializer.length; i += 1) {
    k = initializer.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }

  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);

  h1 ^= (h2 ^ h3 ^ h4);
  h2 ^= h1;
  h3 ^= h1;
  h4 ^= h1;

  const seed = [h1 >>> 0, h2 >>> 0, h3 >>> 0, h4 >>> 0];

  return seed;
}

/**
 *
 * @param {number} seed
 * @returns {number}
 */
function splitmix32(seed) {
  let a = seed;

  return () => {
    a |= 0;
    a = a + 0x9e3779b9 | 0;
    let t = a ^ a >>> 16;
    t = Math.imul(t, 0x21f0aaad);
    t ^= t >>> 15;
    t = Math.imul(t, 0x735a2d97);

    const value = ((t ^= t >>> 15) >>> 0) / 4294967296;

    return value;
  };
}

/**
 *  Parse a human readable time string into milliseconds, for timers
 * @param {number|string} userInterval the time period to parse. In the format
 * ```<amount of time>[<unit of time>]+``` For example:
 * ```
 *   200  = 200 milliseconds
 *   15s  = 15 seconds
 *   2m   = 2 minutes
 *   4h   = 4 hours
 *   1d   = 1 day
 *
 *   3m30s   = 3 minutes 30 seconds
 *   1h30m    = 1 hour 30 minutes
 *   1d8h30m5s  = 1 day 8 hours 30 minutes 5 seconds
 *
 *   3 minutes 30 seconds
 *   3minutes30seconds
 *   3mins30secs
 *   1minute5seconds
 * ```
 * @returns {number} milliseconds
 */
function parseInterval(userInterval) {
  // we use a default interval here of 1 second, instead of 0. This is in case of
  // user error where there is a function in a loop, this will prevent cpu @ 100%
  const defaultInterval = 1_000;

  if (typeof userInterval !== 'string' && typeof userInterval !== 'number') {
    log.warn(`Unparsable time value received: ${userInterval}, returning 1000ms`);
    return defaultInterval;
  }

  // if only numbers are provided, we assume they are ms and return those
  if (/^[-+]?[0-9]*\.?[0-9]+$/.test(userInterval)) {
    const asNumber = Math.floor(Number(userInterval));

    if (asNumber < 0) {
      log.warn(`Negative time value received: ${userInterval}, returning 1000ms`);
      return defaultInterval;
    }
    return asNumber;
  }

  const formattedInterval = userInterval.replace(/\s/g, '').toLowerCase();
  // this will ensure we only get time pairs. I.e. 1 minute
  const timePattern = /^(?:[0-9]+(?:[s|S|m|M|h|H|d|D]|secs?|seconds?|mins?|minutes?|hrs?|hours?|days?))+$/;

  if (!timePattern.test(formattedInterval)) {
    log.warn(`Unparsable time value received: ${userInterval}, returning 1000ms`);
    return defaultInterval;
  }

  const intervalAsArray = formattedInterval.match(/[0-9]+|[a-zA-Z]+/g);

  let ms = 0;
  // iterate the array objects as pairs
  for (let i = 0; i < intervalAsArray.length; i += 2) {
    const measure = intervalAsArray[i];
    const unit = intervalAsArray[i + 1];

    switch (unit) {
      case 's':
      case 'sec':
      case 'secs':
      case 'second':
      case 'seconds':
        ms += measure * 1_000;
        break;
      case 'm':
      case 'min':
      case 'mins':
      case 'minute':
      case 'minutes':
        ms += measure * 60_000;
        break;
      case 'h':
      case 'hr':
      case 'hrs':
      case 'hour':
      case 'hours':
        ms += measure * 3_600_000;
        break;
      case 'd':
      case 'day':
      case 'days':
        ms += measure * 86_400_000;
        break;
      default:
      // do nothing
    }

    if (ms >= 2_147_483_647) return 2_147_483_647;
  }
  return ms;
}

/**
 * To delay by a number of milliseconds.
 * @param {number} userInterval The interval to delay for. See parseInterval
 * for specifics.
 * @returns {Promise<void>} Promise object.
 */
function delay(userInterval) {
  const ms = parseInterval(userInterval);

  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * To generate a random delay in ms. By default between 0 and maxDelayMs
 *
 * Takes an optional initializer, for seeded random delay times. If an initializer
 * is used, this function will return the same random number if the initializer is
 * the same.
 * @param {number} maxDelayMs
 * @param {{initializer?: string, minDelayMs?: number}} options
 * @returns {number}
 */
function randomDelayMs(maxDelayMs, options = {}) {
  const initializer = options.initializer || null;
  const minDelayMs = options.minDelayMs || 0;

  const randFunc = initializer
    ? () => {
      const seed = cyrb128(initializer);
      const rand = splitmix32(seed[0]);
      return rand();
    }
    : Math.random;

  const ms = Math.floor(
    randFunc() * (maxDelayMs - minDelayMs + 1) + minDelayMs,
  );

  return ms;
}

/**
 * To convert a parameter to a boolean.
 * @param {(string|number|boolean)} parameter True, false, 1 or 0 in either string, number or boolean form.
 * @returns {boolean} True or false.
 */
function ensureBoolean(parameter) {
  let param;
  if (parameter === 'false' || parameter === 0 || parameter === '0' || parameter === false) {
    param = false;
  }
  if (parameter === 'true' || parameter === 1 || parameter === '1' || parameter === true) {
    param = true;
  }
  return param;
}

/**
 * To convert a parameter to a number.
 * @param {*} parameter Parameter of any type.
 * @returns {number} Parameter converted to number type.
 */
function ensureNumber(parameter) {
  return Number(parameter);
}

/**
 * A parameter as an object: an object as given, a string read as JSON or else as
 * form fields (`a=1&b=2`, as the zelidauth header carries its triple), and
 * anything else, or a form of more than MAX_FORM_FIELDS fields, as an empty object.
 * @param {*} parameter Parameter of any type.
 * @returns {object}
 */
function ensureObject(parameter) {
  if (typeof parameter === 'object') {
    return parameter || {};
  }
  if (!parameter) {
    return {};
  }
  let param;
  try {
    param = JSON.parse(parameter);
  } catch (e) {
    param = formFields(parameter);
  }
  // typeof null is 'object': the text `null` parses to it, and a form over the limit is it
  if (typeof param !== 'object' || param === null) {
    return {};
  }
  return param;
}

/**
 * To convert a parameter to a string.
 * @param {*} parameter Parameter of any type.
 * @returns {string} Parameter converted to string type.
 */
function ensureString(parameter) {
  return typeof parameter === 'string' ? parameter : JSON.stringify(parameter);
}

/**
 * To ensure a parameter is an array.
 * @param {*} parameter Value to check
 * @returns {array} Returns the parameter as array or empty array if invalid.
 */
function ensureArray(parameter) {
  if (Array.isArray(parameter)) {
    return parameter;
  }
  if (parameter === null || parameter === undefined) {
    return [];
  }
  // Convert single value to array
  return [parameter];
}

/**
 * If a number or a string value has maximum of decimals
 * @param {(string|number)} value Number to check agains
 * @param {number} decimals Maximum number of allowed decimals. Defaults to 8 for satoshis
 */
function isDecimalLimit(value, decimals = 8) {
  const numberRepresentation = ensureNumber(value);
  if (Number.isNaN(numberRepresentation)) {
    return false;
  }
  const decimalValue = ensureString(value).split('.')[1] || '';
  if (decimalValue.length <= decimals) {
    return true;
  }
  return false;
}

/**
 * A central place for axios get requests. The defaults are set in apiServer.js
 * @param {string} url The request URL
 * @param {*} userOptions Standard axios options
 * @returns
 */
async function axiosGet(url, userOptions = {}) {
  const options = { ...userOptions };

  if (!options.signal) options.signal = shc.signal;

  return axios.get(url, options);
}

/**
 * A central place for axios post requests. The defaults are set in apiServer.js
 * @param {string} url The request URL
 * @param {object} userOptions Standard axios options
 * @param {any} data The data to post
 * @returns {Proimse<AxiosResponse>}
 */
async function axiosPost(url, data, userOptions = {}) {
  const options = { ...userOptions };

  if (!options.signal) options.signal = shc.signal;

  return axios.post(url, data, options);
}

/**
 * A generic axios instance. This allows for a central place to manage
 * all axios instance creations. All instances have the global interceptors
 * merged (if debug enabled this logs outbound requests). If no abort signal
 * is passed in, the global service helper controller signal is used.
 *
 * @param {object} options Standard axios options with extra disableGlobalInterceptors Boolean
 * @returns {object} AxiosInstance
 */
function axiosInstance(userOptions = {}) {
  const { disableGlobalInterceptors, ...options } = userOptions;

  if (!options.signal) options.signal = shc.signal;

  const instance = axios.create({
    ...axios.defaults,
    ...options,
  });

  if (!disableGlobalInterceptors) {
    axios.interceptors.request.handlers.forEach((h) => { instance.interceptors.request.handlers.push(h); });
    axios.interceptors.response.handlers.forEach((h) => { instance.interceptors.response.handlers.push(h); });
  }

  return instance;
}

/**
 * To convert a docker steam buffer to a string
 * @param {buffer} docker steam buffer
 * @returns {string}.
 */
function dockerBufferToString(dataBuffer) {
  let result = '';
  let auxDataBuffer = dataBuffer;
  while (auxDataBuffer.length >= 8) {
    const strToUnpack = auxDataBuffer.slice(0, 8);
    auxDataBuffer = auxDataBuffer.slice(8);
    // const sizeValue = strToUnpack.readUInt32BE(4);
    const bufferAux = Uint8Array.from(strToUnpack).buffer;
    const sizeValue = new DataView(bufferAux).getUint32(4, false);
    if (auxDataBuffer.length >= sizeValue) {
      const str = auxDataBuffer.slice(0, sizeValue).toString('utf8');
      auxDataBuffer = auxDataBuffer.slice(sizeValue);
      result += str;
    } else {
      break;
    }
  }
  return result;
}

/**
 * Splits a command string into an array of arguments, respecting quoted substrings.
 * @param {string} command - The command string to split.
 * @returns {string[]} Array of arguments.
 */
function commandStringToArray(command) {
  const args = [];
  let current = '';
  let singleQuote = false;
  let doubleQuote = false;
  for (const ch of command) {
    if (ch === "'" && !doubleQuote) { singleQuote = !singleQuote; continue; }
    if (ch === '"' && !singleQuote) { doubleQuote = !doubleQuote; continue; }
    if (!singleQuote && !doubleQuote && /\s/.test(ch)) {
      if (current) { args.push(current); current = ''; }
    } else {
      current += ch;
    }
  }
  if (current) args.push(current);
  return args;
}

/**
 *
 * @param {*} ip ip address to check
 * @returns {Boolean}
 */
function validIpv4Address(ip) {
  // first octet must start with 1-9, then next 3 can be 0.
  const ipv4Regex = /^[1-9]\d{0,2}\.(\d{0,3}\.){2}\d{0,3}$/;

  if (!ipv4Regex.test(ip)) return false;

  const octets = ip.split('.');
  const isValid = octets.every((octet) => parseInt(octet, 10) < 256);
  return isValid;
}

/**
 * Check if an Ipv4 address is in the RFC1918 range. I.e. NOT routable on
 * the internet.
 * @param {string} ip Target IP
 * @returns {Boolean}
 */
function isPrivateAddress(ip) {
  if (!(validIpv4Address(ip))) return false;

  const quads = ip.split('.').map((quad) => +quad);

  if (quads.length !== 4) return false;

  if ((quads[0] === 10)) return true;
  if ((quads[0] === 192) && (quads[1] === 168)) return true;
  if ((quads[0] === 172) && (quads[1] >= 16) && (quads[1] <= 31)) return true;

  return false;
}

/**
 * Check if an IPv4 address is non-routable on the public internet.
 * This includes RFC1918 private ranges, loopback, link-local, and CGN ranges.
 * @param {string} ip Target IP
 * @returns {Boolean} True if the IP is non-routable (private, loopback, link-local, or CGN)
 */
function isNonRoutableAddress(ip) {
  if (!(validIpv4Address(ip))) return false;

  const quads = ip.split('.').map((quad) => +quad);

  if (quads.length !== 4) return false;

  // RFC1918 private ranges
  if ((quads[0] === 10)) return true;
  if ((quads[0] === 192) && (quads[1] === 168)) return true;
  if ((quads[0] === 172) && (quads[1] >= 16) && (quads[1] <= 31)) return true;

  // Loopback 127.0.0.0/8
  if (quads[0] === 127) return true;

  // Link-local 169.254.0.0/16
  if ((quads[0] === 169) && (quads[1] === 254)) return true;

  // CGN (Carrier-Grade NAT) 100.64.0.0/10
  if ((quads[0] === 100) && (quads[1] >= 64) && (quads[1] <= 127)) return true;

  return false;
}

/**
 * To confirm if ip is in subnet
 * @param {string} ip
 * @param {string} subnet
 * @returns {Boolean}
 */
function ipInSubnet(ip, subnet) {
  const [network, mask] = subnet.split('/');

  if (!validIpv4Address(ip) || !validIpv4Address(network)) return false;

  // eslint-disable-next-line no-bitwise
  const ipAsInt = Number(ip.split('.').reduce((ipInt, octet) => (ipInt << 8) + parseInt(octet || 0, 10), 0));
  // eslint-disable-next-line no-bitwise
  const networkAsInt = Number(network.split('.').reduce((ipInt, octet) => (ipInt << 8) + parseInt(octet || 0, 10), 0));
  const maskAsInt = parseInt('1'.repeat(mask) + '0'.repeat(32 - mask), 2);
  // eslint-disable-next-line no-bitwise
  return (ipAsInt & maskAsInt) === (networkAsInt & maskAsInt);
}

/**
 * Asks a command that runs as root to end. An unprivileged FluxOS cannot signal it, so root does:
 * `pid` is the sudo that runs the command, and passes the signal on to it.
 *
 * Sent from a process group of its own. sudo 1.9.9, which Ubuntu 22.04 has, drops a signal that
 * comes from its command's own group, which is FluxOS's for everything FluxOS starts.
 * @param {number} pid
 * @returns {void} Not waited for. A signal that could not be sent is logged.
 */
function terminateAsRoot(pid) {
  const failed = (error) => log.error(`terminateAsRoot - process ${pid} was not asked to end: ${error.message}`);
  // A spawn short of processes or files emits its error, and one short of memory throws it.
  try {
    spawn('sudo', ['kill', '-TERM', String(pid)], { detached: true, stdio: 'ignore' }).on('error', failed);
  } catch (error) {
    failed(error);
  }
}

/**
 * Runs a command whose output is consumed as it arrives, rather than collected
 * and returned.
 *
 * Two things follow from streaming, and both are the point. The output is never
 * held whole, so a listing of any length costs the same and there is no buffer
 * ceiling to breach. And every chunk that arrives is evidence the command is
 * still working, which is what makes `idleTimeout` mean "stopped doing
 * anything" rather than "taking a while" - the distinction that matters for
 * work whose duration is set by how much data it was given. A total timeout can
 * only kill the largest inputs, which are the ones the caller most needs to
 * succeed.
 *
 * Root is the only reason these run as a child process at all: app data is
 * written by containers as root and this process is not root. That needs sudo,
 * not a shell - so the command is argv throughout and a path is never parsed as
 * syntax.
 *
 * `signal` stops the command and settles the call at once, with the signal's
 * reason as the error. The command's end is not waited for: one waiting on a disk
 * that does not answer ends only when the disk does, whatever it is sent.
 *
 * @param {string} userCmd - Command to run
 * @param {object} options - runAsRoot, params, onLine, idleTimeout, signal, logError
 * @returns {Promise<{error: Error|null, stderr: string, idleKilled: boolean, code: number|null}>}
 *   `code` is the command's exit status, null when it left none or was not waited for.
 */
async function runStreamingCommand(userCmd, options = {}) {
  const {
    runAsRoot = false, params = [], onLine = null, idleTimeout = 0, signal = null, logError,
  } = options;

  const res = {
    error: null, stderr: '', idleKilled: false, code: null,
  };

  if (signal?.aborted) {
    res.error = signal.reason;
    return res;
  }

  if (!userCmd) {
    res.error = new Error('Command must be present');
    return res;
  }

  if (!Array.isArray(params) || !params.every((p) => typeof p === 'string' || typeof p === 'number')) {
    res.error = new Error('Invalid params for command, must be an Array of strings');
    return res;
  }

  const args = params.map(String);
  let cmd = userCmd;
  if (runAsRoot) {
    args.unshift(userCmd);
    cmd = 'sudo';
  }

  log.debug(`Run Cmd (streaming): ${cmd} ${args.join(' ')}`);

  return new Promise((resolve) => {
    // A spawn short of memory throws its error; any other emits it, below.
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      res.error = error;
      if (logError !== false) log.error(error);
      resolve(res);
      return;
    }

    let idleTimer = null;
    let idleKilled = false;
    let settled = false;
    let remainder = '';
    // Enough of stderr to explain a failure, and no more: a command that fails
    // on every entry must not be able to grow this without limit.
    const STDERR_CAP = 8192;

    const killChild = () => {
      if (runAsRoot) {
        terminateAsRoot(child.pid);
      } else {
        child.kill();
      }
    };

    const stop = () => {
      killChild();
      // eslint-disable-next-line no-use-before-define
      finish(signal.reason);
    };

    const bump = () => {
      if (!idleTimeout || idleKilled) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleKilled = true;
        killChild();
      }, idleTimeout);
    };

    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      signal?.removeEventListener('abort', stop);
      // Two facts can be true at once - the idle timer fired AND something else
      // failed - and they must not compete for one slot: a real error (a
      // consumer throw, a spawn failure) always wins the error field, with the
      // idle kill carried separately on res.idleKilled. The idle message is the
      // error only when the kill is the sole cause (close() passes no error for
      // the exit the kill itself provoked).
      if (idleKilled) res.idleKilled = true;
      if (error) {
        res.error = error;
      } else if (idleKilled) {
        res.error = new Error(`command produced no output for ${idleTimeout}ms and was stopped`);
      }
      if (res.error && logError !== false) log.error(res.error);
      resolve(res);
    };

    child.on('error', (err) => finish(err));
    // One short of files is given no output to read.
    if (!child.stdout || !child.stderr) return;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      bump();
      if (!onLine) return;
      remainder += chunk;
      const lines = remainder.split('\n');
      remainder = lines.pop();
      try {
        lines.forEach((line) => { if (line) onLine(line); });
      } catch (err) {
        // A consumer that cannot take the output ends the run: swallowed, the
        // caller would read success off output nothing consumed; unhandled,
        // the promise never settles and the operation hangs on it.
        killChild();
        finish(err);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (settled) return;
      bump();
      if (res.stderr.length < STDERR_CAP) res.stderr += chunk;
    });

    signal?.addEventListener('abort', stop, { once: true });

    child.on('close', (code) => {
      if (!settled) res.code = code;
      if (remainder && onLine && !idleKilled && !settled) {
        try {
          onLine(remainder);
        } catch (err) {
          finish(err);
          return;
        }
      }
      // After an idle kill the non-zero exit is the kill's own consequence, not
      // a second fact - the idle cause is the truthful report, so no error here.
      finish(code === 0 || idleKilled ? null : new Error(`command exited with code ${code}`));
    });

    bump();
  });
}

/**
 * Whether this process has a mount namespace of its own (a systemd unit with
 * PrivateMounts=, PrivateTmp=, ExtensionImages= and the like). Mounts made in
 * such a namespace are invisible to the host and to the container engine.
 * @returns {boolean}
 */
function inPrivateMountNamespace() {
  try {
    return fsSync.readlinkSync('/proc/self/ns/mnt') !== fsSync.readlinkSync('/proc/1/ns/mnt');
  } catch {
    return false;
  }
}

/**
 * Runs a command as a child process, without a shell by default.
 * Using a shell is possible with the `shell` option. `hostMountNamespace`
 * runs it in PID 1's mount namespace when this process has its own, so a mount
 * or unmount it makes is the host's and the container engine sees it.
 * @param {string} cmd The binary to run. Must be in PATH
 * @param {{params?: string[], runAsRoot?: Boolean, hostMountNamespace?: Boolean, exclusive?: Boolean, logError?: Boolean, cwd?: string, timeout?: number, signal?: AbortSignal, shell?: (Boolean|string)}} options
   @returns {Promise<{error: (Error|null), stdout: (string|null), stderr: (string|null)}>}
 */
async function runCommand(userCmd, options = {}) {
  const res = { error: null, stdout: '', stderr: '' };
  const {
    runAsRoot, logError, exclusive, hostMountNamespace, ...execOptions
  } = options;

  const params = options.params || [];
  delete execOptions.params;

  if (hostMountNamespace && inPrivateMountNamespace()) {
    params.unshift('--mount=/proc/1/ns/mnt', '--', userCmd);
    // eslint-disable-next-line no-param-reassign
    userCmd = 'nsenter';
  }

  // Default max of 15 minutes
  if (!Object.prototype.hasOwnProperty.call(execOptions, 'timeout')) {
    execOptions.timeout = MAX_CHILD_PROCESS_TIME;
  }

  if (!userCmd) {
    res.error = new Error('Command must be present');
    return res;
  }

  // number seems to get coerced to string in the execFile command, so have allowed
  if (!Array.isArray(params) || !params.every((p) => typeof p === 'string' || typeof p === 'number')) {
    res.error = new Error('Invalid params for command, must be an Array of strings');
    return res;
  }

  let cmd;
  if (runAsRoot) {
    params.unshift(userCmd);
    cmd = 'sudo';
  } else {
    cmd = userCmd;
  }

  log.debug(`Run Cmd: ${cmd} ${params.join(' ')}`);

  // delete the locks after no waiters?
  if (exclusive) {
    if (!locks.has(userCmd)) {
      locks.set(userCmd, new asyncLock.AsyncLock());
    }
    await locks.get(userCmd).enable();

    log.info(`Exclusive lock enabled for command: ${userCmd}`);
  }

  const { stdout, stderr } = await execFile(cmd, params, execOptions).catch((err) => {
    // do this so we can standardize the return value for errors vs non errors
    const { stdout: errStdout, stderr: errStderr } = err;

    // eslint-disable-next-line no-param-reassign
    delete err.stdout;
    // eslint-disable-next-line no-param-reassign
    delete err.stderr;

    res.error = err;
    if (logError !== false) log.error(err);
    return { stdout: errStdout, stderr: errStderr };
  });

  if (exclusive) {
    locks.get(userCmd).disable();
    log.info(`Exclusive lock disabled for command: ${userCmd}`);
  }

  res.stdout = stdout;
  res.stderr = stderr;

  return res;
}


// SemVer 2.0.0's grammar (semver.org): MAJOR.MINOR.PATCH, numbers without leading zeros, then
// an optional pre-release (-) and build metadata (+), each dot-separated identifiers.
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

/**
 * A version's parts as SemVer 2.0.0 reads it, with surrounding space and one leading v or =
 * allowed (v20.8.0).
 * @param {*} version
 * @returns {?{core: number[], pre: string[]}} null when it is not a SemVer version: a missing
 *   part (28.1), a fourth part, a leading zero, a part beyond Number.MAX_SAFE_INTEGER, or
 *   anything that is not a string.
 */
function semverParts(version) {
  if (typeof version !== 'string') return null;
  const match = SEMVER.exec(version.trim().replace(/^[v=]/, ''));
  if (!match) return null;
  const core = match.slice(1, 4).map(Number);
  if (!core.every(Number.isSafeInteger)) return null;
  return { core, pre: match[4] === undefined ? [] : match[4].split('.') };
}

/**
 * A version as SemVer 2.0.0 reads it, without its prefix or build metadata.
 * @param {*} version
 * @returns {?string} null when it is not a SemVer version (see semverParts).
 */
function parseSemver(version) {
  const parts = semverParts(version);
  if (!parts) return null;
  return `${parts.core.join('.')}${parts.pre.length ? `-${parts.pre.join('.')}` : ''}`;
}

/**
 * Two pre-release identifiers by SemVer precedence: numeric ones by value and below
 * alphanumeric ones, alphanumeric ones in ASCII order.
 * @param {string} a
 * @param {string} b
 * @returns {number} Negative, zero or positive.
 */
function comparePreReleaseIdentifiers(a, b) {
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric && bNumeric) return Number(a) - Number(b);
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Whether a version is at least a minimum, by SemVer 2.0.0 precedence: major, minor and patch
 * by value; a pre-release is below its release (28.1.1-rc.1 < 28.1.1) and pre-releases are
 * ordered identifier by identifier, a shorter one first when all it has are equal; build
 * metadata is ignored (20.10.24+dfsg1 = 20.10.24).
 * @param {*} version
 * @param {*} minimum
 * @returns {boolean} False when either is not a SemVer version (see semverParts).
 */
function semverAtLeast(version, minimum) {
  const a = semverParts(version);
  const b = semverParts(minimum);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i];
  }
  if (!a.pre.length || !b.pre.length) return !a.pre.length;
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i += 1) {
    const order = comparePreReleaseIdentifiers(a.pre[i], b.pre[i]);
    if (order) return order > 0;
  }
  return a.pre.length >= b.pre.length;
}

/**
 * Recursively sum size of directory and children, in bytes
 * @param {string} dir The directory we want the size of
 * @param {{padFiles?: number}} options If the files are to be padded to size
 * @returns {Promise<number>}
 */
async function dirInfo(dir, options = {}) {
  const padFiles = options.padFiles || null;

  const files = await fs.readdir(dir, { withFileTypes: true });

  const pathPromises = files.map(async (file) => {
    const targetpath = path.join(dir, file.name);

    if (file.isDirectory()) return dirInfo(targetpath, options);

    if (file.isFile()) {
      const { size } = await fs.stat(targetpath);

      return size;
    }

    return 0;
  });

  const paths = await Promise.all(pathPromises);

  const response = paths.flat(Infinity).reduce((prev, current) => {
    // the paths are either a number, i.e. a file, or a directory, with a count and aggregate size
    const { count, size } = typeof current === 'number' ? { count: 1, size: current } : current;

    // we only pad if it's a file (a dir has already been padded)
    const padding = padFiles && count > 1 ? size % 512 : 0;

    return { count: prev.count + count, size: prev.size + size + padding };
  }, { count: 0, size: 0 });

  return response;
}

/**
 * Carry a large collection through a handler a slice at a time.
 *
 * Sync responses fan out heavily - each event becomes a database operation per
 * app it reports - so processing a whole response at once holds the events,
 * their derived copies and the driver's encoding of every write in memory
 * together. Slicing bounds all of that to one slice's worth. Slices run in
 * order and one at a time, so each is released before the next is built.
 *
 * @param {Array} items Collection to process.
 * @param {number} sliceSize Maximum items handed over at once.
 * @param {Function} handler Async callback receiving each slice.
 * @returns {Promise<void>}
 */
async function processInSlices(items, sliceSize, handler) {
  if (!Array.isArray(items) || items.length === 0) return;
  if (!Number.isInteger(sliceSize) || sliceSize < 1) {
    throw new Error('processInSlices requires a positive integer slice size');
  }

  for (let offset = 0; offset < items.length; offset += sliceSize) {
    // eslint-disable-next-line no-await-in-loop
    await handler(items.slice(offset, offset + sliceSize));
  }
}

module.exports = {
  axiosGet,
  axiosPost,
  commandStringToArray,
  axiosInstance,
  delay,
  dirInfo,
  dockerBufferToString,
  ensureBoolean,
  ensureNumber,
  ensureObject,
  ensureString,
  ensureArray,
  ipInSubnet,
  isDecimalLimit,
  isNonRoutableAddress,
  isPrivateAddress,
  parseInterval,
  parseSemver,
  randomDelayMs,
  runCommand,
  runStreamingCommand,
  inPrivateMountNamespace,
  semverAtLeast,
  validIpv4Address,
  processInSlices,
};
