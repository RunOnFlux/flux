const { expect } = require('chai');

const {
  LINK_FRAME_MAX_BYTES,
  isLinkFrame,
  encodeLinkFrame,
  decodeLinkFrame,
  MSG_TYPE,
  NAK_REASON,
  writePeer,
  readPeer,
  encodeHashPresent,
  decodeHashPresent,
  encodeHashRequest,
  decodeHashRequest,
  encodeNak,
  decodeNak,
  encodePeerExchange,
  decodePeerExchange,
  encodePeerUpdate,
  decodePeerUpdate,
  encodeRequestTempMessages,
  encodeRequestAppRunning,
  encodeRequestAppInstalling,
  encodeRequestAppInstallingErrors,
  encodeRequestSessionRevocations,
  encodeRequestAppInstructions,
  decodeSignedSyncRequest,
  buildSyncSignatureMessage,
  buildSyncSignatureMessageV2,
  encodeSignedSyncRequestV2,
  decodeSyncTimestamp,
} = require('../../ZelBack/src/services/utils/peerCodec');

describe('peerCodec', () => {
  describe('writePeer / readPeer', () => {
    it('should round-trip a standard ip:port', () => {
      const buf = Buffer.alloc(6);
      writePeer(buf, 0, '192.168.1.100:16127');
      expect(readPeer(buf, 0)).to.equal('192.168.1.100:16127');
    });

    it('should handle 0.0.0.0:0', () => {
      const buf = Buffer.alloc(6);
      writePeer(buf, 0, '0.0.0.0:0');
      expect(readPeer(buf, 0)).to.equal('0.0.0.0:0');
    });

    it('should handle 255.255.255.255:65535', () => {
      const buf = Buffer.alloc(6);
      writePeer(buf, 0, '255.255.255.255:65535');
      expect(readPeer(buf, 0)).to.equal('255.255.255.255:65535');
    });

    it('should write at arbitrary offset', () => {
      const buf = Buffer.alloc(12);
      writePeer(buf, 6, '10.0.0.1:16147');
      expect(readPeer(buf, 6)).to.equal('10.0.0.1:16147');
    });
  });

  describe('encodeHashPresent / decodeHashPresent', () => {
    it('should round-trip a 40-char hex hash', () => {
      const hash = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
      const buf = encodeHashPresent(hash);
      expect(buf.length).to.equal(21);
      expect(buf[0]).to.equal(MSG_TYPE.HASH_PRESENT);
      const decoded = decodeHashPresent(buf);
      expect(decoded.hash).to.equal(hash);
    });

    it('should produce exactly 21 bytes', () => {
      const hash = '0000000000000000000000000000000000000000';
      const buf = encodeHashPresent(hash);
      expect(buf.length).to.equal(21);
    });
  });

  describe('encodeHashRequest / decodeHashRequest', () => {
    it('should round-trip a 40-char hex hash', () => {
      const hash = 'ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00';
      const buf = encodeHashRequest(hash);
      expect(buf.length).to.equal(21);
      expect(buf[0]).to.equal(MSG_TYPE.HASH_REQUEST);
      const decoded = decodeHashRequest(buf);
      expect(decoded.hash).to.equal(hash);
    });
  });

  describe('encodeNak / decodeNak', () => {
    it('should round-trip with STALE reason', () => {
      const hash = 'abcdef0123456789abcdef0123456789abcdef01';
      const buf = encodeNak(hash, NAK_REASON.STALE);
      expect(buf.length).to.equal(22);
      expect(buf[0]).to.equal(MSG_TYPE.NAK);
      const decoded = decodeNak(buf);
      expect(decoded.hash).to.equal(hash);
      expect(decoded.reason).to.equal(NAK_REASON.STALE);
    });

    it('should round-trip with DUPLICATE reason', () => {
      const hash = '1111111111111111111111111111111111111111';
      const buf = encodeNak(hash, NAK_REASON.DUPLICATE);
      const decoded = decodeNak(buf);
      expect(decoded.reason).to.equal(NAK_REASON.DUPLICATE);
    });

    it('should round-trip with INVALID reason', () => {
      const hash = '2222222222222222222222222222222222222222';
      const buf = encodeNak(hash, NAK_REASON.INVALID);
      const decoded = decodeNak(buf);
      expect(decoded.reason).to.equal(NAK_REASON.INVALID);
    });
  });

  describe('encodePeerExchange / decodePeerExchange', () => {
    it('should round-trip empty lists', () => {
      const buf = encodePeerExchange([], []);
      expect(buf.length).to.equal(5);
      expect(buf[0]).to.equal(MSG_TYPE.PEER_EXCHANGE);
      const decoded = decodePeerExchange(buf);
      expect(decoded.outbound).to.deep.equal([]);
      expect(decoded.inbound).to.deep.equal([]);
    });

    it('should round-trip outbound only', () => {
      const out = ['10.0.0.1:16127', '10.0.0.2:16137'];
      const buf = encodePeerExchange(out, []);
      expect(buf.length).to.equal(5 + 2 * 6);
      const decoded = decodePeerExchange(buf);
      expect(decoded.outbound).to.deep.equal(out);
      expect(decoded.inbound).to.deep.equal([]);
    });

    it('should round-trip inbound only', () => {
      const inb = ['192.168.1.1:16127'];
      const buf = encodePeerExchange([], inb);
      expect(buf.length).to.equal(5 + 1 * 6);
      const decoded = decodePeerExchange(buf);
      expect(decoded.outbound).to.deep.equal([]);
      expect(decoded.inbound).to.deep.equal(inb);
    });

    it('should round-trip both directions', () => {
      const out = ['10.0.0.1:16127', '10.0.0.2:16137'];
      const inb = ['192.168.1.1:16127', '8.8.8.8:16167'];
      const buf = encodePeerExchange(out, inb);
      expect(buf.length).to.equal(5 + 4 * 6);
      const decoded = decodePeerExchange(buf);
      expect(decoded.outbound).to.deep.equal(out);
      expect(decoded.inbound).to.deep.equal(inb);
    });

    it('should handle max peers (60 each direction)', () => {
      const out = [];
      const inb = [];
      for (let i = 0; i < 30; i++) {
        out.push(`${i}.${i % 256}.${(i * 3) % 256}.${(i * 7) % 256}:${16127 + i}`);
        inb.push(`${i + 100}.${i % 256}.${(i * 5) % 256}.${(i * 11) % 256}:${16127 + i}`);
      }
      const buf = encodePeerExchange(out, inb);
      expect(buf.length).to.equal(5 + 60 * 6);
      const decoded = decodePeerExchange(buf);
      expect(decoded.outbound).to.deep.equal(out);
      expect(decoded.inbound).to.deep.equal(inb);
    });
  });

  describe('encodePeerUpdate / decodePeerUpdate', () => {
    it('should round-trip outbound adds only', () => {
      const addOut = ['1.2.3.4:16127', '5.6.7.8:16137'];
      const buf = encodePeerUpdate(addOut, [], []);
      expect(buf[0]).to.equal(MSG_TYPE.PEER_UPDATE);
      expect(buf.length).to.equal(7 + 2 * 6);
      const decoded = decodePeerUpdate(buf);
      expect(decoded.addOutbound).to.deep.equal(addOut);
      expect(decoded.addInbound).to.deep.equal([]);
      expect(decoded.rm).to.deep.equal([]);
    });

    it('should round-trip removes only', () => {
      const rm = ['9.10.11.12:16127'];
      const buf = encodePeerUpdate([], [], rm);
      expect(buf.length).to.equal(7 + 1 * 6);
      const decoded = decodePeerUpdate(buf);
      expect(decoded.addOutbound).to.deep.equal([]);
      expect(decoded.addInbound).to.deep.equal([]);
      expect(decoded.rm).to.deep.equal(rm);
    });

    it('should round-trip all three sections', () => {
      const addOut = ['1.1.1.1:16127'];
      const addIn = ['4.4.4.4:16127'];
      const rm = ['2.2.2.2:16127', '3.3.3.3:16137'];
      const buf = encodePeerUpdate(addOut, addIn, rm);
      expect(buf.length).to.equal(7 + 4 * 6);
      const decoded = decodePeerUpdate(buf);
      expect(decoded.addOutbound).to.deep.equal(addOut);
      expect(decoded.addInbound).to.deep.equal(addIn);
      expect(decoded.rm).to.deep.equal(rm);
    });

    it('should round-trip empty update', () => {
      const buf = encodePeerUpdate([], [], []);
      expect(buf.length).to.equal(7);
      const decoded = decodePeerUpdate(buf);
      expect(decoded.addOutbound).to.deep.equal([]);
      expect(decoded.addInbound).to.deep.equal([]);
      expect(decoded.rm).to.deep.equal([]);
    });
  });

  describe('truncated buffer validation', () => {
    it('decodePeerExchange should return empty arrays for truncated buffer', () => {
      // Encode 2 peers, then slice the buffer short
      const buf = encodePeerExchange(['1.2.3.4:16127', '5.6.7.8:16127'], []);
      const truncated = buf.slice(0, 10); // needs 5 + 12 = 17 bytes
      const decoded = decodePeerExchange(truncated);
      expect(decoded.outbound).to.deep.equal([]);
      expect(decoded.inbound).to.deep.equal([]);
    });

    it('decodePeerExchange should return empty arrays for header-only buffer', () => {
      // Craft a buffer with count=5 but only the 5-byte header
      const buf = Buffer.alloc(5);
      buf[0] = MSG_TYPE.PEER_EXCHANGE;
      buf.writeUInt16BE(5, 1); // outCount = 5
      buf.writeUInt16BE(0, 3); // inCount = 0
      const decoded = decodePeerExchange(buf);
      expect(decoded.outbound).to.deep.equal([]);
      expect(decoded.inbound).to.deep.equal([]);
    });

    it('decodePeerUpdate should return empty arrays for truncated buffer', () => {
      const buf = encodePeerUpdate(['1.2.3.4:16127'], ['5.6.7.8:16127'], ['9.10.11.12:16127']);
      const truncated = buf.slice(0, 12); // needs 7 + 18 = 25 bytes
      const decoded = decodePeerUpdate(truncated);
      expect(decoded.addOutbound).to.deep.equal([]);
      expect(decoded.addInbound).to.deep.equal([]);
      expect(decoded.rm).to.deep.equal([]);
    });

    it('decodePeerUpdate should return empty arrays for header-only buffer', () => {
      const buf = Buffer.alloc(7);
      buf[0] = MSG_TYPE.PEER_UPDATE;
      buf.writeUInt16BE(10, 1); // addOutCount = 10
      buf.writeUInt16BE(0, 3);
      buf.writeUInt16BE(0, 5);
      const decoded = decodePeerUpdate(buf);
      expect(decoded.addOutbound).to.deep.equal([]);
      expect(decoded.addInbound).to.deep.equal([]);
      expect(decoded.rm).to.deep.equal([]);
    });
  });

  describe('sync messages', () => {
    const testPubkey = '04abc123def456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890ab';
    const testSig = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
    const testRequestTs = 1777626100000;

    it('should encode and decode REQUEST_TEMP_MESSAGES', () => {
      const buf = encodeRequestTempMessages(1777626000000, testRequestTs, testPubkey, testSig);
      expect(buf[0]).to.equal(MSG_TYPE.REQUEST_TEMP_MESSAGES);
      const decoded = decodeSignedSyncRequest(buf);
      expect(decoded.type).to.equal(MSG_TYPE.REQUEST_TEMP_MESSAGES);
      expect(decoded.sinceTimestamp).to.equal(1777626000000);
      expect(decoded.requestTimestamp).to.equal(testRequestTs);
      expect(decoded.pubkey).to.equal(testPubkey);
      expect(decoded.signature).to.equal(testSig);
    });

    it('refuses to build a request that carries no signature or key', () => {
      expect(() => encodeRequestTempMessages(0, testRequestTs, testPubkey, null)).to.throw('needs a signature');
      expect(() => encodeRequestTempMessages(0, testRequestTs, testPubkey, '')).to.throw('needs a signature');
      expect(() => encodeRequestTempMessages(0, testRequestTs, null, testSig)).to.throw('needs a public key');
      expect(() => encodeRequestTempMessages(0, testRequestTs, '', testSig)).to.throw('needs a public key');
    });

    describe('version 2', () => {
      const sender = {
        from: `${'a1'.repeat(32)}:7`,
        to: `${'b2'.repeat(32)}:4294967295`,
        cert: Buffer.alloc(69, 3).toString('base64'),
      };
      const signature = Buffer.alloc(65, 5).toString('base64');

      it('decodes to its sender, its recipient, its certificate and its signature', () => {
        const buf = encodeSignedSyncRequestV2(MSG_TYPE.REQUEST_APP_RUNNING, 1777626000000, testRequestTs, sender, signature);

        expect(decodeSignedSyncRequest(buf)).to.deep.equal({
          type: MSG_TYPE.REQUEST_APP_RUNNING,
          sinceTimestamp: 1777626000000,
          requestTimestamp: testRequestTs,
          version: 2,
          ...sender,
          signature,
        });
      });

      it('carries a key length of 0 where version 1 carries its key, which a version 1 decoder refuses', () => {
        const buf = encodeSignedSyncRequestV2(MSG_TYPE.REQUEST_TEMP_MESSAGES, 0, testRequestTs, sender, signature);

        expect(buf[17]).to.equal(0);
      });

      it('decodes nothing with bytes left over or missing, or another version', () => {
        const buf = encodeSignedSyncRequestV2(MSG_TYPE.REQUEST_TEMP_MESSAGES, 0, testRequestTs, sender, signature);
        const otherVersion = Buffer.from(buf);
        otherVersion[18] = 3;

        expect(decodeSignedSyncRequest(Buffer.concat([buf, Buffer.alloc(1)]))).to.equal(null);
        expect(decodeSignedSyncRequest(buf.subarray(0, buf.length - 1))).to.equal(null);
        expect(decodeSignedSyncRequest(otherVersion)).to.equal(null);
      });

      it('is signed over its version, its sender and its recipient, then what version 1 signs', () => {
        expect(buildSyncSignatureMessageV2(0x21, 0, 5, sender.from, sender.to))
          .to.equal(`2${sender.from}${sender.to}${buildSyncSignatureMessage(0x21, 0, 5)}`);
      });
    });

    it('should encode and decode REQUEST_APP_RUNNING', () => {
      const buf = encodeRequestAppRunning(1777626000000, testRequestTs, testPubkey, testSig);
      expect(buf[0]).to.equal(MSG_TYPE.REQUEST_APP_RUNNING);
      const decoded = decodeSignedSyncRequest(buf);
      expect(decoded.type).to.equal(MSG_TYPE.REQUEST_APP_RUNNING);
      expect(decoded.sinceTimestamp).to.equal(1777626000000);
    });

    it('should encode and decode REQUEST_APP_INSTALLING', () => {
      const buf = encodeRequestAppInstalling(1777626000000, testRequestTs, testPubkey, testSig);
      expect(buf[0]).to.equal(MSG_TYPE.REQUEST_APP_INSTALLING);
      const decoded = decodeSignedSyncRequest(buf);
      expect(decoded.type).to.equal(MSG_TYPE.REQUEST_APP_INSTALLING);
      expect(decoded.sinceTimestamp).to.equal(1777626000000);
    });

    it('should encode and decode REQUEST_APP_INSTALLING_ERRORS', () => {
      const buf = encodeRequestAppInstallingErrors(1777626000000, testRequestTs, testPubkey, testSig);
      expect(buf[0]).to.equal(MSG_TYPE.REQUEST_APP_INSTALLING_ERRORS);
      const decoded = decodeSignedSyncRequest(buf);
      expect(decoded.type).to.equal(MSG_TYPE.REQUEST_APP_INSTALLING_ERRORS);
      expect(decoded.sinceTimestamp).to.equal(1777626000000);
    });

    it('should encode and decode REQUEST_SESSION_REVOCATIONS', () => {
      const buf = encodeRequestSessionRevocations(1777626000000, testRequestTs, testPubkey, testSig);
      expect(buf[0]).to.equal(MSG_TYPE.REQUEST_SESSION_REVOCATIONS);
      expect(MSG_TYPE.REQUEST_SESSION_REVOCATIONS).to.equal(0x24);
      const decoded = decodeSignedSyncRequest(buf);
      expect(decoded.type).to.equal(MSG_TYPE.REQUEST_SESSION_REVOCATIONS);
      expect(decoded.sinceTimestamp).to.equal(1777626000000);
    });

    it('should encode and decode REQUEST_APP_INSTRUCTIONS', () => {
      const buf = encodeRequestAppInstructions(1777626000000, testRequestTs, testPubkey, testSig);
      expect(buf[0]).to.equal(MSG_TYPE.REQUEST_APP_INSTRUCTIONS);
      expect(MSG_TYPE.REQUEST_APP_INSTRUCTIONS).to.equal(0x25);
      const decoded = decodeSignedSyncRequest(buf);
      expect(decoded.type).to.equal(MSG_TYPE.REQUEST_APP_INSTRUCTIONS);
      expect(decoded.sinceTimestamp).to.equal(1777626000000);
    });

    it('should return null for too-short buffer', () => {
      const buf = Buffer.from([0x20, 0x00]);
      expect(decodeSignedSyncRequest(buf)).to.equal(null);
    });

    it('should handle short buffer in decodeSyncTimestamp', () => {
      const buf = Buffer.from([0x20]);
      expect(decodeSyncTimestamp(buf)).to.equal(0);
    });

    it('should roundtrip large timestamps', () => {
      const ts = Date.now();
      const buf = encodeRequestAppRunning(ts, testRequestTs, testPubkey, testSig);
      const decoded = decodeSignedSyncRequest(buf);
      expect(decoded.sinceTimestamp).to.equal(ts);
      expect(decoded.requestTimestamp).to.equal(testRequestTs);
    });

    it('should build signature message consistently', () => {
      const msg = buildSyncSignatureMessage(0x21, 1000, 2000);
      expect(msg).to.equal('3310002000');
    });
  });

  describe('link frames', () => {
    const signed = (data, keyBytes = 33) => ({
      version: 1,
      timestamp: 1793820000000,
      pubKey: '02'.repeat(keyBytes),
      signature: Buffer.alloc(65, 7).toString('base64'),
      data,
    });
    const nonce = { type: 'fluxlinknonce', version: 1, nonce: 'ab'.repeat(32) };
    const confirm = { type: 'fluxlinkconfirm', version: 1, mac: 'cd'.repeat(32) };
    const noConfirm = {
      type: 'fluxlinkconfirm', version: 1, mac: null, nonce: 'ef'.repeat(32),
    };

    [['a nonce', nonce], ['a confirm', confirm], ['a confirm with no MAC', noConfirm]].forEach(([name, data]) => {
      it(`decodes ${name} to the broadcast that was signed, key order included`, () => {
        const decoded = decodeLinkFrame(encodeLinkFrame(signed(data)));

        expect(decoded).to.deep.equal(signed(data));
        expect(JSON.stringify(decoded.data)).to.equal(JSON.stringify(data));
      });
    });

    it('fits the longest key and signature in the size it allows', () => {
      const buf = encodeLinkFrame(signed(nonce, 65));

      expect(buf.length).to.equal(LINK_FRAME_MAX_BYTES);
      expect(decodeLinkFrame(buf)).to.not.equal(null);
    });

    it('marks each form as a link frame, and no other message', () => {
      [nonce, confirm, noConfirm].forEach((data) => expect(isLinkFrame(encodeLinkFrame(signed(data)))).to.equal(true));
      expect(isLinkFrame(encodeHashPresent('ab'.repeat(20)))).to.equal(false);
    });

    it('decodes nothing over the size it allows', () => {
      expect(decodeLinkFrame(Buffer.concat([encodeLinkFrame(signed(nonce, 65)), Buffer.alloc(1)]))).to.equal(null);
    });

    it('decodes nothing with bytes left over or missing', () => {
      const buf = encodeLinkFrame(signed(nonce));

      expect(decodeLinkFrame(Buffer.concat([buf, Buffer.alloc(1)]))).to.equal(null);
      expect(decodeLinkFrame(buf.subarray(0, buf.length - 1))).to.equal(null);
      expect(decodeLinkFrame(buf.subarray(0, 10))).to.equal(null);
    });

    it('decodes nothing with an empty key or signature', () => {
      const noKey = Buffer.concat([encodeLinkFrame(signed(nonce)).subarray(0, 41), Buffer.from([0, 1, 7])]);
      const noSig = Buffer.concat([encodeLinkFrame(signed(nonce)).subarray(0, 41), Buffer.from([1, 2, 0])]);

      expect(decodeLinkFrame(noKey)).to.equal(null);
      expect(decodeLinkFrame(noSig)).to.equal(null);
    });

    describe('version 2', () => {
      const signedV2 = (data) => ({
        version: 2,
        timestamp: 1793820000000,
        from: `${'a1'.repeat(32)}:4294967295`,
        cert: Buffer.alloc(69, 3).toString('base64'),
        signature: Buffer.alloc(65, 7).toString('base64'),
        data,
      });

      [['a nonce', nonce], ['a confirm', confirm], ['a confirm with no MAC', noConfirm]].forEach(([name, data]) => {
        it(`decodes ${name} to the broadcast that was signed, key order included`, () => {
          const decoded = decodeLinkFrame(encodeLinkFrame(signedV2(data)));

          expect(decoded).to.deep.equal(signedV2(data));
          expect(JSON.stringify(decoded.data)).to.equal(JSON.stringify(data));
        });
      });

      it('is a link frame of its own types, distinct from version 1\'s', () => {
        [nonce, confirm, noConfirm].forEach((data) => {
          const v2 = encodeLinkFrame(signedV2(data));
          expect(isLinkFrame(v2)).to.equal(true);
          expect(v2[0]).to.not.equal(encodeLinkFrame(signed(data))[0]);
        });
      });

      it('decodes nothing with bytes left over or missing', () => {
        const buf = encodeLinkFrame(signedV2(nonce));

        expect(decodeLinkFrame(Buffer.concat([buf, Buffer.alloc(1)]))).to.equal(null);
        expect(decodeLinkFrame(buf.subarray(0, buf.length - 1))).to.equal(null);
      });

      it('refuses to encode without a collateral, a 69-byte certificate and a 65-byte signature', () => {
        expect(() => encodeLinkFrame({ ...signedV2(nonce), from: 'not a collateral' })).to.throw();
        expect(() => encodeLinkFrame({ ...signedV2(nonce), cert: Buffer.alloc(68).toString('base64') })).to.throw();
        expect(() => encodeLinkFrame({ ...signedV2(nonce), signature: Buffer.alloc(64).toString('base64') })).to.throw();
      });
    });

    it('refuses to encode a value that is not 32 bytes of hex', () => {
      expect(() => encodeLinkFrame(signed({ type: 'fluxlinknonce', version: 1, nonce: 'ab' }))).to.throw();
      expect(() => encodeLinkFrame(signed({ type: 'fluxlinknonce', version: 1, nonce: null }))).to.throw();
    });
  });
});
