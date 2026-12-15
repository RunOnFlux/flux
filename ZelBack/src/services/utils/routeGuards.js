// Guards that answer a request before it reaches a handler.

const apicache = require('apicache');
const cacheGroups = require('./cacheGroups');

const messageHelper = require('../messageHelper');
const dbHelper = require('../dbHelper');
const networkStateService = require('../networkStateService');
const globalState = require('./globalState');
const TTLCache = require('@isaacs/ttlcache');
const { AsyncLock } = require('./asyncLock');
const { resolveClientIp } = require('./ingressCapture');
const { callerAddress } = require('./apiSocket');
const upnpd = require('../upnpd');
const bootDeadline = require('./bootDeadline');

// What a caller turned away during boot is told to wait. Boot is bounded by its
// one deadline (utils/bootDeadline) rather than by this number, so it is a pacing
// hint and not a deadline: short enough that a dashboard retry feels
// responsive, long enough that a client polling through a slow boot is not
// making a request a second.
const BOOT_RETRY_AFTER_SECONDS = 15;

// What a caller turned away for policy is told to wait. A node reaches the
// published source again on every peer arrival, departure and settled ask, so
// what this paces is a client's polling rather than any interval of ours.
const POLICY_RETRY_AFTER_SECONDS = 30;

// What a caller turned away because the daemon cannot answer is told to wait.
// fluxd loads its block index in about a minute on a node and answers nothing
// useful until it has, so this paces a poll through that minute.
const DAEMON_RETRY_AFTER_SECONDS = 5;

// What a caller turned away because the node is already serving as many of a
// costly read as it allows is told to wait: about one full transfer of the
// permanent message log.
const BUSY_RETRY_AFTER_SECONDS = 10;

// What a caller turned away because flux-upnpd has not yet said whether the node
// maps through UPnP is told to wait: flux-upnpd says it as it starts.
const UPNP_RETRY_AFTER_SECONDS = 15;
// An out-of-service node still removing what it holds: removals take seconds to minutes.
const REMOVAL_RETRY_AFTER_SECONDS = 15;


// The daemon's own RPC error while it is still loading (RPC_IN_WARMUP).
const RPC_IN_WARMUP = -28;

// What the RPC client reports when no daemon is listening on the loopback port,
// the connection to it died, or it stopped answering: the daemon is down or
// restarting, not answering wrongly.
const DAEMON_UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT']);

/**
 * Answer 503 with a Retry-After: this node cannot answer yet, and the caller is
 * better served by being told when to come back than by a request held open.
 * @param {object} res Response
 * @param {string} message Why the node cannot answer
 * @param {number} retryAfterSeconds When to come back
 * @returns {*} the sent response
 */
function serviceUnavailable(res, message, retryAfterSeconds) {
  res.setHeader('Retry-After', String(retryAfterSeconds));
  return res.status(503).json(messageHelper.createErrorMessage(message, 'ServiceUnavailable', 503));
}

/**
 * Refuse a call that would create or destroy a container before boot
 * reconciliation has decided which applications this node is keeping.
 *
 * That decision runs behind daemon readiness, node confirmation and DB sync, so
 * it lands well after the API starts answering. Until it has, a container this
 * node did not know about when it booted is one reconciliation may still remove:
 * it keeps an app whose location record says this node is running it, and a
 * container created moments ago has no such record, because a record is written
 * from the running broadcast an app only makes once it has run.
 *
 * The internal actors already wait for the same gate - the reconciler queues
 * into bootPending rather than actuating, and crash recovery holds off. This is
 * the same rule at the front door.
 *
 * A refusal rather than a wait: boot can run to its deadline, and holding a
 * request open that long serves the caller worse than telling them when
 * to come back.
 * @param {object} req Request
 * @param {object} res Response
 * @param {Function} next Next handler
 * @returns {*} next(), or a 503 carrying a Retry-After
 */
function requireBootSettled(req, res, next) {
  if (globalState.bootContainerStateSettled) return next();
  return serviceUnavailable(res, 'Node is still reconciling its applications after boot', BOOT_RETRY_AFTER_SECONDS);
}

/**
 * Refuse a call whose answer is read from the database before FluxOS has
 * connected to it. The API starts answering as FluxOS starts, and the connection
 * follows moments later; a request in between would read through a client that
 * does not exist yet.
 *
 * Put before a route's cache, as the other readiness guards are: a refusal that
 * reached the cache would be served for the cache's whole life. Not appDatabase,
 * which is about the global app registry being current, a later fact.
 * @param {object} req Request
 * @param {object} res Response
 * @param {Function} next Next handler
 * @returns {*} next(), or a 503 carrying a Retry-After
 */
function requireDatabase(req, res, next) {
  if (dbHelper.databaseConnection()) return next();
  return serviceUnavailable(res, 'Node has not yet connected to its database', BOOT_RETRY_AFTER_SECONDS);
}

/**
 * The routes that need nothing FluxOS starts once it has connected to its
 * database, answered while it connects: the version, and the event bus's routes
 * (fluxEventBus), which 404 in production. Matched with any trailing slash
 * dropped, as the routes themselves are.
 */
const DATABASE_FREE_ROUTES = new Set(['/flux/version', '/flux/eventstream', '/flux/testcounters', '/flux/testcheckpoints']);
const DATABASE_FREE_PREFIXES = ['/flux/teststate/'];

/**
 * requireDatabase ahead of every route but those that read no database, so no
 * request reads through a client that does not exist yet.
 * @param {object} req Request
 * @param {object} res Response
 * @param {Function} next Next handler
 * @returns {*} next(), or a 503 carrying a Retry-After
 */
function requireDatabaseFirst(req, res, next) {
  const path = req.path.replace(/(.)\/+$/, '$1');
  if (DATABASE_FREE_ROUTES.has(path) || DATABASE_FREE_PREFIXES.some((prefix) => path.startsWith(prefix))) return next();
  return requireDatabase(req, res, next);
}

/**
 * Refuse a call that would pull an image before this node has obtained the
 * network's policy.
 *
 * The blocked-repository list is part of the signed bundle, so a node without
 * one cannot establish that an image is not banned. appInstaller refuses the
 * pull for that reason, but a redeploy has already uninstalled by the time it
 * asks - and only a successful install writes the local row back, so the app is
 * gone from this node with nothing to rebuild it.
 *
 * Asked at the front door for the same reason requireBootSettled is: the
 * internal actors already hold to this gate, and a caller is better served by
 * being told to come back than by a node that accepts the work and destroys
 * something on the way to refusing it.
 *
 * NAMED SEPARATELY FROM BOOT. The two are different facts with different
 * remedies - boot settles on its own, policy may need another node - and a
 * caller that cannot tell them apart is the defect this gate exists to answer.
 * @param {object} req Request
 * @param {object} res Response
 * @param {Function} next Next handler
 * @returns {*} next(), or a 503 carrying a Retry-After
 */
function requirePolicyReady(req, res, next) {
  if (globalState.policyReady) return next();
  return serviceUnavailable(res, 'Node has not yet obtained the network policy', POLICY_RETRY_AFTER_SECONDS);
}

/**
 * Refuse an install before this node knows whether it maps through UPnP.
 *
 * Where flux-upnpd maps the node's ports, it says so as it starts; until then
 * an install could neither map its port test nor its ports, and taking the node
 * for one that maps nothing fails the one and skips the other. The internal
 * installs wait for the same answer (upnpd.whenUpnpKnown).
 * @param {object} req Request
 * @param {object} res Response
 * @param {Function} next Next handler
 * @returns {*} next(), or a 503 carrying a Retry-After
 */
function requireUpnpKnown(req, res, next) {
  if (upnpd.upnpKnown()) return next();
  return serviceUnavailable(res, 'Node does not yet know whether it maps its ports through UPnP', UPNP_RETRY_AFTER_SECONDS);
}

/**
 * Refuse a request another node makes of this node until this node knows its
 * collateral, which fluxd names: before that it cannot say whether a request is
 * for it, nor sign as itself. Until boot's deadline (utils/bootDeadline) the node
 * is starting, a 503 whose Retry-After is the time left; after it the node is out
 * of service, a 403, until fluxd names it.
 * @param {object} req Request
 * @param {object} res Response
 * @param {Function} next Next handler
 * @returns {*} next(), a 503 carrying a Retry-After, or a 403
 */
function requireOwnIdentity(req, res, next) {
  const standing = bootDeadline.standing();
  if (standing.state === 'known') return next();
  if (standing.state === 'starting') {
    return serviceUnavailable(res, 'Node is starting and does not know its collateral yet', standing.secondsLeft);
  }
  return res.status(403).json(messageHelper.createErrorMessage(`Node is out of service: ${bootDeadline.OUT_OF_SERVICE}`, 'OutOfService', 403));
}

/**
 * requireOwnIdentity for a route whose callers read the out-of-service 403 as "this
 * node holds nothing": the 403 is answered only once `held` finds nothing, and a 503
 * until then. An out-of-service node removes its apps as it goes out of service,
 * and until that finishes its containers may still run.
 * @param {function(): Promise<Array|null>} held What the node holds; null while it
 *   cannot say. Read at most once a second.
 * @returns {Function} express middleware
 */
function requireOwnIdentityHoldingNothingWhenOut(held) {
  let read = null;
  const holdings = () => {
    if (!read || Date.now() - read.at >= 1000) {
      read = { at: Date.now(), list: Promise.resolve().then(held).catch(() => null) };
    }
    return read.list;
  };
  return async function requireOwnIdentityHolding(req, res, next) {
    if (bootDeadline.standing().state !== 'outOfService') return requireOwnIdentity(req, res, next);
    const list = await holdings();
    if (list === null || list.length) {
      return serviceUnavailable(res, 'Node is out of service and still removing what it holds', REMOVAL_RETRY_AFTER_SECONDS);
    }
    return requireOwnIdentity(req, res, next);
  };
}

/**
 * Refuse a read of the global application registry while this node's registry
 * is not current.
 *
 * The registry is rebuilt from the permanent messages once the boot hash sync
 * completes, and stops being current when this node loses the peers new
 * messages reach it through. Until then a read answers from a registry that is
 * unbuilt or behind, and a caller cannot tell that answer from a network with
 * fewer apps: FDM takes it as the app list and routes to it.
 *
 * Keyed on appDatabase, which the sync orchestrator opens when a rebuild finishes
 * and closes when it degrades. Runs ahead of the cache, so a refusal is never
 * stored and a stored answer is never served while the registry is not current.
 * @param {object} req Request
 * @param {object} res Response
 * @param {Function} next Next handler
 * @returns {*} next(), or a 503 carrying a Retry-After
 */
function requireRegistryReady(req, res, next) {
  if (globalState.appDatabase.ready) return next();
  return serviceUnavailable(res, 'Node application registry is not current', BOOT_RETRY_AFTER_SECONDS);
}

/**
 * Refuse a call that needs the deterministic node list before this node has it.
 *
 * Identifying a Flux node caller reads the list, and its accessors wait for it to
 * arrive. A peer asks on its own monitor pass and reads a request held open past its
 * timeout as this node being gone, so it is told now that this node is starting.
 * @param {object} req Request
 * @param {object} res Response
 * @param {Function} next Next handler
 * @returns {*} next(), or a 503 carrying a Retry-After
 */
function requireNetworkState(req, res, next) {
  if (networkStateService.isReady()) return next();
  return serviceUnavailable(res, 'Network state is not ready', BOOT_RETRY_AFTER_SECONDS);
}

/**
 * A guard refusing a read of one app-state stream before this node holds all of it.
 *
 * Where applications run, install or failed is what other nodes have announced
 * to this one. After a restart the store holds whatever outlived the outage
 * until the stream is synced or heard for its lifetime, and an answer drawn
 * from it reads the same as one from a node that knows.
 * @param {string} stream utils/syncStreams name
 * @param {string} refusal The 503's message
 * @returns {function(object, object, Function): *} next(), or a 503 carrying a Retry-After
 */
function requireSyncStream(stream, refusal) {
  return function requireSyncStreamComplete(req, res, next) {
    if (globalState.isSyncStreamComplete(stream)) return next();
    return serviceUnavailable(res, refusal, BOOT_RETRY_AFTER_SECONDS);
  };
}

const requireLocationsReady = requireSyncStream('apprunning', 'Node has not yet synchronised application locations');
const requireInstallingLocationsReady = requireSyncStream('appinstalling', 'Node has not yet synchronised application installing locations');
const requireInstallErrorsReady = requireSyncStream('apperrors', 'Node has not yet synchronised application install errors');
const requireInstructionsReady = requireSyncStream('appinstructions', 'Node has not yet synchronised application instructions');

/**
 * Whether `error` says the daemon cannot answer yet: it is still loading
 * (RPC_IN_WARMUP) or nothing is listening. That is a state the node passes
 * through at every daemon start, not a fault.
 * @param {Error|object} error What the daemon RPC client raised; `code` is the
 *   daemon's RPC error code, or the connection error's
 * @returns {boolean}
 */
function isDaemonUnavailable(error) {
  const code = error && error.code;
  return code === RPC_IN_WARMUP || DAEMON_UNREACHABLE_CODES.has(code);
}

/**
 * Answer 503 when `error` says the daemon cannot answer yet. A handler that asks
 * the daemon for a verdict - the node's tier - has none to give in that state,
 * so the caller is told to come back rather than handed the daemon's error as
 * the answer. Any other error is the handler's to report.
 * @param {object} res Response
 * @param {Error|object} error What the daemon RPC client raised
 * @returns {boolean} whether the response was sent
 */
function answerDaemonUnavailable(res, error) {
  if (!isDaemonUnavailable(error)) return false;
  serviceUnavailable(res, error.message, DAEMON_RETRY_AFTER_SECONDS);
  return true;
}

/**
 * Answers 400 to a request whose query string names a parameter the endpoint does
 * not read, names one twice, or gives one no value.
 *
 * What passes is a request the cache files under one key (requestAsRead) and the
 * handler reads as it is written: a parameter it does not read would be a key of its
 * own for an answer that ignores it, and an empty value one whose meaning each
 * handler would decide for itself.
 *
 * A query that is not percent-encoded UTF-8 is refused too: it has no one reading,
 * and the cache's key and the handler's req.query would each read it their own way.
 *
 * Decided on the RAW url, not on req.query, because parsing does not preserve it:
 * express resolves '?=1' to an empty query object. A trailing '?' with nothing after
 * it carries no parameter and is allowed.
 * @param {object} req Request
 * @param {object} res Response
 * @param {string[]} accepted The query parameters the endpoint reads.
 * @returns {boolean} Whether the request was refused.
 */
function refusedQuery(req, res, accepted) {
  const url = req.originalUrl ?? req.url ?? '';
  const queryStart = url.indexOf('?');
  if (queryStart === -1 || queryStart === url.length - 1) return false;
  const parts = url.slice(queryStart + 1).split('&');
  const refuse = (message) => {
    res.status(400).json(messageHelper.createErrorMessage(message, 'BadRequest', 400));
    return true;
  };
  const decodes = (part) => {
    try {
      decodeURIComponent(part.replace(/\+/g, ' '));
      return true;
    } catch {
      return false;
    }
  };
  if (!parts.every(decodes)) return refuse('The query string is not percent-encoded UTF-8');
  // one [name, value] per '&'-separated part, an empty part naming '': URLSearchParams drops those
  const given = parts.map((part) => new URLSearchParams(part).entries().next().value ?? ['', '']);
  const named = given.map(([name]) => name);
  if (!named.every((name, at) => accepted.includes(name) && named.indexOf(name) === at)) {
    return refuse(accepted.length
      ? `This endpoint takes only the query parameters ${accepted.join(', ')}, each once`
      : 'This endpoint takes no query parameters');
  }
  const empty = given.find(([, value]) => value === '');
  if (empty) return refuse(`The query parameter ${empty[0]} is given no value`);
  return false;
}

/**
 * Refuse a query string on an endpoint that reads none (refusedQuery).
 * @param {object} req Request
 * @param {object} res Response
 * @param {Function} next Next handler
 * @returns {*} next(), or a 400
 */
function rejectQueryParameters(req, res, next) {
  if (refusedQuery(req, res, [])) return undefined;
  return next();
}

/**
 * Every request.
 * @returns {boolean} true
 */
function everyRequest() {
  return true;
}

/**
 * Admit at most `maxConcurrent` of the requests `limited` selects at once, and
 * at most `perCaller` of them from one caller address, and answer any more 503
 * with a Retry-After rather than holding them open: a request kept waiting
 * would hold its connection behind someone else's long read. A request holds
 * its place until its response closes, whether it finished or the client went.
 *
 * Behind a cache, an answer the cache gives never reaches this, so only the
 * requests that do the work count against the limit.
 * @param {number} maxConcurrent
 * @param {string} busyMessage what a caller turned away is told
 * @param {object} [options]
 * @param {(req: object) => boolean} [options.limited] which requests count
 *   against the limit; the rest pass straight through
 * @param {number} [options.perCaller] the places one caller address may hold
 *   at once, the address read as resolveClientIp reads it
 * @returns {Function} express middleware
 */
function limitConcurrent(maxConcurrent, busyMessage, { limited = everyRequest, perCaller = maxConcurrent } = {}) {
  const places = new AsyncLock(maxConcurrent);
  const placesByCaller = new Map();

  // Named for what the route table shows: routeWiring.test.js finds the limit in
  // a chain by this name.
  return function limitConcurrent(req, res, next) {
    if (!limited(req)) return next();
    if (places.activeCount >= maxConcurrent) {
      return serviceUnavailable(res, busyMessage, BUSY_RETRY_AFTER_SECONDS);
    }
    const { ip: caller } = resolveClientIp(callerAddress(req), req.headers);
    const callerHolds = placesByCaller.get(caller) || 0;
    if (callerHolds >= perCaller) {
      return serviceUnavailable(res, `${busyMessage} for one caller`, BUSY_RETRY_AFTER_SECONDS);
    }
    places.register();
    placesByCaller.set(caller, callerHolds + 1);
    res.once('close', function releasePlace() {
      places.disable();
      const left = placesByCaller.get(caller) - 1;
      if (left > 0) placesByCaller.set(caller, left);
      else placesByCaller.delete(caller);
    });
    return next();
  };
}

// The callers a rate limit remembers at once. Past it, the caller whose window
// ends soonest is forgotten first.
const RATE_LIMIT_CALLERS = 10000;

/**
 * Admit at most `limit` of a route's requests from one caller address in each
 * window of `windowMs`, the address read as resolveClientIp reads it, and answer
 * any more 429 with a Retry-After for what is left of that caller's window. A
 * caller's window starts at its first request.
 * @param {number} limit
 * @param {number} windowMs
 * @param {string} message what a caller turned away is told
 * @returns {Function} express middleware
 */
function limitRate(limit, windowMs, message) {
  const counts = new TTLCache({ max: RATE_LIMIT_CALLERS, ttl: windowMs });

  // Named for what the route table shows, as limitConcurrent is.
  return function limitRate(req, res, next) {
    const { ip: caller } = resolveClientIp(callerAddress(req), req.headers);
    const count = counts.get(caller) ?? 0;
    if (count >= limit) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(counts.getRemainingTTL(caller) / 1000))));
      return res.status(429).json(messageHelper.createErrorMessage(message, 'TooManyRequests', 429));
    }
    counts.set(caller, count + 1, { noUpdateTTL: count > 0 });
    return next();
  };
}

/**
 * Hand a route handler's promise to express.
 *
 * Registering `(req, res) => handler(req, res)` drops it, so a rejection is
 * unhandled: node raises it to the uncaughtException handler in apiServer,
 * which exits the process. The caller gets no response at all, and the node
 * restarts - once per request. Routed through here a rejection reaches
 * express's error handler and answers 500, which is what a caller can act on
 * and what leaves the node serving everyone else.
 * @param {Function} handler Route handler taking (req, res)
 * @returns {Function} express handler
 */
function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res)).catch(next);
}

// A cached response is served to everyone who asks next, so the store must hold
// only answers this node would give again. Express's own failures are kept out
// by status: an allowlist rather than a blocklist, so a status nobody predicted
// is excluded rather than stored until someone notices, and a route that ever
// wants a 201 or a redirect cached names it here deliberately.
apicache.options({ statusCodes: { include: [200], exclude: [] } });

/**
 * Whether the answer just given is one worth remembering.
 *
 * apicache evaluates this when the response ends - and on a hit, before the
 * handler runs, where nothing has been recorded and the stored answer is served.
 * @param {object} _req Request, unused
 * @param {object} res Response
 * @returns {boolean} false if the handler reported a failure
 */
function answeredWithoutFailure(_req, res) {
  return res.locals.payloadStatus !== 'error';
}

/**
 * The request as the route reads it, whatever way it was spelt: the route's own path with the
 * values given for its parameters, then the query parameters it reads that were given, by name.
 * Express matches a path in any case and with or without a trailing slash, so each of those
 * spellings is one request.
 * @param {object} req Request, matched to its route
 * @param {string[]} query the query parameters the endpoint reads
 * @returns {string}
 */
function requestAsRead(req, query) {
  const routePath = req.route.path.replace(/\/:([A-Za-z]+)\??/g, (segment, name) => (
    req.params[name] === undefined ? '' : `/${encodeURIComponent(req.params[name])}`));
  const url = req.originalUrl ?? req.url ?? '';
  const given = new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '');
  const read = query.filter((name) => given.has(name)).sort()
    .map((name) => `${encodeURIComponent(name)}=${encodeURIComponent(given.get(name))}`);
  return `${req.baseUrl}${routePath}${read.length ? `?${read.join('&')}` : ''}`;
}

/**
 * apicache's middleware, refusing to remember an answer that reported a failure.
 *
 * The status rule above cannot see these. A handler in this tree reports an
 * error by answering 200 and putting `status: 'error'` in the body, so as far as
 * express and apicache are concerned it succeeded. /benchmark/getstoredbenchmark
 * is what that costs: it answers "No stored benchmark data available" for as
 * long as a booting node has not benchmarked yet, and it caches for an hour, so
 * the node goes on saying it for an hour after the benchmark has landed.
 *
 * The payload is recorded as the handler answers it, because that is the only
 * point at which it exists - by the time apicache asks, the body is a buffer it
 * is accumulating.
 *
 * Refusing failures rather than admitting successes, which is the opposite of
 * the status rule and deliberate: a cached route may answer a payload this node
 * did not build - the syncthing routes proxy syncthing's own - and those carry
 * no status field at all, so an allowlist would stop caching them.
 *
 * A caller cannot skip the cache: apicache serves any request carrying
 * x-apicache-bypass or x-apicache-force-fetch from the handler, so both are
 * removed before it looks, and a query string naming a parameter the endpoint
 * does not read is refused (refusedQuery).
 * @param {string} duration apicache duration, e.g. '30 seconds'
 * @param {object} [options]
 * @param {string[]} [options.query] the query parameters the endpoint reads; none when omitted
 * @param {string} [options.group] the group the answers are kept in (cacheGroups): each is
 *   filed under the group's version when its request started, so one read before a change to
 *   what the group is drawn from is never served after it
 * @returns {Function} express middleware
 */
function cache(duration, { query = [], group } = {}) {
  const remember = apicache.middleware(duration, answeredWithoutFailure, group
    ? { appendKey: () => `${group}@${cacheGroups.version(group)}` }
    : undefined);

  // Named for what the route table shows: routeWiring.test.js finds the store in
  // a chain by this name when it checks that a guard runs ahead of it.
  return function cache(req, res, next) {
    if (refusedQuery(req, res, query)) return undefined;
    delete req.headers['x-apicache-bypass'];
    delete req.headers['x-apicache-force-fetch'];
    if (group) req.apicacheGroup = group;
    const { json } = res;
    res.json = function recordThenAnswer(payload) {
      res.locals.payloadStatus = (payload && typeof payload === 'object') ? payload.status : undefined;
      return json.call(this, payload);
    };
    // apicache keys an answer on originalUrl: it is given the request with the URL as the route
    // reads it, so every spelling of one request shares one answer.
    return remember(Object.create(req, { originalUrl: { value: requestAsRead(req, query) } }), res, next);
  };
}

module.exports = {
  answerDaemonUnavailable,
  asyncRoute,
  cache,
  isDaemonUnavailable,
  limitConcurrent,
  limitRate,
  rejectQueryParameters,
  requireBootSettled,
  requireDatabase,
  requireDatabaseFirst,
  requireInstallErrorsReady,
  requireInstallingLocationsReady,
  requireLocationsReady,
  requireInstructionsReady,
  requireNetworkState,
  requireOwnIdentity,
  requireOwnIdentityHoldingNothingWhenOut,
  requirePolicyReady,
  requireRegistryReady,
  requireUpnpKnown,
};
