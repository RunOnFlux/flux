/**
 * Path Security Module
 *
 * Provides path sanitization and validation functions to prevent
 * directory traversal attacks (CWE-22) and symlink escape attacks.
 *
 * Uses a defense-in-depth approach:
 * 1. Blocklist: Explicitly block known dangerous patterns (.., null bytes, backslashes)
 * 2. Allowlist: Only permit characters matching a safe pattern (optional strict mode)
 * 3. Path resolution: Verify resolved path stays within base directory using path.relative()
 * 4. Symlink protection: Optionally verify real path after symlink resolution
 */

const path = require('path');
const fs = require('fs');

/**
 * Check for backslashes in path and reject them.
 * On Linux (the only supported platform), backslashes in paths are suspicious
 * and likely indicate an attack attempt.
 *
 * @param {string} inputPath - Path to check
 * @throws {Error} If path contains backslashes
 */
function rejectBackslashes(inputPath) {
  if (inputPath && typeof inputPath === 'string' && inputPath.includes('\\')) {
    throw new Error('Invalid path: backslashes are not allowed');
  }
}

/**
 * Characters that cannot appear in a path component this code will handle.
 *
 * A path separator, because components are what a path splits INTO; a backslash,
 * which on Linux is a legal filename character but only ever appears here by
 * mistake or by attempt; and the control characters.
 *
 * Control characters are the interesting one. They are legal in a Linux
 * filename, but a newline in particular corrupts anything line-oriented that
 * later handles the name - /proc/self/mountinfo escapes them for exactly this
 * reason, and a name reaches a log line, a mount table and a container's own
 * output before anyone reads it. Rejecting them keeps a filename from being
 * able to forge a record about itself.
 */
// eslint-disable-next-line no-control-regex
const UNSAFE_PATH_COMPONENT = /[\u0000-\u001F\u007F-\u009F\\/]/;

/**
 * Validate a single path component (directory or filename).
 *
 * This rejects what cannot be handled rather than permitting a known-safe list.
 * It previously allowed only `[a-zA-Z0-9_\-. @#+=()[\]{}]`, which excludes the
 * comma, the apostrophe, the ampersand and every non-ASCII character - so
 * `café.jpg`, `Mary's photo.png` and `report,final.pdf` could be UPLOADED (the
 * upload path applies no character rule) and then never renamed, moved,
 * downloaded or deleted. The system accepted names it could not address.
 *
 * Widening is safe because nothing in the containment argument rests on the
 * character set: traversal is caught by the `..` component check and by
 * resolving against the base, symlink escape by verifyRealPath, and anything
 * that slips past both lands inside a container with only that volume mounted.
 * An allowlist of punctuation was never what made a path safe.
 *
 * @param {string} component - Single path component (no slashes)
 * @returns {boolean} True if component is safe
 */
function isValidPathComponent(component) {
  if (!component || typeof component !== 'string') {
    return false;
  }

  // Empty components are invalid (would result from // in path)
  if (component.length === 0) {
    return false;
  }

  // Block . and .. explicitly (traversal components)
  if (component === '.' || component === '..') {
    return false;
  }

  // Consecutive dots WITHIN a name ("file..backup.txt") are not traversal; only
  // the component being exactly '..' is, and that is checked above.
  return !UNSAFE_PATH_COMPONENT.test(component);
}

/**
 * Validate entire relative path using allowlist approach.
 * Splits path into components and validates each one.
 *
 * @param {string} userPath - User-provided relative path
 * @throws {Error} If path contains invalid characters or components
 */
function validatePathAllowlist(userPath) {
  if (!userPath || typeof userPath !== 'string') {
    return; // Empty paths are handled elsewhere
  }

  // Reject backslashes - on Linux they are suspicious
  rejectBackslashes(userPath);

  // Block absolute paths (starting with /)
  if (userPath.startsWith('/')) {
    throw new Error('Invalid path: absolute paths not allowed');
  }

  // Split into components and validate each
  const components = userPath.split('/');

  for (let i = 0; i < components.length; i += 1) {
    const component = components[i];

    // Allow empty component only at the end (trailing slash)
    if (component === '' && i === components.length - 1) {
      continue;
    }

    // Empty component in middle means double slash - suspicious
    if (component === '' && i < components.length - 1) {
      throw new Error('Invalid path: empty path component (double slash)');
    }

    if (!isValidPathComponent(component)) {
      throw new Error(`Invalid path: component "${component}" contains disallowed characters`);
    }
  }
}

/**
 * Check if a path component is a traversal attempt.
 * This is used in non-strict mode for basic traversal detection.
 *
 * @param {string} component - Path component to check
 * @returns {boolean} True if component is a traversal attempt
 */
function isTraversalComponent(component) {
  return component === '.' || component === '..';
}

/**
 * Basic path validation (non-strict mode).
 * Only blocks obvious dangerous patterns without character restrictions.
 *
 * @param {string} userPath - User-provided path
 * @throws {Error} If path contains traversal attempts or backslashes
 */
function validatePathBasic(userPath) {
  if (!userPath || typeof userPath !== 'string') {
    return;
  }

  // Reject backslashes - on Linux they are suspicious
  rejectBackslashes(userPath);

  const components = userPath.split('/');

  for (const component of components) {
    if (isTraversalComponent(component)) {
      throw new Error('Invalid path: directory traversal not allowed');
    }
  }
}

/**
 * Sanitize and validate a relative path to prevent directory traversal.
 * Uses defense-in-depth with both blocklist and allowlist validation.
 * Ensures the resolved path stays within the allowed base directory.
 *
 * @param {string} userPath - User-provided relative path
 * @param {string} basePath - The allowed base directory
 * @param {object} options - Optional configuration
 * @param {boolean} options.strict - If true, enforce strict allowlist (default: true)
 * @returns {string} Resolved safe absolute path
 * @throws {Error} If path attempts to escape base directory or contains invalid characters
 *
 * @example
 * // Valid usage
 * sanitizePath('appdata', '/apps/myapp')  // Returns '/apps/myapp/appdata'
 * sanitizePath('logs/app.log', '/apps/myapp')  // Returns '/apps/myapp/logs/app.log'
 * sanitizePath('', '/apps/myapp')  // Returns '/apps/myapp'
 *
 * // Throws error
 * sanitizePath('..', '/apps/myapp')  // Error: directory traversal
 * sanitizePath('../other', '/apps/myapp')  // Error: directory traversal
 * sanitizePath('foo\0bar', '/apps/myapp')  // Error: null byte
 */
function sanitizePath(userPath, basePath, options = {}) {
  const { strict = true } = options;

  // Handle empty/null/undefined - return base path
  if (userPath === null || userPath === undefined || userPath === '') {
    return basePath;
  }

  // Strict type checking: non-string values that aren't null/undefined are errors
  if (typeof userPath !== 'string') {
    throw new Error('Invalid path: must be a string');
  }

  // === LAYER 1: Blocklist checks (fast rejection of known-bad patterns) ===

  // Check for null bytes (can bypass security checks in some systems)
  if (userPath.includes('\0')) {
    throw new Error('Invalid path: null bytes not allowed');
  }

  // Reject backslashes - on Linux they are suspicious
  rejectBackslashes(userPath);

  // Check for traversal patterns
  // We check each component separately to catch '..' as a path component
  const components = userPath.split('/');
  for (const component of components) {
    if (component === '..') {
      throw new Error('Invalid path: directory traversal not allowed');
    }
  }

  // === LAYER 2: Allowlist validation (strict mode) or basic validation ===
  if (strict) {
    validatePathAllowlist(userPath);
  } else {
    validatePathBasic(userPath);
  }

  // === LAYER 3: Path resolution and containment check using path.relative() ===

  // Normalize the base path
  const normalizedBase = path.resolve(basePath);

  // Resolve the full path
  const resolvedPath = path.resolve(normalizedBase, userPath);

  // Use path.relative() for containment check
  // If the relative path starts with '..', the resolved path is outside the base
  const relativePath = path.relative(normalizedBase, resolvedPath);
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    throw new Error('Invalid path: access outside allowed directory denied');
  }

  return resolvedPath;
}

/**
 * Verify that a path's real location (after resolving symlinks) is within the allowed base.
 * This prevents symlink escape attacks where a symlink inside the allowed directory
 * points to a location outside it.
 *
 * A path that cannot be resolved is returned unchanged rather than refused, so
 * this answers "does this resolve outside" and not "is this contained": a leaf
 * that does not exist yet passes even when a directory above it is a link out.
 * Callers guarding containment want verifyRealPathOfExistingPath, which walks
 * to the deepest part that does exist. This one is for comparing where two
 * paths land, and is what that function is built on.
 *
 * @param {string} targetPath - The path to verify (should already be sanitized)
 * @param {string} basePath - The allowed base directory
 * @returns {Promise<string>} The real path if safe
 * @throws {Error} If the real path escapes the base directory or path doesn't exist
 *
 * @example
 * // If /apps/myapp/data/link is a symlink to /etc/passwd
 * await verifyRealPath('/apps/myapp/data/link', '/apps/myapp')
 * // Throws: "Symlink escape: real path is outside allowed directory"
 */
async function verifyRealPath(targetPath, basePath) {
  const normalizedBase = path.resolve(basePath);
  let realBasePath = normalizedBase;
  try {
    // Base directory itself may be a symlink (e.g., mount paths). Resolve it so comparisons are accurate.
    realBasePath = await fs.promises.realpath(normalizedBase);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }

  try {
    // Get the real path after resolving all symlinks
    const realPath = await fs.promises.realpath(targetPath);

    // Check if the real path is within the base directory
    if (realPath !== realBasePath && !realPath.startsWith(realBasePath + path.sep)) {
      throw new Error('Symlink escape: real path is outside allowed directory');
    }

    return realPath;
  } catch (error) {
    if (error.code === 'ENOENT') {
      // Path doesn't exist - this is OK for operations that create files
      // Return the original path since we can't verify symlinks for non-existent paths
      return targetPath;
    }
    throw error;
  }
}

/**
 * Where a path will land once written, including when it does not exist yet.
 *
 * verifyRealPath returns a path it cannot resolve unchanged, so a name below a
 * link that has no target yet - `backup/in/new` with `backup/in -> ../appdata`
 * - compares as itself, while `mkdir -p` then creates `appdata/new`. This
 * resolves the deepest part that does exist and appends the rest, which is
 * exactly where a create lands.
 *
 * A name that is there but does not resolve is a dangling link, and where a
 * write through it would land cannot be known: null, which a caller deciding
 * whether to allow the write must read as no.
 *
 * Bounded by the base like verifyRealPathOfExistingPath: a path spelled
 * outside it is refused rather than walked.
 *
 * @param {string} targetPath - The path to place (should already be sanitized)
 * @param {string} basePath - The allowed base directory, where the walk stops
 * @returns {Promise<string|null>} the real path the target lands at, or null
 */
async function realLandingPath(targetPath, basePath) {
  const normalizedBase = path.resolve(basePath);
  let existing = path.resolve(targetPath);
  const below = [];
  // Every iteration either returns or moves one level towards the base.
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const relativePath = path.relative(normalizedBase, existing);
    if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
      throw new Error('Invalid path: access outside allowed directory denied');
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      const real = await fs.promises.realpath(existing);
      return path.join(real, ...below);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
    // eslint-disable-next-line no-await-in-loop
    const present = await fs.promises.lstat(existing).then(() => true, (error) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
      throw error;
    });
    if (present) return null;
    // A base that is not there at all is taken as itself, as verifyRealPath does.
    if (existing === normalizedBase) return path.join(existing, ...below);
    below.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
}

/**
 * Verify that the deepest existing portion of a (sanitized) path resolves within the allowed base.
 *
 * This is intended for operations that may CREATE files/folders, where `targetPath`
 * may not exist yet. In that case, `verifyRealPath()` cannot resolve symlinks and will
 * allow the path through. By walking up until we find an existing ancestor and verifying
 * that ancestor's real path, we ensure existing symlinks in any parent component cannot
 * cause the resolved path to escape the allowed base directory.
 *
 * @param {string} targetPath - The target path to verify (should already be sanitized)
 * @param {string} basePath - The allowed base directory
 * @returns {Promise<string>} The verified real path of the deepest existing portion
 * @throws {Error} If the resolved path escapes the base directory
 */
async function verifyRealPathOfExistingPath(targetPath, basePath) {
  const normalizedBase = path.resolve(basePath);
  let currentPath = path.resolve(targetPath);
  let ancestorStats = null;

  // Walk up until we find an existing ancestor (or reach the base). Bounded by
  // the walk itself: every iteration either breaks or moves one level towards
  // the base, and reaching the base breaks.
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const relativePath = path.relative(normalizedBase, currentPath);
    if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
      throw new Error('Invalid path: access outside allowed directory denied');
    }

    try {
      ancestorStats = await fs.promises.lstat(currentPath);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }

      if (currentPath === normalizedBase) {
        break;
      }

      const parentPath = path.dirname(currentPath);
      if (parentPath === currentPath) {
        break;
      }
      currentPath = parentPath;
    }
  }

  // A symlink in the path whose target does not resolve on the host is
  // unverifiable, and unverifiable is not safe. The checks run in the host
  // namespace, but the operation runs in the container where /work IS this
  // volume - so a link the host sees as dangling (ln -s /work ..., or a
  // relative climb to it) can resolve to the volume root in the container and
  // reach a reserved name the guard would otherwise refuse. lstat succeeds on a
  // dangling link and realpath then fails with ENOENT, which the ENOENT branch
  // below would pass through as "cannot resolve, therefore safe". Refuse it.
  if (ancestorStats && ancestorStats.isSymbolicLink()) {
    const resolvedTarget = await fs.promises.realpath(currentPath).catch(() => null);
    if (resolvedTarget === null) {
      throw new Error('Invalid path: a symlink in the path does not resolve on the host');
    }
  }

  return verifyRealPath(currentPath, basePath);
}

/**
 * Validate that a filename/object name is safe (no path components).
 * Use this for parameters that should only be a single filename, not a path.
 *
 * @param {string} name - The filename or object name to validate
 * @returns {string} The validated name
 * @throws {Error} If name contains path separators or traversal sequences
 *
 * @example
 * validateFilename('myfile.txt')  // Returns 'myfile.txt'
 * validateFilename('file-name_123.log')  // Returns 'file-name_123.log'
 * validateFilename('../etc/passwd')  // Error: invalid filename
 * validateFilename('path/to/file')  // Error: invalid filename
 */
function validateFilename(name) {
  if (!name || typeof name !== 'string') {
    throw new Error('Filename must be a non-empty string');
  }

  // Named separately from the control-character rule that would also catch it:
  // a null byte in a filename is a specific, well-known attempt to truncate a
  // path in a downstream C string, and saying so is more use than a general
  // message.
  if (name.includes('\0')) {
    throw new Error('Invalid filename: null bytes not allowed');
  }

  // Check for reserved traversal names
  if (name === '.' || name === '..') {
    throw new Error('Invalid filename: reserved name');
  }

  // The same rule the rest of the module applies to a path component. Upload
  // used to have its own, looser one - no character check at all - which is how
  // a name could be accepted here and then be unaddressable by every other
  // endpoint. One rule, so what can be created can be managed.
  if (!isValidPathComponent(name)) {
    throw new Error('Invalid filename: path separators and control characters are not allowed');
  }

  return name;
}

/**
 * Open a regular file without following a link at its final component, and
 * without waiting for one.
 *
 * The one way to read a path an application owns. A checked name is only ever a
 * claim about the moment it was checked - the owner keeps running and can
 * replace what it refers to, and this process is root, so following a link
 * there reads a file the owner could not open themselves. Everything after this
 * is decided from the descriptor rather than from the name.
 *
 * O_NONBLOCK because opening a FIFO for reading WAITS for a writer, and the
 * application owns the directory. A named pipe left where a file is expected
 * blocks the open for as long as the pipe exists - and the boot sweep awaits
 * its read, so one pipe planted in one app's own volume stops everything after
 * it in startup: the app network reclaim, syncthing, the PGP identity. It
 * survives the reboot, because the pipe is still there. The flag does nothing
 * to a regular file.
 *
 * The type is then checked from the DESCRIPTOR, which is the same reason
 * everything else here is. With the flag above a pipe or a device opens rather
 * than hanging, so a caller would otherwise go on to read one as if it were a
 * file. Callers get a regular file or an error, and never have to ask.
 *
 * The stats are handed back with the handle because they were taken to make
 * that check, and every caller needs the size. Asking again would be a second
 * answer to a settled question - and a later one: the application is writing to
 * this file throughout, so a size measured a turn afterwards can already be
 * larger than the one a download has announced.
 *
 * The caller closes the handle. Swapping a PARENT directory stays expressible
 * and is what the containment checks in this module cover; this closes the half
 * of it that a check cannot.
 *
 * With `containedIn`, the PARENT half is closed too: once the file is open, where
 * the descriptor really is (the kernel's own answer, /proc/self/fd) must lie
 * inside that directory. A parent swapped for a link between a check and this open
 * opens a file elsewhere, and is refused here because it is the open that is
 * judged, not the name that was judged earlier.
 * @param {string} filePath - already checked for containment
 * @param {string} [containedIn] - directory the opened file must really be inside
 * @returns {Promise<{handle: import('node:fs/promises').FileHandle,
 *   stats: import('node:fs').Stats}>} An open handle and what it is.
 * @throws {Error} if the path is not a regular file, or opened outside `containedIn`
 */
async function openNoFollow(filePath, containedIn = null) {
  let handle;
  try {
    handle = await fs.promises.open(
      filePath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch (error) {
    // A symlink at the final component fails with ELOOP because O_NOFOLLOW
    // refuses to follow it - the download reads on the host, not in the
    // container, so following a link could hand back a file outside the volume.
    // Answer the app owner with what to do instead of an opaque errno: a link
    // an app legitimately keeps (latest.log -> dated.log) is served by naming
    // its target. The advice names only that, because this serves callers on
    // both the app volume browser and the FluxShare routes, and compressing a
    // folder is a route only the first of them has.
    if (error.code === 'ELOOP') {
      throw new Error('A symbolic link cannot be downloaded directly; name the file it points to instead');
    }
    throw error;
  }

  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      // No path in the message: this reaches an API caller, and the host path
      // is not theirs to learn.
      throw new Error('Only a regular file can be read');
    }
    if (containedIn) {
      const [opened, base] = await Promise.all([
        fs.promises.realpath(`/proc/self/fd/${handle.fd}`),
        fs.promises.realpath(containedIn),
      ]);
      const within = path.relative(base, opened);
      if (!within || within.startsWith('..') || path.isAbsolute(within)) {
        throw new Error('Invalid path: access outside allowed directory denied');
      }
    }
    return { handle, stats };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

/**
 * Opens a directory and judges the open, as openNoFollow does for a file: where
 * the descriptor really is must be `containedIn` or inside it.
 *
 * What the directory holds is then named through the descriptor (`entries`). That
 * names the directory that was opened whatever is done to its path afterwards, so
 * a parent swapped for a link cannot move it; and a name appended to `entries` and
 * used without following (lstat, unlink, an open with O_NOFOLLOW) is an entry of
 * that directory and nothing else.
 *
 * The caller closes the handle, and `entries` names nothing once it has.
 * @param {string|Buffer} dirPath
 * @param {string} containedIn - directory the opened one must really be, or be inside
 * @param {{follow?: boolean}} [options] - follow false refuses a link at dirPath itself
 * @returns {Promise<{handle: import('node:fs/promises').FileHandle, entries: string, real: string}>}
 *   `real` is where the directory really is.
 * @throws {Error} if the path is not a directory, or opened outside `containedIn`
 */
async function openDirectoryIn(dirPath, containedIn, { follow = true } = {}) {
  const handle = await fs.promises.open(
    dirPath,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NONBLOCK | (follow ? 0 : fs.constants.O_NOFOLLOW),
  );
  try {
    const entries = `/proc/self/fd/${handle.fd}`;
    const [real, base] = await Promise.all([fs.promises.realpath(entries), fs.promises.realpath(containedIn)]);
    const within = path.relative(base, real);
    if (within.startsWith('..') || path.isAbsolute(within)) {
      throw new Error('Invalid path: access outside allowed directory denied');
    }
    return { handle, entries, real };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

module.exports = {
  openNoFollow,
  openDirectoryIn,
  sanitizePath,
  validateFilename,
  validatePathAllowlist,
  validatePathBasic,
  isValidPathComponent,
  verifyRealPath,
  verifyRealPathOfExistingPath,
  realLandingPath,
  rejectBackslashes,
};
