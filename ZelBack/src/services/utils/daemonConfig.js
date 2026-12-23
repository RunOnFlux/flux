const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

/**
 * A line of flux.conf as fluxd reads it (fluxd util.cpp ReadConfigFile): the line
 * trimmed; a setting where it is not blank, does not start with '#', and holds an
 * '=', its key before the first '=' and its value after it, each trimmed of the
 * spaces and tabs beside the '='.
 * @param {string} text
 * @returns {{key: string, value: string}|null} Null for a line fluxd skips.
 */
function settingOf(text) {
  const line = text.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  if (!line || line.startsWith('#')) return null;
  const eq = line.indexOf('=');
  if (eq === -1) return null;
  const key = line.slice(0, eq).replace(/[ \t]+$/, '');
  if (!key) return null;
  return { key, value: line.slice(eq + 1).replace(/^[ \t]+/, '') };
}

class DaemonConfig {
  static daemonConfigPaths = {
    linux: {
      zelPath: '.zelcash/zelcash.conf',
      fluxPath: '.flux/flux.conf',
    },
    darwin: {
      zelPath: 'Zelcash/zelcash.conf',
      fluxPath: 'Flux/flux.conf',
    },
  };

  #resolveAttempted = false;

  #absConfigPath = '';

  platform = process.platform;

  homedir = os.homedir();

  raw = '';

  // The file's lines in order, blank lines left out: a setting ({key, value}), or a line
  // fluxd skips kept as written ({text}).
  #lines = [];

  constructor() {
    switch (this.platform) {
      case 'linux':
        this.baseDir = os.homedir();
        break;
      case 'darwin':
        this.baseDir = path.join(os.homedir(), 'Library/Application Support');
        break;
      default:
        throw new Error('Unsupported platform');
    }
  }

  get unresolvable() {
    return this.#resolveAttempted && !this.#absConfigPath;
  }

  get resolveAttempted() {
    return this.#resolveAttempted;
  }

  get pathResolved() {
    return Boolean(this.#absConfigPath);
  }

  get configPath() {
    return this.#absConfigPath || null;
  }

  get configDir() {
    return this.#absConfigPath ? path.dirname(this.#absConfigPath) : null;
  }

  /**
   * fluxd's data directory: flux.conf's `datadir`, otherwise the directory
   * flux.conf is in, or fluxd's default directory when there is no flux.conf.
   * @returns {string}
   */
  get dataDir() {
    const { fluxPath } = DaemonConfig.daemonConfigPaths[this.platform];
    return this.get('datadir') || this.configDir || path.dirname(path.join(this.baseDir, fluxPath));
  }

  get rpcuser() {
    return this.get('rpcuser') || null;
  }

  get rpcpassword() {
    return this.get('rpcpassword') || null;
  }

  get rpcport() {
    return this.get('rpcport') || null;
  }

  async resolvePaths() {
    this.#resolveAttempted = true;

    const { fluxPath, zelPath } = DaemonConfig.daemonConfigPaths[this.platform];

    const fluxConf = process.env.FLUXD_CONFIG_PATH || path.join(this.baseDir, fluxPath);
    const zelConf = path.join(this.baseDir, zelPath);

    const fluxExists = await fs.stat(fluxConf).catch(() => false);

    if (fluxExists) {
      this.#absConfigPath = fluxConf;
      return;
    }

    const zelExists = await fs.stat(zelConf).catch(() => false);

    if (zelExists) this.#absConfigPath = zelConf;
  }

  async parseConfig() {
    if (!this.#resolveAttempted) await this.resolvePaths();

    if (!this.#absConfigPath) return false;

    this.raw = await fs.readFile(this.#absConfigPath, 'utf-8').catch(() => '');
    // A blank line is left out; every other line is kept, in order.
    this.#lines = this.raw.split('\n').filter((text) => text.trim()).map((text) => settingOf(text) ?? { text });

    return true;
  }

  /**
   * The settings by key: a key's value, or every value in order where it is given more
   * than once.
   * @returns {Object<string, string|string[]>}
   */
  get configElements() {
    return this.#lines.reduce((map, line) => {
      if (line.key === undefined) return map;
      const acc = map;
      if (!(line.key in acc)) acc[line.key] = line.value;
      else if (typeof acc[line.key] === 'string') acc[line.key] = [acc[line.key], line.value];
      else acc[line.key].push(line.value);
      return acc;
    }, {});
  }

  /**
   * A setting's value as fluxd takes it: the first, where the key is given more than once.
   * @param {string} name
   * @returns {string|undefined}
   */
  get(name) {
    return this.#lines.find((line) => line.key === name)?.value;
  }

  /**
   * Every value a key is given, in order.
   * @param {string} name
   * @returns {string[]}
   */
  getAll(name) {
    return this.#lines.filter((line) => line.key === name).map((line) => line.value);
  }

  /**
   * Sets a key. Replacing, its first line takes the value and its other lines go, or the
   * key is added at the end; otherwise the value is added after the key's last line,
   * unless the key already has it.
   * @param {string} key
   * @param {string} value
   * @param {boolean} [replace]
   */
  set(key, value, replace = false) {
    const first = this.#lines.findIndex((line) => line.key === key);
    if (first === -1) {
      this.#lines.push({ key, value });
      return;
    }
    if (replace) {
      this.#lines = this.#lines.filter((line, index) => index === first || line.key !== key);
      this.#lines[first] = { key, value };
      return;
    }
    if (this.#lines.some((line) => line.key === key && line.value === value)) return;
    const last = this.#lines.findLastIndex((line) => line.key === key);
    this.#lines.splice(last + 1, 0, { key, value });
  }

  /**
   * Removes every line that sets a key.
   * @param {string} key
   */
  delete(key) {
    this.#lines = this.#lines.filter((line) => line.key !== key);
  }

  async write(options = {}) {
    const fileName = options.fileName || null;

    if (!this.#absConfigPath) return false;

    const writePath = fileName ? path.join(this.configDir, fileName) : this.#absConfigPath;

    const fileData = this.#lines.map((line) => (line.key === undefined ? line.text : `${line.key}=${line.value}`))
      .map((text) => `${text}\n`).join('');

    const ok = await fs
      .writeFile(writePath, fileData)
      .catch(() => false);

    return ok;
  }

  async createBackupConfig(name) {
    if (!this.raw) return false;

    const ok = await fs
      .writeFile(path.join(this.configDir, name), this.raw)
      .catch(() => false);

    return ok;
  }
}

async function main() {
  const dc = new DaemonConfig();
  const parsed = await dc.parseConfig();

  if (!parsed) return;

  await dc.write({ fileName: 'flux.conf.new' });
  console.log(dc.configElements);
}

if (require.main === module) {
  main();
}

module.exports = {
  DaemonConfig,
};
