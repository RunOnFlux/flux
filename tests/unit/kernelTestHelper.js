const fs = require('node:fs');
const net = require('node:net');

/**
 * Skips a test on a kernel that does not say where an open descriptor really is
 * (/proc/self/fd, which Linux has): the code under such a test reads it there, on
 * the only kernel FluxOS runs on. Called with the test's context:
 * `requireOpenDescriptorPaths.call(this)`, or as a hook.
 */
function requireOpenDescriptorPaths() {
  if (!fs.existsSync('/proc/self/fd')) this.skip();
}

/**
 * Skips a test on a kernel that does not name a process's namespaces
 * (/proc/self/ns, which Linux has). Called with the test's context.
 */
function requireNamespacePaths() {
  if (!fs.existsSync('/proc/self/ns/pid')) this.skip();
}

/**
 * Skips a test on a machine whose loopback interface does not hold the whole of
 * 127.0.0.0/8, as Linux's does: a test that needs a second local caller connects
 * from 127.0.0.2. Called with the test's context.
 * @returns {Promise<void>}
 */
async function requireLoopbackRange() {
  const held = await new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(0, '127.0.0.2', () => probe.close(() => resolve(true)));
  });
  if (!held) this.skip();
}

module.exports = { requireLoopbackRange, requireNamespacePaths, requireOpenDescriptorPaths };
