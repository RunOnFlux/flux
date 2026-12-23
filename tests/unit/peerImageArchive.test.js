const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const chai = require('chai');
const chaiAsPromised = require('chai-as-promised').default;

const { archiveNames } = require('../../ZelBack/src/services/utils/peerImageArchive');

chai.use(chaiAsPromised);
const { expect } = chai;

const NAME = 'some/app:v1';
const ZEROS = Buffer.alloc(1024);

/** One header, with any field of it written over. */
function header(name, size, { type = '0', link = '', fields = {}, checksum } = {}) {
  const block = Buffer.alloc(512);
  const put = { 0: name, 100: '0000644\0', 108: '0000000\0', 116: '0000000\0', 124: `${size.toString(8).padStart(11, '0')}\0`, 136: '00000000000\0', 156: type, 157: link, 257: 'ustar\x0000', ...fields };
  Object.entries(put).forEach(([at, text]) => block.write(text, Number(at), 'latin1'));
  block.fill(' ', 148, 156);
  const sum = block.reduce((total, byte) => total + byte, 0);
  block.write(checksum ?? `${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return block;
}

function member(name, body = '', options = {}) {
  const bytes = Buffer.from(body);
  return Buffer.concat([header(name, bytes.length, options), bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)]);
}

const pax = (key, value, type = 'x') => {
  const record = (length) => `${length} ${key}=${value}\n`;
  let length = record(0).length; // eslint-disable-line prefer-destructuring
  while (record(length).length !== length) length += 1;
  return member('PaxHeaders.0/x', record(length), { type });
};

const manifest = (names) => JSON.stringify([{ Config: 'blobs/sha256/aa', RepoTags: names, Layers: ['blobs/sha256/bb'] }]);
const index = (annotations) => JSON.stringify({ schemaVersion: 2, manifests: [{ digest: 'sha256:aa', size: 2, annotations }] });

// What `docker save <id>` writes.
const blobs = [member('blobs/', '', { type: '5' }), member('blobs/sha256/', '', { type: '5' }), member('blobs/sha256/aa', '{}'), member('blobs/sha256/bb', 'a layer')];
const honest = [...blobs, member('index.json', index({ 'containerd.io/distribution.source.ghcr.io': 'some/app' })), member('manifest.json', manifest(null)), member('oci-layout', '{"imageLayoutVersion": "1.0.0"}')];
// Bytes that do not compress, so that what is compressed is longer than a header.
const naming = [member('blobs/sha256/cc', crypto.randomBytes(4096)), ...blobs, member('manifest.json', manifest([NAME]))];
const tar = (...members) => Buffer.concat([...members.flat(), ZEROS]);

describe('peerImageArchive tests', () => {
  let dir;

  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-image-')); });
  afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  const namesOf = async (bytes) => {
    const file = path.join(dir, 'image.tar');
    await fs.writeFile(file, bytes);
    return archiveNames(file);
  };

  describe('an archive as docker writes it', () => {
    it('declares nothing when it was saved by id', async () => {
      expect(await namesOf(tar(honest))).to.deep.equal([]);
    });

    it('is read whole when zeros pad it past its end marker', async () => {
      expect(await namesOf(Buffer.concat([tar(honest), Buffer.alloc(8704)]))).to.deep.equal([]);
    });

    it('reports a name its manifest gives outside a list', async () => {
      expect(await namesOf(tar(member('manifest.json', JSON.stringify([{ RepoTags: NAME }]))))).to.deep.equal([NAME]);
    });

    it('reports every name its manifest gives', async () => {
      const two = JSON.stringify([{ RepoTags: ['x/y:v1'] }, { RepoTags: ['x/z:v2', 'x/z:latest'] }]);
      expect(await namesOf(tar(blobs, member('manifest.json', two)))).to.deep.equal(['x/y:v1', 'x/z:v2', 'x/z:latest']);
    });

    ['io.containerd.image.name', 'org.opencontainers.image.ref.name'].forEach((annotation) => {
      it(`reports a name its index gives as ${annotation}`, async () => {
        const bytes = tar(blobs, member('index.json', index({ [annotation]: NAME })), member('manifest.json', manifest(null)));
        expect(await namesOf(bytes)).to.deep.equal([NAME]);
      });
    });

    // The daemon's JSON reader takes a field in any case, and folds two letters
    // outside ASCII onto k and s.
    ['repotags', 'REPOTAGS', 'RepoTagſ'].forEach((field) => {
      it(`reports names under the field written ${JSON.stringify(field)}`, async () => {
        expect(await namesOf(tar(member('manifest.json', JSON.stringify([{ [field]: [NAME] }]))))).to.deep.equal([NAME]);
      });
    });
  });

  describe('an archive with a second way to read it', () => {
    const hiding = (...members) => tar(honest, ...members);
    const cases = {
      'a second manifest.json': [hiding(member('manifest.json', manifest([NAME]))), /manifest.json twice/],
      'a second index.json': [hiding(member('index.json', index({}))), /index.json twice/],
      './manifest.json': [hiding(member('./manifest.json', manifest([NAME]))), /a name docker does not write/],
      '/manifest.json': [hiding(member('/manifest.json', manifest([NAME]))), /a name docker does not write/],
      'a/../manifest.json': [hiding(member('a/../manifest.json', manifest([NAME]))), /a name docker does not write/],
      'a//manifest.json': [hiding(member('a//manifest.json', manifest([NAME]))), /a name docker does not write/],
      'a symlink': [hiding(member('names', '', { type: '2', link: 'manifest.json' })), /neither a file nor a directory/],
      'a hard link': [hiding(member('names', '', { type: '1', link: 'manifest.json' })), /neither a file nor a directory/],
      'a PAX header': [hiding(pax('path', './manifest.json'), member('names', manifest([NAME]))), /neither a file nor a directory/],
      'a global PAX header': [hiding(pax('path', 'names', 'g'), member('other', manifest([NAME]))), /neither a file nor a directory/],
      'a GNU long name': [hiding(member('LongLink', './manifest.json\0', { type: 'L' }), member('names', manifest([NAME]))), /neither a file nor a directory/],
      'a sparse file': [hiding(member('names', 'x', { type: 'S' })), /neither a file nor a directory/],
      'a file with no type': [hiding(member('names', 'x', { type: '\0' })), /neither a file nor a directory/],
      'a file named as a directory': [hiding(member('names/', 'x')), /file named as a directory/],
      'a directory with a body': [hiding(member('names/', 'x', { type: '5' })), /directory with a body/],
      'a name in two parts': [hiding(member('manifest.json', manifest([NAME]), { fields: { 345: 'names' } })), /second part to its name/],
      'another tar format': [hiding(member('names', 'x', { fields: { 257: 'ustar  \0' } })), /not a ustar member/],
      'a wrong checksum': [hiding(member('names', 'x', { checksum: '000001\0 ' })), /wrong checksum/],
      'a checksum that is no number': [hiding(member('names', 'x', { checksum: 'zzzzzz\0 ' })), /checksum is not a plain number/],
      'a size that is no octal number': [hiding(member('names', 'x', { fields: { 124: '\x80\0\0\0\0\0\0\0\0\0\0\x01' } })), /size is not a plain number/],
      'a negative size': [hiding(member('names', 'x', { fields: { 124: '-0000000001\0' } })), /size is not a plain number/],
      'members after one empty block': [Buffer.concat([...honest, Buffer.alloc(512), member('names', 'x'), ZEROS]), /goes on after its end marker/],
      'members after its end marker': [Buffer.concat([tar(honest), member('names', 'x'), ZEROS]), /goes on after its end marker/],
      'one byte after its end marker': [Buffer.concat([tar(honest), Buffer.from([1])]), /goes on after its end marker/],
      'a repeated field in its manifest': [tar(member('manifest.json', `[{"RepoTags":["${NAME}"],"RepoTags":null}]`)), /not written as docker writes it/],
      'an escaped field in its manifest': [tar(member('manifest.json', `[{"Repo\\u0054ags":["${NAME}"]}]`)), /not written as docker writes it/],
      'bytes in its manifest that are not text': [tar(member('manifest.json', Buffer.from('[{"Config":"\xff"}]', 'latin1'))), /manifest.json is not JSON/],
      'a directory by the name of its manifest': [hiding(member('manifest.json/', '', { type: '5' })), /manifest.json twice/],
    };

    Object.entries(cases).forEach(([what, [bytes, why]]) => {
      it(`is refused for ${what}`, async () => {
        await expect(namesOf(bytes)).to.be.rejectedWith(why);
      });
    });
  });

  describe('a compressed archive', () => {
    Object.entries({ gzip: zlib.gzipSync, zstd: zlib.zstdCompressSync }).forEach(([format, compress]) => {
      it(`is refused as ${format}`, async () => {
        await expect(namesOf(compress(tar(naming)))).to.be.rejectedWith(/compressed/);
      });
    });

    // A header may carry bytes a decompressor skips, so a whole plain tar fits
    // in front of the compressed one.
    Object.entries({
      gzip: () => {
        const real = zlib.gzipSync(tar(naming));
        const cover = tar(honest);
        const extra = Buffer.alloc(2);
        extra.writeUInt16LE(500 + cover.length);
        const lead = Buffer.concat([real.subarray(0, 3), Buffer.from([4]), real.subarray(4, 10), extra]).toString('latin1');
        return Buffer.concat([header(lead, 0), cover, real.subarray(10)]);
      },
      zstd: () => {
        const cover = tar(honest);
        const lead = Buffer.alloc(8);
        lead.writeUInt32LE(0x184D2A50, 0);
        lead.writeUInt32LE(504 + cover.length, 4);
        return Buffer.concat([header(lead.toString('latin1'), 0), cover, zlib.zstdCompressSync(tar(naming))]);
      },
    }).forEach(([format, build]) => {
      it(`is refused as ${format} that also reads as a plain tar`, async () => {
        await expect(namesOf(build())).to.be.rejectedWith(/compressed/);
      });
    });

    // The first bytes of the other formats the daemon opens.
    Object.entries({ bzip2: 'BZh91AY&SY', xz: '\xfd7zXZ\0' }).forEach(([format, magic]) => {
      it(`is refused as ${format}`, async () => {
        await expect(namesOf(Buffer.concat([header(magic, 0), tar(honest)]))).to.be.rejectedWith(/compressed/);
      });
    });
  });

  describe('an archive that is not whole, or not one image', () => {
    it('is refused with no manifest', async () => {
      await expect(namesOf(tar(blobs))).to.be.rejectedWith(/no manifest/);
    });

    ['null', '{}', '"x"'].forEach((value) => {
      it(`is refused when its manifest is ${value}`, async () => {
        await expect(namesOf(tar(member('manifest.json', value)))).to.be.rejectedWith(/no manifest/);
      });
    });

    it('is refused when it is empty, or cut short', async () => {
      const whole = tar(honest);
      await expect(namesOf(Buffer.alloc(0))).to.be.rejectedWith(/middle of a member/);
      await expect(namesOf(whole.subarray(0, 700))).to.be.rejectedWith(/middle of a member/);
      await expect(namesOf(whole.subarray(0, whole.length - 1024))).to.be.rejectedWith(/middle of a member/);
      await expect(namesOf(whole.subarray(0, whole.length - 512))).to.be.rejectedWith(/no end marker/);
    });

    it('is refused when a member says it is larger than the archive', async () => {
      await expect(namesOf(Buffer.concat([header('layer', 8 ** 10), tar(honest)]))).to.be.rejectedWith(/middle of a member/);
    });

    ['manifest.json', 'index.json'].forEach((name) => {
      it(`is refused when its ${name} is too big to describe one image`, async () => {
        const big = JSON.stringify([{ RepoTags: null, Layers: ['y'.repeat(64 * 1024)] }]);
        await expect(namesOf(tar(member(name, big)))).to.be.rejectedWith(/not describing one image/);
      });
    });

    it('is refused when its manifest is a directory', async () => {
      await expect(namesOf(tar(member('manifest.json', '', { type: '5' })))).to.be.rejectedWith(/manifest.json is a directory/);
    });

    it('is refused when it carries more members than an image has', async () => {
      const many = Array.from({ length: 1025 }, (_, i) => member(`m${i}`));
      await expect(namesOf(tar(many, member('manifest.json', manifest(null))))).to.be.rejectedWith(/more than 1024 members/);
    });

    it('reads a member named as a property every object has', async () => {
      expect(await namesOf(tar(honest, member('constructor', 'x'), member('toString', 'x')))).to.deep.equal([]);
    });
  });
});
