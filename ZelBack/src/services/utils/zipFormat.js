/* eslint-disable no-bitwise */
// The zip format as PKWARE's APPNOTE.TXT sets it out: a header before each
// entry's data, a data descriptor after a file's, and a central directory
// at the end. Zip64 records carry what a 32-bit field cannot.

const LOCAL_HEADER = 0x04034b50;
const DATA_DESCRIPTOR = 0x08074b50;
const CENTRAL_HEADER = 0x02014b50;
const ZIP64_END = 0x06064b50;
const ZIP64_LOCATOR = 0x07064b50;
const END = 0x06054b50;

const MAX_16 = 0xffff;
const MAX_32 = 0xffffffff;

const STORED = 0;
const DEFLATED = 8;
const USES_DESCRIPTOR = 1 << 3;
const UTF8_NAME = 1 << 11;
const VERSION_STORED = 10;
const VERSION_DESCRIPTOR = 20;
const VERSION_ZIP64 = 45;
const MADE_BY_UNIX = (3 << 8) | VERSION_ZIP64;

const TYPE_BITS = { file: 0o100000, directory: 0o040000, symlink: 0o120000 };
const DOS_ARCHIVE = 0x20;
const DOS_DIRECTORY = 0x10;

// The central directory is kept in blocks this size until the zip ends.
const BLOCK = 64 * 1024;

/** A time as MS-DOS keeps it, in UTC, held to the years DOS can count. */
function dosTime(date) {
  const year = date.getUTCFullYear();
  if (year < 1980) return 0x00210000;
  if (year >= 2044) return 0x7f9fbf7d;
  return (((year - 1980) << 25) | ((date.getUTCMonth() + 1) << 21) | (date.getUTCDate() << 16)
    | (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1)) >>> 0;
}

/**
 * An entry, before its data is written. A file is deflated and followed by a
 * data descriptor; a directory or a link is stored, so its content is given.
 * @param {string} name the entry's name in the zip, without a directory's slash.
 * @param {'file'|'directory'|'symlink'} type
 * @param {import('node:fs').Stats} stats
 */
function zipEntry(name, type, stats) {
  const text = type === 'directory' ? `${name}/` : name;
  const bytes = Buffer.from(text);
  const stored = type !== 'file';
  const mode = (stats.mode & 0o7777) | TYPE_BITS[type];
  return {
    name: bytes,
    flags: (stored ? 0 : USES_DESCRIPTOR) | (bytes.length === text.length ? 0 : UTF8_NAME),
    method: stored ? STORED : DEFLATED,
    version: stored ? VERSION_STORED : VERSION_DESCRIPTOR,
    time: dosTime(stats.mtime),
    attributes: ((mode << 16) | (type === 'directory' ? DOS_DIRECTORY : DOS_ARCHIVE)) >>> 0,
    crc: 0,
    size: 0,
    compressed: 0,
    offset: 0,
  };
}

function isZip64(entry) {
  return entry.size > MAX_32 || entry.compressed > MAX_32;
}

function localHeader(entry) {
  const header = Buffer.alloc(30 + entry.name.length);
  header.writeUInt32LE(LOCAL_HEADER, 0);
  header.writeUInt16LE(entry.version, 4);
  header.writeUInt16LE(entry.flags, 6);
  header.writeUInt16LE(entry.method, 8);
  header.writeUInt32LE(entry.time, 10);
  if (!(entry.flags & USES_DESCRIPTOR)) {
    header.writeUInt32LE(entry.crc, 14);
    header.writeUInt32LE(entry.compressed, 18);
    header.writeUInt32LE(entry.size, 22);
  }
  header.writeUInt16LE(entry.name.length, 26);
  entry.name.copy(header, 30);
  return header;
}

function dataDescriptor(entry) {
  const wide = isZip64(entry);
  const descriptor = Buffer.alloc(wide ? 24 : 16);
  descriptor.writeUInt32LE(DATA_DESCRIPTOR, 0);
  descriptor.writeUInt32LE(entry.crc, 4);
  if (wide) {
    descriptor.writeBigUInt64LE(BigInt(entry.compressed), 8);
    descriptor.writeBigUInt64LE(BigInt(entry.size), 16);
  } else {
    descriptor.writeUInt32LE(entry.compressed, 8);
    descriptor.writeUInt32LE(entry.size, 12);
  }
  return descriptor;
}

function centralHeader(entry) {
  const wide = isZip64(entry) || entry.offset > MAX_32;
  const header = Buffer.alloc(46 + entry.name.length + (wide ? 28 : 0));
  header.writeUInt32LE(CENTRAL_HEADER, 0);
  header.writeUInt16LE(MADE_BY_UNIX, 4);
  header.writeUInt16LE(wide ? VERSION_ZIP64 : entry.version, 6);
  header.writeUInt16LE(entry.flags, 8);
  header.writeUInt16LE(entry.method, 10);
  header.writeUInt32LE(entry.time, 12);
  header.writeUInt32LE(entry.crc, 16);
  header.writeUInt32LE(wide ? MAX_32 : entry.compressed, 20);
  header.writeUInt32LE(wide ? MAX_32 : entry.size, 24);
  header.writeUInt16LE(entry.name.length, 28);
  header.writeUInt16LE(wide ? 28 : 0, 30);
  header.writeUInt32LE(entry.attributes, 38);
  header.writeUInt32LE(wide ? MAX_32 : entry.offset, 42);
  entry.name.copy(header, 46);
  if (wide) {
    const extra = 46 + entry.name.length;
    header.writeUInt16LE(0x0001, extra);
    header.writeUInt16LE(24, extra + 2);
    header.writeBigUInt64LE(BigInt(entry.size), extra + 4);
    header.writeBigUInt64LE(BigInt(entry.compressed), extra + 12);
    header.writeBigUInt64LE(BigInt(entry.offset), extra + 20);
  }
  return header;
}

function directoryEnd(count, offset, length) {
  const wide = count > MAX_16 || length > MAX_32 || offset > MAX_32;
  const end = Buffer.alloc(wide ? 98 : 22);
  let at = 0;
  if (wide) {
    end.writeUInt32LE(ZIP64_END, 0);
    end.writeBigUInt64LE(44n, 4);
    end.writeUInt16LE(VERSION_ZIP64, 12);
    end.writeUInt16LE(VERSION_ZIP64, 14);
    end.writeBigUInt64LE(BigInt(count), 24);
    end.writeBigUInt64LE(BigInt(count), 32);
    end.writeBigUInt64LE(BigInt(length), 40);
    end.writeBigUInt64LE(BigInt(offset), 48);
    end.writeUInt32LE(ZIP64_LOCATOR, 56);
    end.writeBigUInt64LE(BigInt(offset + length), 64);
    end.writeUInt32LE(1, 72);
    at = 76;
  }
  end.writeUInt32LE(END, at);
  end.writeUInt16LE(wide ? MAX_16 : count, at + 8);
  end.writeUInt16LE(wide ? MAX_16 : count, at + 10);
  end.writeUInt32LE(wide ? MAX_32 : length, at + 12);
  end.writeUInt32LE(wide ? MAX_32 : offset, at + 16);
  return end;
}

/**
 * The bytes of one zip, in the order they are sent. Each method returns what
 * to send next; the offset counts what has been returned. What an entry
 * leaves for the central directory is held as the record itself, so a zip
 * of many entries holds no more than its central directory until it ends.
 */
class ZipWriter {
  constructor() {
    this.offset = 0;
    this.count = 0;
    this.blocks = [];
    this.block = Buffer.alloc(0);
    this.used = 0;
  }

  /** Bytes sent as they are, an entry's data. */
  out(bytes) {
    this.offset += bytes.length;
    return bytes;
  }

  /** The header that starts an entry. */
  begin(entry) {
    // eslint-disable-next-line no-param-reassign
    entry.offset = this.offset;
    return this.out(localHeader(entry));
  }

  /** What ends an entry: a file's data descriptor, or nothing. */
  finish(entry) {
    this.keep(centralHeader(entry));
    this.count += 1;
    return entry.flags & USES_DESCRIPTOR ? this.out(dataDescriptor(entry)) : Buffer.alloc(0);
  }

  keep(record) {
    if (this.used + record.length > this.block.length) {
      if (this.used) this.blocks.push(this.block.subarray(0, this.used));
      this.block = Buffer.allocUnsafe(Math.max(BLOCK, record.length));
      this.used = 0;
    }
    record.copy(this.block, this.used);
    this.used += record.length;
  }

  /** The central directory and its end, a block at a time. */
  * end() {
    if (this.used) this.blocks.push(this.block.subarray(0, this.used));
    this.block = Buffer.alloc(0);
    this.used = 0;
    const start = this.offset;
    while (this.blocks.length) yield this.out(this.blocks.shift());
    yield this.out(directoryEnd(this.count, start, this.offset - start));
  }
}

module.exports = {
  ZipWriter, zipEntry, dosTime, centralHeader, dataDescriptor, directoryEnd,
};
