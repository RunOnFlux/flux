const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '../..');

/**
 * The JavaScript files under a directory of the repository, for a test that
 * reads the sources.
 * @param {string} [dir] From the repository's root.
 * @returns {string[]} Paths from the repository's root, sorted.
 */
function sourceFiles(dir = 'ZelBack/src') {
  return fs.readdirSync(path.join(ROOT, dir), { recursive: true })
    .filter((file) => file.endsWith('.js'))
    .map((file) => path.join(dir, file))
    .sort();
}

module.exports = { sourceFiles };
