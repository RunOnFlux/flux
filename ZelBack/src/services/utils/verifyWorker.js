const { parentPort } = require('worker_threads');
const bitcoinMessage = require('./bitcoinMessage');
const certifiedSignature = require('./certifiedSignature');
const { pubKeyToAddr } = require('./fluxCryptoUtils');

const BTC_PUBKEY_HASH = '00';

parentPort.on('message', (batch) => {
  const results = new Array(batch.length);
  for (let i = 0; i < batch.length; i++) {
    const { messageToVerify, pubKey, signature } = batch[i];
    try {
      // A runtime key's signature with its certificate, in place of a key to check against.
      if (batch[i].cert) {
        results[i] = certifiedSignature.check(batch[i]);
        // eslint-disable-next-line no-continue
        continue;
      }
      let address = pubKey;
      if (pubKey.length > 36) {
        address = pubKeyToAddr(pubKey, BTC_PUBKEY_HASH);
      }
      results[i] = bitcoinMessage.verify(messageToVerify, address, signature);
    } catch {
      results[i] = false;
    }
  }
  parentPort.postMessage(results);
});
