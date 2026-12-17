const log = require('../log');

async function debugHandler(socket) {
  const { handshake: { query, address } } = socket;

  // The socket server has admitted the flux team to this namespace
  // (socketEventTable), by the zelidauth in the query's authDetails.
  const { roomName } = query;

  if (!roomName) {
    socket.emit('error', 'Unauthorized');
    log.info('Disconnecting GUI socket with missing details');
    socket.disconnect();
    return;
  }

  log.info(`New connection from: ${address}`);
  log.info(`Joining socket to room: ${roomName}`);

  socket.on('disconnect', () => log.info(`bye: ${address}`));
  socket.on('error', (err) => log.info(`socket err: ${err}`));

  socket.join(roomName);
}

module.exports = debugHandler;
