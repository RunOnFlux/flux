const config = require('config');
const { match } = require('path-to-regexp');
const WebSocketServer = require('ws').Server;
const log = require('./log');
const { selectSubprotocol } = require('./browserSocketMessage');
const { FLUX_VERSION, FLUX_CAPABILITIES } = require('../services/utils/FluxPeerSocket');

class FluxWebsocketServer {
  static defautlErrorHandler = () => { };

  static defaultAdmit = () => null;

  #socketServer = new WebSocketServer({
    noServer: true,
    handleProtocols: selectSubprotocol,
    maxPayload: config.fluxapps.peerFrameMaxBytes,
    perMessageDeflate: {
      zlibDeflateOptions: {
        chunkSize: 1024,
        // No-context-takeover resets the stream after every message, so the
        // window can never carry history between messages and only ever matches
        // within one. Gossip messages are a few KB, so an 8KB window and this
        // hash table compress them to the same bytes a 32KB window does, on a
        // third of the memory - and every peer socket holds a context.
        memLevel: 8,
        level: 9,
      },
      zlibInflateOptions: {
        chunkSize: 10 * 1024,
      },
      clientNoContextTakeover: true,
      serverNoContextTakeover: true,
      // Both stay as the peer's choice. Pinning a number here rejects the
      // handshake outright - with a 400, not a fallback to uncompressed - for
      // any client that offers a smaller window than ours, and browsers reach
      // this server too (/ws/id, /ws/sign, /ws/payment). Peers running this
      // build offer 13 themselves, so negotiation still settles there.
      clientMaxWindowBits: true,
      serverMaxWindowBits: true,
      concurrencyLimit: 2,
      threshold: 128,
    },
  });

  #routes = {};

  #routeMatchers = [];

  constructor(options = {}) {
    this.#routes = options.routes || {};
    this.errorHandler = options.errorHandler || FluxWebsocketServer.defautlErrorHandler;
    this.admit = options.admit || FluxWebsocketServer.defaultAdmit;

    this.#routeMatchers = Object.entries(this.#routes).map((entry) => {
      const [route, handler] = entry;

      try {
        const matcher = match(route, { decode: decodeURIComponent });
        return { route, matcher, handler };
      } catch (error) {
        log.error('ERROR: Failed to create matcher for route:', JSON.stringify(route), 'Error:', error.message);
        throw error;
      }
    });

    // Add our capabilities and clock offset to every WS upgrade response header.
    // Old nodes silently ignore unknown headers.
    this.#socketServer.on('headers', (headers) => {
      headers.push(`X-Flux-Capabilities: ${FLUX_CAPABILITIES.join(',')}`);
      headers.push(`X-Flux-Version: ${FLUX_VERSION}`);
      headers.push(`X-Flux-Uptime: ${Math.floor(process.uptime())}`);
      // Lazy require to avoid circular deps at module load time
      const fluxNetworkHelper = require('../services/fluxNetworkHelper');
      const offsetMs = fluxNetworkHelper.getLocalClockOffsetMs();
      if (offsetMs !== null) {
        headers.push(`X-Flux-Clock-Offset: ${offsetMs}`);
      }
    });

    this.#socketServer.on('connection', (ws, request) => {
      ws.on('error', (err) => this.errorHandler(err));

      const { url } = request;

      const handler = this.matchRoute(url);

      if (handler) handler(ws, request);
    });
  }

  get routeMatchers() {
    return this.#routeMatchers.slice();
  }

  /**
   * The underlying ws server, so a caller can observe what the handshake did.
   * @returns {WebSocketServer}
   */
  get wsServer() {
    return this.#socketServer;
  }

  /**
   * The route a url takes: the first that matches it, or none.
   * @param {string} url
   * @returns {{route: string, handler: function, params: object}|null}
   */
  #routeOf(url) {
    try {
      for (const { route, matcher, handler } of this.#routeMatchers) {
        const matched = matcher(url);
        if (matched) return { route, handler, params: matched.params };
      }
    } catch (error) {
      log.info(`No websocket route for ${url}: ${error.message}`);
    }
    return null;
  }

  matchRoute(url) {
    const matched = this.#routeOf(url);
    if (!matched) return null;
    return (ws, request) => matched.handler(ws, ...Object.values(matched.params), request);
  }

  /**
   * Complete the websocket handshake, unless admission refuses it first.
   *
   * A refusal has to be answered here, with an HTTP status, because a handshake
   * that completes is already a connection: the peer reads our capabilities out
   * of the 101's headers, builds a peer object and can write to it before we
   * have run a single line of our own. Closing afterwards does not undo any of
   * that - it leaves the other side holding something it believes in, and what
   * it wrote into it is gone. Answering the upgrade instead means no socket, no
   * peer, and a dial that fails cleanly and is retried.
   *
   * Admission that has to wait for its answer is given the socket's error listener
   * meanwhile: nothing else holds the socket, and one reset while it waits is let go.
   * @param {import('node:http').IncomingMessage} request
   * @param {import('node:net').Socket} socket
   * @param {Buffer} head
   * @returns {void}
   */
  handleUpgrade(request, socket, head) {
    const verdict = this.admit(request, this.#routeOf(request.url));
    if (typeof verdict?.then !== 'function') {
      this.#settleUpgrade(request, socket, head, verdict);
      return;
    }
    const onError = () => socket.destroy();
    socket.on('error', onError);
    verdict.catch((error) => {
      log.error(`Upgrade of ${request.url} could not be judged: ${error.message}`);
      return { status: 503, message: 'Service Unavailable', reason: 'not-judged' };
    }).then((refusal) => {
      this.#settleUpgrade(request, socket, head, refusal);
      socket.removeListener('error', onError);
    }).catch((error) => {
      log.error(error);
      socket.destroy();
    });
  }

  /**
   * Refuse an upgrade, or hand it to ws.
   * @param {import('node:http').IncomingMessage} request
   * @param {import('node:net').Socket} socket
   * @param {Buffer} head
   * @param {{status: number, message: string, reason: string}|null} refusal
   * @private
   */
  #settleUpgrade(request, socket, head, refusal) {
    if (refusal) {
      const { status, message, reason } = refusal;
      // THIS SOCKET IS OURS NOW. http removes its own error listener before
      // emitting 'upgrade', and ws attaches one as the first thing it does with
      // a socket it is handed. Writing to one with no listener leaves an
      // 'error' with nowhere to go, and node throws those - which reaches the
      // process handler in apiServer and exits the node. The peer resetting
      // between its request and this reply is enough to raise one, and this
      // path only runs while connections are refused, which is a boot.
      socket.on('error', () => socket.destroy());
      // Ended rather than written-then-destroyed. destroy() does not wait for a
      // queued write, so the status the dialler is meant to read can be thrown
      // away with the socket that was carrying it - leaving it a bare reset,
      // which is the nothing this answer exists to replace.
      socket.once('finish', () => socket.destroy());
      socket.end(
        `HTTP/1.1 ${status} ${message}\r\n`
        + 'Connection: close\r\n'
        + `X-Flux-Refusal: ${reason}\r\n`
        + 'Content-Length: 0\r\n'
        + '\r\n',
      );
      return;
    }

    this.#socketServer.handleUpgrade(request, socket, head, (ws) => {
      this.#socketServer.emit('connection', ws, request);
    });
  }
}

module.exports = { FluxWebsocketServer };
