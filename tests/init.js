const fs = require('fs');
const path = require('path');

// The config module reads its directory once, when it is first loaded, and what
// this file loads below reads config. A run that names no directory (the suites
// under tests/ZelBack) gets the node's own, as FluxOS does (pinEnvironment.js).
process.env.NODE_CONFIG_DIR ??= path.join(process.cwd(), 'ZelBack', 'config');

// Ensure log files exist so the log module doesn't throw ENOENT during tests
for (const name of ['error.log', 'debug.log', 'warn.log']) {
  const p = path.join(process.cwd(), name);
  if (!fs.existsSync(p)) fs.writeFileSync(p, '');
}

globalThis.userconfig = {
  initial: {
    ipaddress: '127.0.0.1',
    zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
    kadena: 'kadena:3a2e6166907d0c2fb28a16cd6966a705de129e8358b9872d9cefe694e910d5b2?chainid=0',
    network: 'mainnet',
    apiport: 16127,
    routerIP: '',
    pgpPrivateKey: '',
    pgpPublicKey: '',
  },
};

// Every suite gets a globalState in its default state. It is a singleton shared
// by the whole process, and a suite that sets a flag or fills a cache used to
// leave it for whichever suite ran next - which is how a reconciler test came to
// depend on a redeploy test's leftovers, and why one added test could turn four
// unrelated ones red.
// eslint-disable-next-line global-require
const { resetGlobalState } = require('./unit/fixtures/globalState');

// A stall of the process, rather than of a test's own work, is reported with the
// test running and what held it (stallWatch.js).
const stallWatch = require('./stallWatch');

// Node lists every module a module loads in its `children`, and mocha keeps every
// suite's module loaded for the whole run, so whatever a suite loads stays
// reachable to the end of the run: each copy proxyquire makes, the stubs it was
// given, and every call a stub received with its stack. Emptying the lists of
// the modules under tests/ after each test leaves what a suite still uses held
// by the suite itself and lets the rest go, so the heap does not grow test by
// test and a collection does not hold the run for seconds. A test module's
// children are read, if at all, when it loads.
const TESTS_DIR = `${__dirname}${path.sep}`;
function releaseLoadedModules() {
  for (const loaded of Object.values(require.cache)) {
    if (loaded.filename?.startsWith(TESTS_DIR) && loaded.children?.length) loaded.children.length = 0;
  }
}

exports.mochaHooks = {
  beforeEach() {
    stallWatch.testStarted(this.currentTest.fullTitle());
    resetGlobalState();
  },
  afterEach() {
    releaseLoadedModules();
  },
};
