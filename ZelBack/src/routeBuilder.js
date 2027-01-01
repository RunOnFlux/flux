const {
  asyncRoute,
  cache,
  limitConcurrent,
  limitRate,
  rejectQueryParameters,
  requireInstallErrorsReady,
  requireInstallingLocationsReady,
  requireInstructionsReady,
  requireLocationsReady,
  requireBootSettled,
  requireDatabase,
  requireNetworkState,
  requireOwnIdentity,
  requireOwnIdentityHoldingNothingWhenOut,
  requirePolicyReady,
  requireRegistryReady,
  requireUpnpKnown,
} = require('./services/utils/routeGuards');
const { alwaysRespond, isLocal } = require('./middlewares');
const { refuseBannedCaller } = require('./services/appSecurity/clientBans');
const { authenticateFor, checkSignedBody } = require('./services/sessionGrants/sessionAuth');
const { bodySteps, noBody } = require('./services/utils/requestBody');
const { NodeForm, identifyNodeFor } = require('./services/nodeRequests/nodeRequest');
const appQueryService = require('./services/appQuery/appQueryService');
const appInstaller = require('./services/appLifecycle/appInstaller');
const { callerFluxId } = require('./services/sessionGrants/sessionCaller');
const verificationHelper = require('./services/verificationHelper');
const messageHelper = require('./services/messageHelper');
const {
  Privilege, APP_SCOPED, PUBLIC, authOf, nodeCallerOf,
} = require('./services/utils/privileges');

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
 * session grant check (sessionAuth), then its authorisation, then its body, then
 * the cache, then the limit, then the handler, so no handler runs for a caller its
 * route does not admit and a cached answer is served without taking a place under
 * the limit.
 *
 * Who is calling is decided from the request's headers before its body is read, so
 * a caller a route does not admit costs it no read. A POST route reads a body up to
 * DEFAULT_BODY_BYTES, a route a Flux node calls up to NODE_BODY_BYTES, and a route
 * that needs another limit declares it in `bodyLimit`; any other route reads none.
 * The body is JSON. A route that also takes form fields declares `form`, for values
 * that are all plain text, and one that takes a multipart upload `upload`; any other
 * refuses them. Where the authorisation
 * needs the body - a Flux node's signature is in it, and a POST may name its app
 * there - the headers decide as much as they can (a POST naming an app is refused
 * a caller who is not signed in) and the authorisation is completed once the body
 * is read.
 *
 * A route's `auth` declares who may call it: `privilege`, one Privilege, a list of
 * them (any admits), or PUBLIC; for an app-scoped privilege, `app` names the field
 * (URL, query or body) that names the app. A route that admits a Flux node names the
 * signed forms it accepts in `nodeForms`, and `nodeHolds` what the node must hold;
 * a public route with `nodeForms` identifies a node caller and refuses nobody. A
 * route that admits a signed-in caller only for a pending app message they sign
 * names the field addressing the message in `signs`. A public route that answers
 * which privilege its caller holds declares `reportsPrivilege`, and the router leaves
 * that privilege on the request as `callerPrivilege`. A
 * route that declares none is refused. The privilege that admitted the caller is
 * left on the request as `admittedAs`.
 *
 * The handler is read from its module on every request, so what the module
 * exports at that moment answers. Registration refuses a route whose guard or
 * limit is unknown, whose cache names an option cache does not take, whose
 * module has no such function, whose body is declared on a route that takes none or
 * as anything but `true`, or whose `auth` (what it asks of a grant-authenticated
 * caller) is missing or malformed.
 */

const GUARDS = Object.freeze({
  alwaysRespond,
  isLocal,
  refuseBannedCaller,
  rejectQueryParameters,
  requireInstallErrorsReady,
  requireInstallingLocationsReady,
  requireInstructionsReady,
  requireLocationsReady,
  requireBootSettled,
  requireDatabase,
  requireNetworkState,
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
  // A revocation any key can sign is stored and sent to every node, so one caller
  // posts a few a minute.
  sessionRevocation: limitRate(5, 60 * 1000, 'This address has posted as many revocations as a node takes in a minute'),
  // Public daemon queries share the daemon's call slots with FluxOS's own work. Holding them to
  // fewer places than there are slots keeps slots free for the node however the public calls.
  publicDaemonQuery: limitConcurrent(3, 'This node is already answering as many daemon queries as it allows', { perCaller: 2 }),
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

const PRIVILEGES = new Set(Object.values(Privilege));

const NODE_FORMS = new Set(Object.values(NodeForm));

/** The largest body of a route that declares no other limit. */
const DEFAULT_BODY_BYTES = 100 * 1024;

/** The largest body a Flux node sends: a list of ports, or a folder's item names. */
const NODE_BODY_BYTES = 1024 * 1024;

/**
 * The most bytes of body a route reads; 0 for a route that takes none.
 * @param {object} route a route table entry
 * @returns {number}
 */
function bodyLimitOf(route) {
  if (route.bodyLimit !== undefined) return route.bodyLimit;
  if (route.method !== 'post') return 0;
  return route.auth.nodeForms ? NODE_BODY_BYTES : DEFAULT_BODY_BYTES;
}

/**
 * The steps that read a route's body.
 * @param {object} route a route table entry
 * @returns {Function[]} express middleware
 */
function bodyFor(route) {
  const { form, upload } = route;
  const limit = bodyLimitOf(route);
  const declared = [form, upload].filter((value) => value !== undefined);
  if (declared.some((value) => value !== true) || (declared.length > 0 && limit === 0)) {
    throw new Error(`route ${routeName(route)} declares a form or an upload other than as true on a route that takes a body`);
  }
  return limit > 0 ? bodySteps({ limit, form, upload }) : [noBody];
}

/**
 * Whether a route's authorisation reads its body. An upload's body is its handler's
 * to stream, so the upload route names its app in the URL and is authorised before
 * its body is looked at.
 * @param {object} route a route table entry
 * @returns {boolean}
 */
function authorisesFromBody(route) {
  return bodyLimitOf(route) > 0 && route.upload !== true
    && (privilegesOf(route.auth).includes(Privilege.FLUX_NODE) || route.auth.app !== undefined);
}

/**
 * The part of a route's authorisation its headers decide, for a route whose
 * authorisation reads its body: a route naming its app in a POST is refused a
 * caller who is not signed in. A route a Flux node calls has its caller in its
 * body, so the headers decide nothing.
 * @param {object} route a route table entry
 * @returns {Function|null} express middleware, or null when the headers decide nothing
 */
function authoriseFromHeadersFor(route) {
  if (privilegesOf(route.auth).includes(Privilege.FLUX_NODE)) return null;
  return async function authoriseFromHeaders(req, res, next) {
    if (await verificationHelper.verifyPrivilege(Privilege.USER, authOf(req)) === true) {
      next();
      return;
    }
    res.json(messageHelper.errUnauthorizedMessage());
  };
}

/**
 * What a Flux node caller must hold, by the name a route declares in `nodeHolds`.
 * Each answers whether the node the request comes from holds what the request names.
 */
const NODE_HOLDINGS = Object.freeze({
  folder: (req) => appQueryService.nodeHoldsFolder(req),
});

/** The privileges a route that reports its caller's privilege asks about, highest first. */
const REPORTED_PRIVILEGES = Object.freeze([Privilege.NODE_OPERATOR, Privilege.FLUX_TEAM, Privilege.USER]);

/**
 * The credential a route that reports its caller's privilege reads: a session grant
 * or a zelidauth header, else a login in the body.
 *
 * The body form (zelid, loginPhrase and signature fields) is how fluxos-frontend and
 * games-website send their login to /id/checkprivilege, and an older node reads it
 * from the body alone. REMOVE the body form once both send the login as a zelidauth
 * header or a grant and the FluxOS version floor is raised past this release; until
 * then a frontend sending only a header would be answered none by an older node and
 * log its user out.
 * @param {import('express').Request} req
 * @returns {object|string|null}
 */
function reportedCredential(req) {
  const fromHeaders = authOf(req);
  if (fromHeaders) return fromHeaders;
  const { zelid, loginPhrase, signature } = req.body || {};
  if (!zelid || !loginPhrase || !signature) return null;
  return JSON.stringify({ zelid, loginPhrase, signature });
}

/**
 * The router step of a route that reports its caller's privilege: the highest of
 * REPORTED_PRIVILEGES the caller holds, or null, as `req.callerPrivilege`.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {Function} next
 */
async function reportPrivilege(req, res, next) {
  const zelidauth = reportedCredential(req);
  req.callerPrivilege = null;
  if (zelidauth) {
    for (const privilege of REPORTED_PRIVILEGES) {
      // eslint-disable-next-line no-await-in-loop
      if (await verificationHelper.verifyPrivilege(privilege, zelidauth) === true) {
        req.callerPrivilege = privilege;
        break;
      }
    }
  }
  next();
}

/**
 * Whether the signed-in caller signs the pending (unpaid) app message the request
 * addresses in `field`: the owner a registration names, or for an update the app's
 * owner (appInstaller.pendingMessageSignerOf).
 * @param {import('express').Request} req
 * @param {string} field
 * @returns {Promise<boolean>}
 */
async function signsPendingMessage(req, field) {
  const signer = await appInstaller.pendingMessageSignerOf(req.params?.[field] || req.query?.[field]);
  return Boolean(signer) && callerFluxId(authOf(req)) === signer;
}

/**
 * The privileges a route declares, as a list; empty for a public route.
 * @param {object} auth a route's `auth`
 * @returns {string[]}
 */
function privilegesOf(auth) {
  if (auth.privilege === PUBLIC) return [];
  return Array.isArray(auth.privilege) ? auth.privilege : [auth.privilege];
}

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
    && (auth.privilege === PUBLIC
      || (privilegesOf(auth).length > 0 && privilegesOf(auth).every((privilege) => PRIVILEGES.has(privilege))))
    && (auth.app === undefined || auth.app === 'appname')
    && privilegesOf(auth).some((privilege) => APP_SCOPED.includes(privilege)) === (auth.app !== undefined)
    && (auth.nodeForms === undefined
      || (Array.isArray(auth.nodeForms) && auth.nodeForms.includes(NodeForm.ADDRESSED)
        && auth.nodeForms.every((form) => NODE_FORMS.has(form))
        && auth.nodeForms.filter((form) => form !== NodeForm.ADDRESSED).length <= 1))
    && (privilegesOf(auth).includes(Privilege.FLUX_NODE) || auth.privilege === PUBLIC || auth.nodeForms === undefined)
    && (!privilegesOf(auth).includes(Privilege.FLUX_NODE) || auth.nodeForms !== undefined)
    && (auth.nodeHolds === undefined || (auth.nodeHolds in NODE_HOLDINGS && privilegesOf(auth).includes(Privilege.FLUX_NODE)))
    && (auth.signs === undefined || (auth.signs === 'appname' && privilegesOf(auth).includes(Privilege.USER)))
    && (auth.reportsPrivilege === undefined || (auth.reportsPrivilege === true && auth.privilege === PUBLIC))
    && Object.keys(auth).every((key) => ['privilege', 'app', 'teamApproval', 'scope', 'signedUrl', 'nodeForms', 'nodeHolds', 'signs', 'reportsPrivilege'].includes(key));
  if (!valid) throw new Error(`route ${routeName(route)} declares no valid auth`);
}

/**
 * The app a request names in `field` (its URL, query or body), a container name
 * (`flux<component>_<app>`) reduced to the app.
 *
 * Null when the request names it in more than one place with different values: a
 * handler reads `field` from one place of its own choosing, and the app it acts on
 * must be the app authorised here.
 * @param {import('express').Request} req
 * @param {string} field
 * @returns {string|null}
 */
function appNameOf(req, field) {
  const named = [req.params?.[field], req.query?.[field], req.body?.[field]]
    .filter((value) => value !== undefined && value !== null && value !== '');
  if (named.some((value) => value !== named[0])) return null;
  if (typeof named[0] !== 'string') return '';
  return named[0].split('_')[1] || named[0];
}

/**
 * The authorisation step of a route that is not public: the caller must hold one of
 * its privileges, against the app the request names where the privilege is the app's.
 * @param {object} route a route table entry
 * @returns {Function|null} express middleware, or null for a public route
 */
function authoriseFor(route) {
  const privileges = privilegesOf(route.auth);
  if (!privileges.length) return null;
  return async function authorise(req, res, next) {
    const appName = route.auth.app ? appNameOf(req, route.auth.app) : undefined;
    if (appName === null) {
      res.json(messageHelper.errUnauthorizedMessage());
      return;
    }
    for (const privilege of privileges) {
      /* eslint-disable no-await-in-loop */
      let admitted;
      if (privilege === Privilege.FLUX_NODE) {
        admitted = await verificationHelper.verifyPrivilege(privilege, nodeCallerOf(req)) === true
          && (!route.auth.nodeHolds || await NODE_HOLDINGS[route.auth.nodeHolds](req) === true);
      } else if (privilege === Privilege.USER && route.auth.signs) {
        admitted = await verificationHelper.verifyPrivilege(privilege, authOf(req)) === true
          && await signsPendingMessage(req, route.auth.signs);
      } else if (APP_SCOPED.includes(privilege)) {
        admitted = await verificationHelper.verifyPrivilege(privilege, authOf(req), { appName }) === true;
      } else {
        admitted = await verificationHelper.verifyPrivilege(privilege, authOf(req)) === true;
      }
      /* eslint-enable no-await-in-loop */
      if (admitted) {
        req.admittedAs = privilege;
        next();
        return;
      }
    }
    res.json(messageHelper.errUnauthorizedMessage());
  };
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
  const authorise = authoriseFor(route);
  const fromBody = authorisesFromBody(route);
  if (!fromBody && authorise) chain.push(authorise);
  if (fromBody) {
    const fromHeaders = authoriseFromHeadersFor(route);
    if (fromHeaders) chain.push(fromHeaders);
  }
  chain.push(...bodyFor(route), checkSignedBody);
  if (route.auth.nodeForms) chain.push(identifyNodeFor(route));
  if (route.auth.reportsPrivilege) chain.push(reportPrivilege);
  if (fromBody && authorise) chain.push(authorise);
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
  DEFAULT_BODY_BYTES,
  GUARDS,
  LIMITS,
  NODE_BODY_BYTES,
  SCOPES,
  chainFor,
  handlerFor,
  registerRoutes,
};
