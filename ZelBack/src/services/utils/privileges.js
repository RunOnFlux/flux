/**
 * The privileges a route may require.
 *
 * Each names a set of identities and asks whether the caller is one of them.
 * None requires two identities at once, which is why every compound reads OR.
 *
 * The values are the wire vocabulary and are not ours to choose: /id/checkprivilege
 * answers three of them to clients, and the frontend branches on those strings in
 * a separately deployed repo. The names are ours, and they are what every call
 * site reads.
 *
 * This module holds values and requires nothing, so it can be imported at the top
 * of any file - including those that reach verificationHelper through a dynamic
 * require to break a cycle.
 */
const Privilege = Object.freeze({
  // Any FluxID with a valid signature and a live session.
  USER: 'user',
  // The operator of THIS node, from config `initial.zelid`. They administer
  // hardware; nothing about a customer's application follows from that.
  NODE_OPERATOR: 'admin',
  // Two identities: the flux team and flux support.
  FLUX_TEAM: 'fluxteam',
  NODE_OPERATOR_OR_FLUX_TEAM: 'adminandfluxteam',
  // The FluxID that registered the application.
  APP_OWNER: 'appowner',
  APP_OWNER_OR_FLUX_TEAM: 'appownerorfluxteam',
  // The FluxID an app installed on THIS node was installed for, or its delegate: never the flux
  // team. What runs inside an app's containers.
  INSTALLED_APP_OWNER: 'installedappowner',
  // A Flux node, by a request it signed (nodeRequests/nodeRequest).
  FLUX_NODE: 'fluxnode',
});

/**
 * The privileges whose question is about an application rather than an identity
 * alone. They are the only ones that read an app name, and the only ones that
 * may be given one.
 *
 * An array rather than a Set, because Object.freeze does not freeze a Set: its
 * contents are not own properties, so a frozen Set still accepts an add().
 */
const APP_SCOPED = Object.freeze([Privilege.APP_OWNER, Privilege.APP_OWNER_OR_FLUX_TEAM, Privilege.INSTALLED_APP_OWNER]);

// A route anyone may call, declared as such: a route declares who may call it, and
// one that declares nothing is refused (routeBuilder). Not a Privilege: nothing is
// checked, so verifyPrivilege never sees it.
const PUBLIC = 'public';

/**
 * The auth a request carries, or null if it carries none: the session caller the
 * route guard verified from its grant, otherwise its zelidauth header.
 *
 * A request with no zelidauth header is ordinary - it is every unauthenticated
 * call there has ever been - and answers false at the check like any other
 * refusal. One absent value rather than three, so a caller never has to tell
 * undefined from null from empty.
 *
 * Lives here so a route reads `verifyPrivilege(Privilege.X, authOf(req))`: the
 * privilege it requires, and where the identity comes from, in one line.
 * @param {object} req - express request
 * @returns {object|string|null} the verified session caller, or the zelidauth header value
 */
const authOf = (req) => req?.sessionCaller || req?.headers?.zelidauth || null;

/**
 * The identity a socket event carries: the caller a grant-authenticated connection
 * proved in its handshake (sessionSockets), else the zelidauth the event sent.
 * @param {object} socket - a socket.io socket
 * @param {*} zelidauth - the event's zelidauth argument
 * @returns {object|string|null}
 */
const authOfSocket = (socket, zelidauth) => socket?.data?.sessionCaller || zelidauth || null;

/**
 * The Flux node a request comes from, as the router verified it, or null.
 * @param {object} req - express request
 * @returns {import('../nodeRequests/nodeCaller').NodeCaller|null}
 */
const nodeCallerOf = (req) => req?.nodeCaller || null;

module.exports = {
  Privilege, APP_SCOPED, PUBLIC, authOf, authOfSocket, nodeCallerOf,
};
