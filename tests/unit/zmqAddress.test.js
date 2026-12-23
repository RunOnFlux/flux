const { expect } = require('chai');
const zmq = require('zeromq');

const { subscriberAddress } = require('../../ZelBack/src/services/utils/zmqAddress');

describe('zmqAddress tests', () => {
  const HOST = '127.0.0.1';

  [
    ['tcp://127.0.0.1:16123', 'tcp://127.0.0.1:16123'],
    [' tcp://127.0.0.1:16123 ', 'tcp://127.0.0.1:16123'],
    ['tcp://localhost:28332', 'tcp://localhost:28332'],
    ['tcp://[::1]:16123', 'tcp://[::1]:16123'],
    ['ipc:///tmp/fluxd.block', 'ipc:///tmp/fluxd.block'],
    ['tcp://*:16123', 'tcp://127.0.0.1:16123'],
    ['tcp://0.0.0.0:16123', 'tcp://127.0.0.1:16123'],
    ['tcp://[::]:16123', 'tcp://127.0.0.1:16123'],
  ].forEach(([published, address]) => {
    it(`is ${address} for a publisher on '${published}', and one a socket connects to`, () => {
      expect(subscriberAddress(published, HOST)).to.equal(address);
      const socket = new zmq.Subscriber();
      try {
        expect(() => socket.connect(address)).to.not.throw();
      } finally {
        socket.close();
      }
    });
  });

  [
    'garbage', '', 'tcp://', 'tcp:/127.0.0.1:16123', 'tcp://127.0.0.1', 'tcp://127.0.0.1:', 'tcp://:16123',
    'tcp://127.0.0.1:0', 'tcp://127.0.0.1:65536', 'tcp://127.0.0.1:*', 'tcp://a b:16123', 'http://127.0.0.1:16123',
    'ipc://', '127.0.0.1:16123', undefined, null, 16123,
  ].forEach((published) => {
    it(`is null for ${JSON.stringify(published)}`, () => {
      expect(subscriberAddress(published, HOST)).to.equal(null);
    });
  });
});
