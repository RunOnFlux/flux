const { expect } = require('chai');

const {
  ZipWriter, zipEntry, dosTime, centralHeader, dataDescriptor, directoryEnd,
} = require('../../ZelBack/src/services/utils/zipFormat');

const FOUR_GB = 2 ** 32;
const stats = { mode: 0o100644, mtime: new Date('2024-02-03T04:05:06Z') };

describe('zipFormat tests', () => {
  it('keeps a time as DOS does, in UTC, within the years DOS counts', () => {
    // 2024-02-03 04:05:06: year 44, month 2, day 3, 4:05, seconds 6 / 2.
    expect(dosTime(new Date('2024-02-03T04:05:06Z'))).to.equal(((44 << 25) | (2 << 21) | (3 << 16) | (4 << 11) | (5 << 5) | 3) >>> 0); // eslint-disable-line no-bitwise
    expect(dosTime(new Date('1975-06-01T00:00:00Z'))).to.equal(dosTime(new Date('1980-01-01T00:00:00Z')));
    expect(dosTime(new Date('2050-06-01T00:00:00Z'))).to.equal(dosTime(new Date('2043-12-31T23:59:58Z')));
  });

  it('marks a name that is not ASCII as UTF-8, and a file as deflated with a descriptor', () => {
    expect(zipEntry('plain', 'file', stats)).to.include({ flags: 0x0008, method: 8, version: 20 });
    expect(zipEntry('ünï', 'file', stats)).to.include({ flags: 0x0808 });
    expect(zipEntry('dir', 'directory', stats)).to.include({ flags: 0, method: 0, version: 10 });
    expect(zipEntry('dir', 'directory', stats).name.toString()).to.equal('dir/');
  });

  it('gives a file over 4 GB a wide descriptor and Zip64 sizes in the central directory', () => {
    const entry = { ...zipEntry('big', 'file', stats), size: FOUR_GB + 5, compressed: FOUR_GB + 1 };

    const descriptor = dataDescriptor(entry);
    expect(descriptor).to.have.lengthOf(24);
    expect(Number(descriptor.readBigUInt64LE(8))).to.equal(FOUR_GB + 1);
    expect(Number(descriptor.readBigUInt64LE(16))).to.equal(FOUR_GB + 5);

    const header = centralHeader(entry);
    expect(header.readUInt16LE(6)).to.equal(45);
    expect([header.readUInt32LE(20), header.readUInt32LE(24), header.readUInt32LE(42)]).to.deep.equal([2 ** 32 - 1, 2 ** 32 - 1, 2 ** 32 - 1]);
    expect(header.readUInt16LE(30)).to.equal(28);
    const extra = 46 + 3;
    expect(header.readUInt16LE(extra)).to.equal(1);
    expect(Number(header.readBigUInt64LE(extra + 4))).to.equal(FOUR_GB + 5);
    expect(Number(header.readBigUInt64LE(extra + 12))).to.equal(FOUR_GB + 1);
    expect(Number(header.readBigUInt64LE(extra + 20))).to.equal(0);
  });

  it('gives an entry past 4 GB into the zip its offset in a Zip64 field', () => {
    const entry = { ...zipEntry('late', 'file', stats), size: 10, compressed: 12, offset: FOUR_GB + 7 };

    expect(dataDescriptor(entry)).to.have.lengthOf(16);
    const header = centralHeader(entry);
    expect(header.readUInt32LE(42)).to.equal(2 ** 32 - 1);
    expect(Number(header.readBigUInt64LE(46 + 4 + 20))).to.equal(FOUR_GB + 7);
  });

  it('ends a zip of more than 65,535 entries with Zip64 records', () => {
    const end = directoryEnd(70000, 1000, 2000);

    expect(end).to.have.lengthOf(98);
    expect(end.readUInt32LE(0)).to.equal(0x06064b50);
    expect(Number(end.readBigUInt64LE(32))).to.equal(70000);
    expect(end.readUInt32LE(56)).to.equal(0x07064b50);
    expect(Number(end.readBigUInt64LE(64))).to.equal(3000);
    expect(end.readUInt32LE(76)).to.equal(0x06054b50);
    expect(end.readUInt16LE(76 + 10)).to.equal(0xffff);
  });

  it('ends a small zip with the plain record alone', () => {
    const end = directoryEnd(3, 1000, 200);

    expect(end).to.have.lengthOf(22);
    expect([end.readUInt16LE(10), end.readUInt32LE(12), end.readUInt32LE(16)]).to.deep.equal([3, 200, 1000]);
  });

  it('sends the central directory a block at a time, records whole and in order', () => {
    const zip = new ZipWriter();
    const names = Array.from({ length: 3000 }, (_, i) => `entry-${i}`);
    for (const name of names) {
      const entry = zipEntry(name, 'directory', stats);
      zip.begin(entry);
      zip.finish(entry);
    }

    const blocks = [...zip.end()];
    const directory = Buffer.concat(blocks.slice(0, -1));

    expect(blocks.slice(0, -1).every((block) => block.length <= 64 * 1024)).to.equal(true);
    expect(blocks.length).to.be.greaterThan(2);
    const found = [];
    for (let at = 0; at < directory.length; at += 46 + directory.readUInt16LE(at + 28)) {
      found.push(directory.toString('utf8', at + 46, at + 46 + directory.readUInt16LE(at + 28)));
    }
    expect(found).to.deep.equal(names.map((name) => `${name}/`));
  });
});
