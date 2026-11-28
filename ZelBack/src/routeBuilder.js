const {
  asyncRoute,
  cache,
  limitConcurrent,
  rejectQueryParameters,
  requireInstallErrorsReady,
  requireInstallingLocationsReady,
  requireLocationsReady,
  requireBootSettled,
  requireDatabase,
  requireOwnIdentity,
  requireOwnIdentityHoldingNothingWhenOut,
  requirePolicyReady,
  requireRegistryReady,
  requireUpnpKnown,
} = require('./services/utils/routeGuards');
const { alwaysRespond, isLocal } = require('./middlewares');
const { refuseBannedCaller } = require('./services/appSecurity/clientBans');
const { authenticateFor } = require('./services/sessionGrants/sessionAuth');
const appQueryService = require('./services/appQuery/appQueryService');

// What this node holds - containers, committed components, sending folders - as the
// open /apps/heldcomponents answers it; null while it cannot say.
const heldByThisNode = async () => (await appQueryService.holdingsAccount())?.held ?? null;

/**
 * Registers a route table on an express app or router.
 *
 * A route is data: its method and path, its guards by name, its cache, its
 * limit by name, and its handler as a service module and the name of the
 * function in it. Its cache is a duration, or `{ duration, query, group }` for a
 * route that reads query parameters or keeps its answers in a cache group
 * (routeGuards.cache). Each route is registered as its guards in order, then the
 * session grant check (sessionAuth), then the cache, then the limit, then the
 * handler, so a cached answer is served without taking a place under the limit.
 *
 * The handler is read from its module on every request, so what the module
 * exports at that moment answers. Registration refuses a route whose guard or
 * limit is unknown, whose cache names an option cache does not take, whose
 * module has no such function, or whose `auth` (what it asks of a
 * grant-authenticated caller) is missing or malformed.
 */

const GUARDS = Object.freeze({
  alwaysRespond,
  isLocal,
  refuseBannedCaller,
  rejectQueryParameters,
  requireInstallErrorsReady,
  requireInstallingLocationsReady,
  requireLocationsReady,
  requireBootSettled,
  requireDatabase,
  requireOwnIdentity,
  requireOwnIdentityHoldingNothingWhenOut: requireOwnIdentityHoldingNothingWhenOut(heldByThisNode),
  requirePolicyReady,
  requireRegistryReady,
  requireUpnpKnown,
});

/**
 * Whether a permanent message lookup names no message hash. One that does reads a single message;
 * one that does not reads the whole log, or every message of an owner or an app name.
 * @param {object} req Request
 * @returns {boolean}
 */
function withoutMessageHash(req) {
  return !(req.params.hash || req.query.hash);
}

const LIMITS = Object.freeze({
  // A permanent message lookup without a hash builds its whole answer in memory, so a node builds
  // one at a time.
  permanentMessageQuery: limitConcurrent(1, 'This node is already answering a permanent message query', { limited: withoutMessageHash }),
  // Each message log being served keeps a processor core compressing it for its whole transfer. One
  // caller is served one log at a time, so one caller cannot hold every place.
  permanentMessageLog: limitConcurrent(4, 'This node is already serving as many message logs as it allows', { perCaller: 1 }),
});

/**
 * The name a route is reported by.
 * @param {object} route a route table entry
 * @returns {string}
 */
function routeName(route) {
  return `${String(route.method).toUpperCase()} ${route.path}`;
}

/** The delegation scopes an app route may admit. */
const SCOPES = Object.freeze(['view', 'control', 'files', 'console']);

/**
 * Refuses a route whose `auth` is not a declaration routeBuilder understands.
 * @param {object} route a route table entry
 */
function assertAuth(route) {
  const { auth } = route;
  const valid = auth && typeof auth === 'object'
    && typeof auth.teamApproval === 'boolean'
    && (auth.scope === undefined || SCOPES.includes(auth.scope))
    && (auth.signedUrl === undefined || auth.signedUrl === true)
    && Object.keys(auth).every((key) => ['teamApproval', 'scope', 'signedUrl'].includes(key));
  if (!valid) throw new Error(`route ${routeName(route)} declares no valid auth`);
}

/**
 * The handler a route names, read from its module on each request.
 * @param {object} route a route table entry
 * @returns {function(import('express').Request, import('express').Response): *}
 */
function handlerFor(route) {
  if (!route.module || typeof route.module[route.fn] !== 'function') {
    throw new Error(`route ${routeName(route)} names ${route.fn}, which its module does not export as a function`);
  }
  return function routeHandler(req, res) {
    return route.module[route.fn](req, res);
  };
}

const CACHE_OPTIONS = Object.freeze(['duration', 'query', 'group']);

/**
 * The cache middleware a route declares.
 * @param {object} route a route table entry
 * @returns {Function}
 */
function cacheFor(route) {
  if (typeof route.cache === 'string') return cache(route.cache);
  const { duration, ...options } = route.cache;
  if (typeof duration !== 'string' || !Object.keys(route.cache).every((key) => CACHE_OPTIONS.includes(key))) {
    throw new Error(`route ${routeName(route)} declares a cache other than a duration and its query and group`);
  }
  return cache(duration, options);
}

/**
 * The middleware chain a route registers, in order.
 * @param {object} route a route table entry
 * @returns {Function[]}
 */
function chainFor(route) {
  assertAuth(route);
  const chain = (route.guards || []).map((name) => {
    const guard = GUARDS[name];
    if (!guard) throw new Error(`route ${routeName(route)} names unknown guard ${name}`);
    return guard;
  });
  chain.push(authenticateFor(route));
  if (route.cache) chain.push(cacheFor(route));
  if (route.limit) {
    const limit = LIMITS[route.limit];
    if (!limit) throw new Error(`route ${routeName(route)} names unknown limit ${route.limit}`);
    chain.push(limit);
  }
  chain.push(asyncRoute(handlerFor(route)));
  return chain;
}

/**
 * Registers every route of a table.
 * @param {object} app express app or router
 * @param {object[]} table
 */
function registerRoutes(app, table) {
  table.forEach((route) => {
    app[route.method](route.path, ...chainFor(route));
  });
}

module.exports = {
  GUARDS,
  LIMITS,
  SCOPES,
  chainFor,
  handlerFor,
  registerRoutes,
};
