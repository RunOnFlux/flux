const { Privilege, PUBLIC } = require('../services/utils/privileges');

/**
 * Who may raise each socket.io event, by namespace, enforced by the socket server
 * (socketIoServer) before the handler runs. An event a namespace does not declare is
 * refused.
 *
 * An entry is `{ privilege, app? }`: `privilege` a Privilege member or PUBLIC, and for
 * an app-scoped privilege `app`, the index of the event argument naming the app (a
 * container name is reduced to its app). The caller is the one a grant-authenticated
 * connection proved in its handshake (sessionSockets), else the zelidauth the event
 * carries as its first argument. `connection` is the connection itself, whose caller
 * is the zelidauth in the handshake query's `authDetails`.
 *
 * PUBLIC here is an event that acts only on what this connection was admitted to
 * open: a terminal's input and size, and a log subscription it is giving up.
 */
const SOCKET_EVENTS = Object.freeze({
  applogs: Object.freeze({
    subscribe: Object.freeze({ privilege: Privilege.APP_OWNER_OR_FLUX_TEAM, app: 1 }),
    unsubscribe: Object.freeze({ privilege: PUBLIC }),
  }),
  terminal: Object.freeze({
    // A shell inside an app's container: its owner's, or a console delegate's, never the flux team's.
    exec: Object.freeze({ privilege: Privilege.INSTALLED_APP_OWNER, app: 1 }),
    cmd: Object.freeze({ privilege: PUBLIC }),
    resize: Object.freeze({ privilege: PUBLIC }),
  }),
  debug: Object.freeze({
    connection: Object.freeze({ privilege: Privilege.FLUX_TEAM }),
  }),
});

/**
 * Events socket.io raises on the server side of a socket, which no client sends.
 */
const RESERVED_EVENTS = Object.freeze(['connection', 'disconnect', 'disconnecting', 'error']);

module.exports = { RESERVED_EVENTS, SOCKET_EVENTS };
