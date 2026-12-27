const fs = require('node:fs');

/**
 * Skips a test on a kernel that does not say where an open descriptor really is
 * (/proc/self/fd, which Linux has): the code under such a test reads it there, on
 * the only kernel FluxOS runs on. Called with the test's context:
 * `requireOpenDescriptorPaths.call(this)`, or as a hook.
 */
function requireOpenDescriptorPaths() {
  if (!fs.existsSync('/proc/self/fd')) this.skip();
}

module.exports = { requireOpenDescriptorPaths };
