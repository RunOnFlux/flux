const fs = require('node:fs/promises');

/**
 * Reads the names a docker image archive from another node would give its
 * images, before the daemon is allowed to load it.
 *
 * The daemon reads the same bytes with a reader of its own, so anything the two
 * could read differently is a way to show this node one thing and the daemon
 * another. Only the form `docker save <id>` writes is read here: a plain tar of
 * files and directories, with no extension headers and no links. Everything
 * else is refused.
 */

const BLOCK = 512;

/**
 * What manifest.json or index.json can weigh. They are read into memory, and
 * the archive around them is bounded only as a file. Docker builds at most 125
 * layers, each listed as a path of about 80 bytes, so one image's fit well
 * within this.
 */
const DOCUMENT_MAX_BYTES = 64 * 1024;

/** Several times what an image of 125 layers needs. */
const MAX_MEMBERS = 1024;

// No part starts with a dot, so a name says one path in one way. It is also what
// tells a tar from a compressed archive: no compression format the daemon opens
// starts with bytes this allows.
const MEMBER_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*\/?$/;

const NAME_ANNOTATIONS = ['io.containerd.image.name', 'org.opencontainers.image.ref.name'];

const refuse = (why) => { throw new Error(`the archive is not one docker writes: ${why}`); };

/** A text field of a header, up to its first NUL. */
function textField(header, start, length) {
  const field = header.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.toString('latin1', 0, end === -1 ? length : end);
}

/** A number of a header: octal digits, then at most spaces and NULs. */
function numberField(header, start, length, what) {
  const text = header.toString('latin1', start, start + length);
  const digits = /^([0-7]+)[ \0]*$/.exec(text);
  if (!digits) refuse(`a member's ${what} is not a plain number`);
  return parseInt(digits[1], 8);
}

/**
 * One member's header.
 * @param {Buffer} header
 * @returns {{name: string, directory: boolean, size: number}}
 */
function readHeader(header) {
  const name = textField(header, 0, 100);
  if (!MEMBER_NAME.test(name)) refuse('it is compressed, or a member has a name docker does not write');
  if (header.toString('latin1', 257, 265) !== 'ustar\x0000') refuse(`${name} is not a ustar member`);

  let sum = 8 * 0x20;
  for (let i = 0; i < BLOCK; i += 1) if (i < 148 || i >= 156) sum += header[i];
  if (numberField(header, 148, 8, 'checksum') !== sum) refuse(`${name} has a wrong checksum`);

  const type = String.fromCharCode(header[156]);
  if (type !== '0' && type !== '5') refuse(`${name} is neither a file nor a directory`);
  const directory = type === '5';
  if (!directory && name.endsWith('/')) refuse(`${name} is a file named as a directory`);
  if (header[345] !== 0) refuse(`${name} has a second part to its name`);

  const size = numberField(header, 124, 12, 'size');
  if (directory && size !== 0) refuse(`${name} is a directory with a body`);
  return { name: directory ? name.replace(/\/$/, '') : name, directory, size };
}

async function readAt(handle, position, length) {
  const bytes = Buffer.alloc(length);
  let taken = 0;
  while (taken < length) {
    // eslint-disable-next-line no-await-in-loop
    const { bytesRead } = await handle.read(bytes, taken, length - taken, position + taken);
    if (bytesRead === 0) refuse('it ends in the middle of a member');
    taken += bytesRead;
  }
  return bytes;
}

/** Refuses an archive with anything but zeros from its first empty block on. */
async function expectEnd(handle, position, total) {
  if (total - position < 2 * BLOCK) refuse('it has no end marker');
  const zeros = Buffer.alloc(1024 * 1024);
  for (let at = position; at < total; at += zeros.length) {
    // eslint-disable-next-line no-await-in-loop
    const rest = await readAt(handle, at, Math.min(zeros.length, total - at));
    if (!rest.equals(zeros.subarray(0, rest.length))) refuse('it goes on after its end marker');
  }
}

/**
 * A JSON member's value. Refused unless written the one way docker writes it: a
 * repeated or escaped key is read differently by different parsers.
 */
function parseDocument(name, bytes) {
  let text;
  let value;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).trim();
    value = JSON.parse(text);
  } catch (error) {
    refuse(`${name} is not JSON`);
  }
  if (JSON.stringify(value) !== text) refuse(`${name} is not written as docker writes it`);
  return value;
}

/** Every image name a document gives, wherever in it the name is. */
function namesIn(value) {
  if (Array.isArray(value)) return value.flatMap(namesIn);
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, held]) => {
    // The daemon matches a field whatever its case, including the letters
    // outside ASCII that fold to one inside it.
    const field = key.toUpperCase().toLowerCase();
    if (field === 'repotags') return held ?? [];
    if (NAME_ANNOTATIONS.includes(field)) return [String(held)];
    return namesIn(held);
  });
}

/**
 * The names an archive declares for the images it carries. `docker load` applies
 * them, which takes each off whatever image this node had under it, so the
 * caller looks before loading.
 *
 * @param {string} archivePath a docker image archive on disk
 * @returns {Promise<Array<string>>}
 * @throws {Error} when the archive is not in the form `docker save <id>` writes.
 */
async function archiveNames(archivePath) {
  const documents = { 'manifest.json': null, 'index.json': null };
  const seen = new Set();
  const handle = await fs.open(archivePath, 'r');
  try {
    const { size: total } = await handle.stat();
    let position = 0;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const header = await readAt(handle, position, BLOCK);
      if (header.every((byte) => byte === 0)) break;

      const member = readHeader(header);
      if (seen.has(member.name)) refuse(`it carries ${member.name} twice`);
      seen.add(member.name);
      if (seen.size > MAX_MEMBERS) refuse(`it carries more than ${MAX_MEMBERS} members`);

      if (Object.hasOwn(documents, member.name)) {
        if (member.directory) refuse(`${member.name} is a directory`);
        if (member.size > DOCUMENT_MAX_BYTES) {
          refuse(`${member.name} is over ${DOCUMENT_MAX_BYTES} bytes, so it is not describing one image`);
        }
        // eslint-disable-next-line no-await-in-loop
        documents[member.name] = parseDocument(member.name, await readAt(handle, position + BLOCK, member.size));
      }
      position += BLOCK + Math.ceil(member.size / BLOCK) * BLOCK;
    }
    await expectEnd(handle, position, total);
  } finally {
    await handle.close();
  }

  // Said as a bad archive: an empty load reads as "the peer did not have it".
  if (!Array.isArray(documents['manifest.json'])) refuse('it carries no manifest');
  return Object.values(documents).flatMap(namesIn);
}

module.exports = { archiveNames };
