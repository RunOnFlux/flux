// Loads every native module FluxOS needs, from a tree installed the way a node installs it:
// `npm install --omit=dev --ignore-scripts && npm rebuild secp256k1`. Exits non-zero when one
// fails to load, or when secp256k1 has fallen back to its pure-JS implementation.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const zmq = require('zeromq');
const secp256k1 = require('secp256k1/bindings');

const subscriber = new zmq.Subscriber();
subscriber.close();

let privateKey;
do {
  privateKey = crypto.randomBytes(32);
} while (!secp256k1.privateKeyVerify(privateKey));
const message = crypto.randomBytes(32);
const { signature, recid } = secp256k1.ecdsaSign(message, privateKey);
const recovered = secp256k1.ecdsaRecover(signature, recid, message);
if (!Buffer.from(recovered).equals(Buffer.from(secp256k1.publicKeyCreate(privateKey)))) {
  throw new Error('secp256k1 recovered the wrong public key');
}

const secpRoot = path.dirname(require.resolve('secp256k1/package.json'));
const secpBuild = fs.existsSync(path.join(secpRoot, 'build')) ? 'compiled on install' : 'prebuilt';

console.log(`${process.platform}-${process.arch} node ${process.version}: zeromq ${zmq.version}, secp256k1 native (${secpBuild})`);
