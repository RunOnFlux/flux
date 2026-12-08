const config = require('config');
const axios = require('axios');
const { contentDigest } = require('@runonflux/flux-spec');
const { buildNodeReport } = require('@runonflux/flux-spec-crypto');
const log = require('../lib/log');
const apiSocket = require('./utils/apiSocket');
const fluxNetworkHelper = require('./fluxNetworkHelper');
const generalService = require('./generalService');
const verificationHelper = require('./verificationHelper');
const { getFluxMessageSignature } = require('./utils/fluxBroadcastHelper');
const { Privilege, authOf } = require('./utils/privileges');
const { isSessionCaller, callerFluxId } = require('./sessionGrants/sessionCaller');

/**
 * Audit events, reported by this node to the audit service (config.analytics.url).
 *
 * Each event names the Flux ID that made the call, as this node verified it: a
 * grant's caller, or a zelidauth login whose signature checks out. Batches go out
 * signed with this node's key under a flux-node-report line naming its collateral,
 * so the audit service records which node reported them. No caller's credential
 * leaves this node.
 */

let eventBuffer = [];
let isFlushing = false;
let consecutiveFailures = 0;
let lastFailureTime = 0;
let cachedNodeSocketAddress = null;
let ownOutpoint = null;
let flushTimer = null;
let analyticsUrlCached = '';
let initialized = false;

const MAX_BUFFER_SIZE = 5000;
const FLUSH_TIMEOUT = 5000;
const FLUSH_THRESHOLD = 15;
const BATCH_SIZE = 100;
const REQUEST_TIMEOUT = 10000;
const MAX_BACKOFF = 300000; // 5 minutes
const NODE_IP_REFRESH_INTERVAL = 600000; // 10 minutes

/**
 * Refresh cached node IP address.
 */
async function refreshNodeIp() {
  try {
    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
    if (localSocketAddr) {
      cachedNodeSocketAddress = localSocketAddr;
    }
  } catch (error) {
    log.warn(`Analytics: failed to get node IP: ${error.message}`);
  }
}

/**
 * This node's collateral outpoint, `txid:vout` in lowercase, or null while the
 * daemon cannot say. Held once known: it does not change while FluxOS runs.
 * @returns {Promise<string|null>}
 */
async function nodeOutpoint() {
  if (ownOutpoint) return ownOutpoint;
  try {
    const { txhash, txindex } = await generalService.obtainNodeCollateralInformation();
    ownOutpoint = `${txhash.toLowerCase()}:${txindex}`;
  } catch (error) {
    log.warn(`Analytics: this node's collateral is unknown: ${error.message}`);
  }
  return ownOutpoint;
}

/**
 * The Flux ID a credential proves, or null: a grant's caller, or the Flux ID of a
 * zelidauth login whose signature this node verifies.
 * @param {object|string|null} auth - authOf(req)
 * @returns {Promise<string|null>}
 */
async function verifiedFluxId(auth) {
  if (!auth) return null;
  if (isSessionCaller(auth)) return auth.fluxid;
  if (typeof auth !== 'string') return null;
  if (await verificationHelper.verifyPrivilege(Privilege.USER, auth) !== true) return null;
  return callerFluxId(auth);
}

/**
 * Add an event to the buffer.
 * @param {object} event - Event data, naming its caller in `zelid`
 */
function addEvent(event) {
  if (eventBuffer.length >= MAX_BUFFER_SIZE) {
    // Drop the oldest 20%: fresh events are worth more than old ones
    const dropped = Math.ceil(eventBuffer.length * 0.2);
    eventBuffer.splice(0, dropped);
    log.warn(`Analytics: buffer full, dropped ${dropped} oldest events`);
  }

  eventBuffer.push(event);

  if (eventBuffer.length >= FLUSH_THRESHOLD && !isFlushing) {
    clearTimeout(flushTimer);
    flushTimer = null;
    flushEvents();
  } else if (!flushTimer && !isFlushing) {
    flushTimer = setTimeout(flushEvents, FLUSH_TIMEOUT);
  }
}

/**
 * Send one batch, signed as this node.
 * @param {object[]} events
 * @param {string} outpoint
 * @returns {Promise<void>} rejects when the batch should be sent again
 */
async function sendBatch(events, outpoint) {
  const body = JSON.stringify({ events });
  const line = buildNodeReport({
    network: config.network, node: outpoint, digest: contentDigest(new TextEncoder().encode(body)),
  });
  const signature = await getFluxMessageSignature(line);
  if (!signature) throw new Error('this node cannot sign as itself');
  await axios.post(`${analyticsUrlCached}/api/v1/events`, body, {
    headers: {
      'content-type': 'application/json',
      'flux-node-report': line,
      'flux-node-report-sig': signature,
    },
    timeout: REQUEST_TIMEOUT,
  });
}

/**
 * Flush buffered events to the analytics server, in signed batches.
 */
async function flushEvents() {
  clearTimeout(flushTimer);
  flushTimer = null;

  if (!analyticsUrlCached || isFlushing || eventBuffer.length === 0) return;

  // Exponential backoff check — schedule retry at backoff expiry
  if (consecutiveFailures > 0) {
    const backoffMs = Math.min(FLUSH_TIMEOUT * (2 ** consecutiveFailures), MAX_BACKOFF);
    const elapsed = Date.now() - lastFailureTime;
    if (elapsed < backoffMs) {
      flushTimer = setTimeout(flushEvents, backoffMs - elapsed);
      return;
    }
  }

  isFlushing = true;

  // Atomic swap — new events during flush go to a fresh buffer
  const snapshot = eventBuffer;
  eventBuffer = [];

  let anyFailed = false;

  try {
    const outpoint = await nodeOutpoint();
    if (!outpoint) {
      // Not yet known: keep the events for the next flush
      eventBuffer = [...snapshot, ...eventBuffer].slice(-MAX_BUFFER_SIZE);
      anyFailed = true;
      return;
    }

    log.info(`Analytics: flushing ${snapshot.length} events`);

    const sends = [];
    for (let i = 0; i < snapshot.length; i += BATCH_SIZE) {
      const batch = snapshot.slice(i, i + BATCH_SIZE);
      sends.push(sendBatch(batch, outpoint).catch((error) => {
        const status = error.response?.status;
        if (status && status >= 400 && status < 500 && status !== 429) {
          // 4xx — bad request, retrying won't help, drop batch
          log.warn(`Analytics: dropping ${batch.length} events (${status} response)`);
          return;
        }
        // 5xx, 429, network error or no signature — re-merge for retry if space available
        log.warn(`Analytics: flush failed for ${batch.length} events: ${error.message}`);
        anyFailed = true;
        const available = MAX_BUFFER_SIZE - eventBuffer.length;
        if (available > 0) {
          // Keep newest events from failed batch if only partial space
          const remerge = batch.length <= available ? batch : batch.slice(-available);
          eventBuffer = [...remerge, ...eventBuffer];
        }
      }));
    }

    await Promise.allSettled(sends);
  } finally {
    if (anyFailed) {
      consecutiveFailures++;
      lastFailureTime = Date.now();
      const backoffMs = Math.min(FLUSH_TIMEOUT * (2 ** consecutiveFailures), MAX_BACKOFF);
      log.warn(`Analytics: ${consecutiveFailures} consecutive failures, next retry in ${Math.round(backoffMs / 1000)}s`);
    } else {
      if (consecutiveFailures > 0) {
        log.info('Analytics: flush recovered after failures');
      }
      consecutiveFailures = 0;
    }
    isFlushing = false;
    // Schedule flush for events that arrived during flush or were re-merged
    if (eventBuffer.length > 0 && !flushTimer) {
      flushTimer = setTimeout(flushEvents, FLUSH_TIMEOUT);
    }
  }
}

/**
 * Express middleware that captures request/response metadata for analytics.
 * Non-blocking — calls next() immediately, records on res 'finish' an event for a
 * request whose caller this node verifies.
 */
function analyticsMiddleware(req, res, next) {
  if (!analyticsUrlCached) {
    next();
    return;
  }

  if (!authOf(req)) {
    next();
    return;
  }

  const startTime = Date.now();

  res.once('finish', async () => {
    try {
      const zelid = await verifiedFluxId(authOf(req));
      if (!zelid) return;

      const clientIp = (apiSocket.socketPath() ? null : req.headers['x-forwarded-for']?.split(',')[0]?.trim()) || apiSocket.callerAddress(req);

      const event = {
        zelid,
        apiEndpoint: req.originalUrl || req.url,
        httpMethod: req.method,
        responseCode: res.statusCode,
        responseStatus: res.statusCode < 400 ? 'success' : 'error',
        responseTimeMs: Date.now() - startTime,
        nodeIp: cachedNodeSocketAddress,
        ipAddress: clientIp,
        timestamp: new Date().toISOString(),
      };

      // For POST endpoints, extract appname from the body its route parsed
      if (req.body) {
        const name = req.body.appname
          || (req.body.appSpecification && typeof req.body.appSpecification === 'object' && req.body.appSpecification.name)
          || null;
        if (name && typeof name === 'string') {
          event.appName = name.toLowerCase();
        }
      }

      addEvent(event);
    } catch (error) {
      log.warn(`Analytics middleware error: ${error.message}`);
    }
  });

  next();
}

/**
 * Track terminal session open/close events.
 * @param {string|null} zelid - the Flux ID the socket server admitted to the terminal
 * @param {string} appName - Application name
 * @param {string} action - 'open' or 'close'
 * @param {string} [ipAddress] - Client IP address
 * @param {string} [component] - Component name for multi-component apps
 */
function trackTerminalSession(zelid, appName, action, ipAddress, component) {
  if (!analyticsUrlCached || !zelid) return;

  const terminalTarget = component ? `${component}_${appName}` : appName;
  const event = {
    zelid,
    apiEndpoint: `/terminal/${action}/${terminalTarget}`,
    httpMethod: 'WS',
    responseCode: 200,
    responseStatus: 'success',
    responseTimeMs: 0,
    nodeIp: cachedNodeSocketAddress,
    ipAddress: ipAddress || null,
    timestamp: new Date().toISOString(),
  };

  addEvent(event);
}

/**
 * Initialize analytics — cache config and node IP.
 * Call once at server startup.
 */
function startFlushTimer() {
  // Guard against multiple calls (FluxServer creates HTTP + HTTPS instances)
  if (initialized) return;
  initialized = true;

  try {
    analyticsUrlCached = config.analytics.url || '';
  } catch {
    analyticsUrlCached = '';
  }

  if (!analyticsUrlCached) {
    log.info('Analytics: disabled (no analytics.url configured)');
    return;
  }

  log.info(`Analytics: enabled, sending events to ${analyticsUrlCached}`);

  // Cache node IP and refresh periodically
  refreshNodeIp();
  setInterval(refreshNodeIp, NODE_IP_REFRESH_INTERVAL);
}

module.exports = {
  analyticsMiddleware,
  flushEvents,
  trackTerminalSession,
  startFlushTimer,
};
