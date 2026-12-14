'use strict';

// Hosts a publisher binds to listen on every interface, which are no host to connect to.
const EVERY_INTERFACE = new Set(['*', '0.0.0.0', '[::]']);
const TCP_ADDRESS = /^tcp:\/\/(\*|\[[0-9a-f:.]+\]|[a-z0-9._-]+):([0-9]{1,5})$/i;
const IPC_ADDRESS = /^ipc:\/\/\/.+$/;

/**
 * The address a subscriber connects to for the address a publisher is set to bind,
 * which is written the same way and may name every interface where a subscriber
 * must name one.
 * @param {string} published The publisher's address: tcp://<host>:<port> or ipc://<path>.
 * @param {string} host Where the publisher's machine is reached, for a publisher on
 *   every interface.
 * @returns {string|null} Null for an address no publisher can be on.
 */
function subscriberAddress(published, host) {
  if (typeof published !== 'string') return null;
  const address = published.trim();
  if (IPC_ADDRESS.test(address)) return address;
  const [, bound, port] = TCP_ADDRESS.exec(address) ?? [];
  if (!bound || Number(port) < 1 || Number(port) > 65535) return null;
  return `tcp://${EVERY_INTERFACE.has(bound) ? host : bound}:${Number(port)}`;
}

module.exports = {
  subscriberAddress,
};
