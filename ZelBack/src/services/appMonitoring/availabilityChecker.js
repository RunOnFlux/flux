// Availability Checker - Checks apps availability by testing ports from external nodes
const crypto = require('node:crypto');
const axios = require('axios');
const config = require('config');
const serviceHelper = require('../serviceHelper');
const generalService = require('../generalService');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const daemonServiceMiscRpcs = require('../daemonService/daemonServiceMiscRpcs');
const upnpService = require('../upnpService');
const portReconciler = require('../portReconciler');
const networkStateService = require('../networkStateService');
const fluxHttpTestServer = require('../utils/fluxHttpTestServer');
const fluxUdpTestServer = require('../utils/fluxUdpTestServer');
const portManager = require('../appNetwork/portManager');
const portClaims = require('../appNetwork/portClaims');
const registryManager = require('../appDatabase/registryManager');
const policyStore = require('../policyStore');
const fluxEventBus = require('../utils/fluxEventBus');
const { decryptEnterpriseApps } = require('../appQuery/appQueryService');
const log = require('../../lib/log');
const { extractIp, extractPort, normalizeSocketAddress } = require('../utils/socketAddressUtils');
const ownCollateral = require('../utils/ownCollateral');
const peerIdentityService = require('../peerIdentityService');
const listedAddressService = require('../listedAddressService');
const { nodeSigner, signedRequestTo } = require('../utils/nodeSigner');

/**
 * Ends a pass's port test: closes its test servers, removes its firewall rules
 * and router mapping, and releases its claim on the port. The claim is released
 * last and however the rest goes, so the port is free when it is released and
 * never stays claimed.
 * @param {number} testingPort
 * @param {object} testHttpServer
 * @param {boolean} isArcane
 * @param {object} [options]
 * @returns {Promise<void>}
 */
async function handleTestShutdown(testingPort, testHttpServer, isArcane, options = {}) {
  const skipFirewall = options.skipFirewall || false;
  const skipUpnp = options.skipUpnp || false;
  const skipHttpServer = options.skipHttpServer || false;
  const protocols = options.protocols || ['tcp', 'udp'];

  try {
    if (options.udpTestServer) options.udpTestServer.close();

    const updateFirewall = skipFirewall
      ? false
      : isArcane
      || await fluxNetworkHelper.isFirewallActive().catch(() => true);

    if (updateFirewall) {
      // eslint-disable-next-line no-restricted-syntax
      for (const protocol of protocols) {
        // eslint-disable-next-line no-await-in-loop
        await fluxNetworkHelper
          .deleteTestPortRule(testingPort, protocol)
          .catch((e) => log.error(e));
      }
    }

    if (!skipUpnp) {
      await portReconciler
        .release(testingPort, 'Flux_Test_App', { holder: options.holder })
        .catch((e) => log.error(e));
      fluxEventBus.publish('availability:testReleased', { port: testingPort });
    }

    // close() stops listening before it returns; the callback waits only for
    // open connections.
    if (!skipHttpServer) {
      testHttpServer.close((err) => {
        if (err) {
          log.error(`testHttpServer shutdown failed: ${err.message}`);
        }
      });
    }
  } finally {
    portClaims.release(options.portClaim ?? null);
  }
}

const UPNP_DOS_MESSAGE = 'Not possible to run applications on the node, router returning exceptions when creating UPNP ports mappings';
const PORTS_DOS_MESSAGE_PREFIX = 'Ports tested from outside failed';

// What a port test from outside found, by port: no answer over TCP, an answer
// over TCP from something other than this node, or no answer over UDP heard by
// two peers.
const PortFailure = Object.freeze({ TCP: 'tcp', TCP_OTHER: 'tcpOther', UDP: 'udp' });
const PORT_FAILURE_CLAUSES = [
  [PortFailure.UDP, 'No answer over UDP'],
  [PortFailure.TCP, 'No answer over TCP'],
  [PortFailure.TCP_OTHER, 'Answered by something other than this node over TCP'],
];

/**
 * The DOS message for the ports that failed: what each test found, and nothing
 * the test did not observe.
 * @param {Map<number, string>} portsNotWorking Port to its PortFailure.
 * @returns {string}
 */
function portsDosMessage(portsNotWorking) {
  const clauses = PORT_FAILURE_CLAUSES
    .map(([kind, text]) => [text, [...portsNotWorking].filter(([, failure]) => failure === kind).map(([port]) => port)])
    .filter(([, ports]) => ports.length)
    .map(([text, ports]) => ` ${text}: ${JSON.stringify(ports)}.`);
  return `${PORTS_DOS_MESSAGE_PREFIX}.${clauses.join('')}`;
}

/**
 * Whether the node's DOS message is this check's. There is one message for every
 * reason a node can be out of service, so this check sets it only when none
 * stands and clears only its own.
 * @param {string|null} message The node's DOS message.
 * @returns {boolean}
 */
function isOwnDosMessage(message) {
  return Boolean(message) && (message === UPNP_DOS_MESSAGE || message.startsWith(PORTS_DOS_MESSAGE_PREFIX));
}

/**
 * Counts one failure of this check toward its own DOS, kept apart from the node's
 * so another check clearing the node's DOS does not reset it. Once the count
 * reaches the DOS threshold the node is out of service with `message`, unless
 * another check's DOS already stands.
 * @param {object} dosState
 * @param {number} threshold
 * @param {string} message
 * @returns {boolean} Whether this check holds the node's DOS now.
 */
function countPortFailure(dosState, threshold, message) {
  // eslint-disable-next-line no-param-reassign
  dosState.portFailureScore = Math.min((dosState.portFailureScore ?? 0) + 4, threshold);
  if (dosState.portFailureScore < threshold) return false;
  if (dosState.dosMessage && !isOwnDosMessage(dosState.dosMessage)) return false;
  // eslint-disable-next-line no-param-reassign
  dosState.dosMessage = message;
  // eslint-disable-next-line no-param-reassign
  dosState.dosStateValue = Math.max(dosState.dosStateValue, threshold);
  return true;
}

/**
 * Ends this check's count, and the node's DOS when it is this check's, now that
 * every port it tests is reachable.
 * @param {object} dosState
 * @returns {void}
 */
function releaseOwnDos(dosState) {
  // eslint-disable-next-line no-param-reassign
  dosState.portFailureScore = 0;
  if (!isOwnDosMessage(dosState.dosMessage)) return;
  // eslint-disable-next-line no-param-reassign
  dosState.dosMessage = null;
  // eslint-disable-next-line no-param-reassign
  dosState.dosStateValue = 0;
}

/**
 * The signed policy document that lets a port found closed over UDP count
 * toward this check's DOS. Absent or anything but `true`, a confirmed UDP
 * failure is reported in the node's health and counts nothing.
 */
const UDP_DOS_DOCUMENT = 'udpportdos';

/**
 * Whether a port found closed over UDP counts toward this check's DOS.
 * @returns {boolean}
 */
function udpDosEnabled() {
  return policyStore.getDocument(UDP_DOS_DOCUMENT) === true;
}

/**
 * How many passes a port is tested again over UDP, looking for a peer that
 * probes UDP - to confirm one peer's silence, or on a UDP pass that learned
 * nothing - before the pass is left unsettled.
 */
const UDP_RETESTS = 3;

/**
 * The protocols a pass tests. A node behind UPnP maps one protocol per pass,
 * TCP and UDP in turn, so a pass costs its router one mapping and one removal;
 * a node with no mapping to make tests both every pass.
 * @param {boolean} isUpnp
 * @param {object} dosState
 * @returns {string[]}
 */
function passProtocols(isUpnp, dosState) {
  return isUpnp ? [dosState.testingProtocol ?? 'tcp'] : ['tcp', 'udp'];
}

/**
 * Whether an application the network lists at this node's public address holds
 * a port. Another node behind the same address serving that port is not a fault
 * of this node's, so the port is not one to test here.
 * @param {number} port
 * @param {string} localSocketAddress
 * @returns {Promise<boolean>}
 */
async function portHeldAtThisAddress(port, localSocketAddress) {
  const appsAtThisAddress = await registryManager.getRunningAppIpList(extractIp(localSocketAddress));
  const held = await portManager.assignedPortsGlobalApps(appsAtThisAddress.map((app) => app.name));
  if (held.some((app) => app.ports.includes(port))) return true;
  return (await portManager.siblingHoldingPort([port], localSocketAddress)) !== null;
}

/**
 * What one peer's UDP answer for the port under test says.
 * @param {object|undefined} udpAnswered - from the peer
 * @param {number} port
 * @param {string} token
 * @returns {'proven'|'silent'|'unknown'} unknown: the peer does not probe UDP,
 *   or could not send to the port
 */
function udpVerdict(udpAnswered, port, token) {
  if (!udpAnswered || typeof udpAnswered !== 'object') return 'unknown';
  const reply = udpAnswered[port] !== undefined ? udpAnswered[port] : udpAnswered[String(port)];
  if (reply === undefined) return 'unknown';
  return typeof reply === 'string' && reply.includes(token) ? 'proven' : 'silent';
}

let wakeNextPass = null;

/**
 * Waits `ms` before the next pass, or less: the router refusing a mapping, a
 * UPnP removal becoming pending, or the last one going, starts the next pass at
 * once. Every wait between passes is this one, and a wake only ends it: there
 * is never more than one pass.
 * @param {number} ms
 * @returns {Promise<void>}
 */
async function waitForNextPass(ms) {
  const woken = new Promise((resolve) => { wakeNextPass = resolve; });
  await Promise.race([serviceHelper.delay(ms), woken]);
  wakeNextPass = null;
}

/**
 * Starts the next pass now, if the check is waiting for it.
 */
function wakeCheck() {
  if (wakeNextPass) wakeNextPass();
}

upnpService.routerEvents.on('mappingRefused', wakeCheck);
upnpService.routerEvents.on('removalPending', wakeCheck);
upnpService.routerEvents.on('removalsClear', wakeCheck);

/**
 * Whether the router has refused a mapping for a reason of its own - a full
 * table, no answer - since this check last asked: any mapping, an install's, a
 * restore's or this check's own. Read once per pass, so a pass counts once
 * however many it refused.
 * @param {object} dosState
 * @returns {boolean}
 */
function routerRefusedSinceLastPass(dosState) {
  const refusals = upnpService.routerRefusals();
  const refused = refusals > dosState.routerRefusalsSeen;
  // eslint-disable-next-line no-param-reassign
  dosState.routerRefusalsSeen = refusals;
  return refused;
}

/**
 * The socket address the node list holds for this node, or null while this node
 * does not know its collateral or the list does not hold it.
 * @returns {Promise<string|null>}
 */
async function ownListedAddress() {
  const collateral = ownCollateral.get();
  if (!collateral) return null;
  const node = await networkStateService.getFluxnodeByCollateral(collateral);
  return node?.ip ? normalizeSocketAddress(node.ip) : null;
}

/**
 * Whether `answer` is this node's own identity, signed over `challenge` for the
 * address the node list holds for it: by its own key in version 1, as its own
 * collateral in version 2.
 *
 * Judged from the answer and the list alone. A key proven at the address before
 * may be the key of a node that was listed there then; it says nothing about
 * whether this node answers there now.
 * @param {object} signer This node's signer (nodeSigner).
 * @param {string} listed The listed address the peer tested.
 * @param {string} challenge The challenge this pass sent.
 * @param {object} answer The identity the peer handed back.
 * @returns {Promise<boolean>}
 */
async function isOwnIdentity(signer, listed, challenge, answer) {
  if (answer.purpose !== peerIdentityService.IDENTITY_PURPOSE || answer.challenge !== challenge) return false;
  if (normalizeSocketAddress(answer.socketAddress) !== listed) return false;
  const ownSigner = signer.version === 2 ? answer.from === signer.from : answer.pubKey === signer.pubKey;
  return ownSigner && await fluxNetworkHelper.verifySignedFluxnodeMessage(answer, { socketAddress: listed }) === true;
}

/**
 * What a peer found answering at this node's listed address, judged here: the
 * challenge is this node's, so only this node can tell its own answer from
 * another's. Recorded with listedAddressService.
 * @param {object} signer This node's signer (nodeSigner).
 * @param {string} peer The peer's socket address.
 * @param {string} listed The listed address the peer tested.
 * @param {string} challenge The challenge this pass sent.
 * @param {object} [answer] The peer's `data`.
 * @returns {Promise<boolean>} True when another Flux node answered there.
 */
async function judgeListedAddress(signer, peer, listed, challenge, answer) {
  const identity = answer?.identity;
  if (!identity || typeof identity !== 'object') return false;
  if (await isOwnIdentity(signer, listed, challenge, identity)) {
    await listedAddressService.noteReachedItself(listed);
    return false;
  }
  const result = await peerIdentityService.judgeAnswer(listed, challenge, identity);
  if (result.verdict !== peerIdentityService.IdentityVerdict.MISROUTED) return false;
  log.warn(`checkMyAppsAvailability - ${peer} reached ${result.answeredAs} at this node's listed address ${listed}`);
  await listedAddressService.noteAnsweredByAnother(peer, listed, result.answeredAs);
  return true;
}

/**
 * Check my apps availability by testing ports from external nodes
 * @param {Function} installedAppsFn - Function to get installed apps
 * @param {object} dosState - DOS state object with getters and setters
 * @param {Map<number, string>} portsNotWorking - Each port not working, to its PortFailure
 * @param {object} failedNodesTestPortsCache - Cache of failed nodes
 * @param {boolean} isArcane - Whether running on Arcane
 * @returns {Promise<void>}
 */
async function checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane) {
  const { timeoutsMs: timeouts, thresholds } = config.fluxapps.appsPortCheck;

  const isUpnp = upnpService.isUPNP();
  let routerRefused = false;
  // This pass's test holds its port on the router as a test: a port an install
  // maps meanwhile stays the install's, and the test's release leaves it.
  const holder = {};
  // One secret for this pass, published by both test servers and never sent to
  // the peer: only our own test servers can produce it.
  const portTestToken = crypto.randomBytes(16).toString('hex');
  const testHttpServer = new fluxHttpTestServer.FluxHttpTestServer(portTestToken);
  let udpTestServer = null;
  // This pass's claim on the port it tests, released with its test servers.
  let portClaim = null;

  const setNextPort = () => {
    if (dosState.originalPortFailed && dosState.testingPort > dosState.originalPortFailed) {
      // eslint-disable-next-line no-param-reassign
      dosState.nextTestingPort = dosState.originalPortFailed - 1;
    } else {
      // eslint-disable-next-line no-param-reassign
      dosState.nextTestingPort = null;
      // eslint-disable-next-line no-param-reassign
      dosState.originalPortFailed = null;
    }
  };

  const setRandomPort = () => {
    const ports = [...portsNotWorking.keys()];
    const randomIndex = Math.floor(Math.random() * ports.length);
    // eslint-disable-next-line no-param-reassign
    dosState.nextTestingPort = ports[randomIndex];
    return ports;
  };

  try {
    const syncStatus = daemonServiceMiscRpcs.isDaemonSynced();
    if (!syncStatus.data.synced) {
      log.info('Flux Node daemon not synced. Application checks are disabled');
      await waitForNextPass(timeouts.appError);
      setImmediate(() => checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane));
      return;
    }

    let isNodeConfirmed = false;
    isNodeConfirmed = await generalService.isNodeStatusConfirmed().catch(() => null);

    if (!isNodeConfirmed) {
      log.info('Flux Node not Confirmed. Application checks are disabled');
      await waitForNextPass(timeouts.appError);
      setImmediate(() => checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane));
      return;
    }

    const localSocketAddress = await fluxNetworkHelper.getLocalSocketAddress();
    if (!localSocketAddress) {
      log.info('No Public IP found. Application checks are disabled');
      await waitForNextPass(timeouts.appError);
      setImmediate(() => checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane));
      return;
    }

    const installedAppsRes = await installedAppsFn();
    if (installedAppsRes.status !== 'success') {
      log.error('Failed to get installed Apps');
      await waitForNextPass(timeouts.appError);
      setImmediate(() => checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane));
      return;
    }

    // Decrypt enterprise apps (version 8 with encrypted content)
    ({ inPlace: installedAppsRes.data } = await decryptEnterpriseApps(installedAppsRes.data));

    const apps = installedAppsRes.data;
    const appPorts = [];

    apps.forEach((app) => {
      if (app.version === 1) {
        appPorts.push(+app.port);
      } else if (app.version <= 3) {
        app.ports.forEach((port) => {
          appPorts.push(+port);
        });
      } else {
        app.compose.forEach((component) => {
          component.ports.forEach((port) => {
            appPorts.push(+port);
          });
        });
      }
    });

    if (dosState.nextTestingPort) {
      // eslint-disable-next-line no-param-reassign
      dosState.testingPort = dosState.nextTestingPort;
    } else {
      const { fluxapps: { portMin, portMax } } = config;
      // eslint-disable-next-line no-param-reassign
      dosState.testingPort = Math.floor(Math.random() * (portMax - portMin) + portMin);
    }

    log.info(`checkMyAppsAvailability - Testing port ${dosState.testingPort}`);

    const isPortBanned = fluxNetworkHelper.isPortBanned(dosState.testingPort);
    if (isPortBanned) {
      log.info(`checkMyAppsAvailability - Testing port ${dosState.testingPort} is banned`);
      setNextPort();
      await waitForNextPass(timeouts.failure);
      setImmediate(() => checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane));
      return;
    }

    if (isUpnp) {
      const isPortUpnpBanned = fluxNetworkHelper.isPortUPNPBanned(dosState.testingPort);
      if (isPortUpnpBanned) {
        log.info(`checkMyAppsAvailability - Testing port ${dosState.testingPort} is UPNP banned`);
        setNextPort();
        await waitForNextPass(timeouts.failure);
        setImmediate(() => checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane));
        return;
      }
    }

    // A router that has yet to remove a mapping of this node fails the check,
    // and is given no test mapping until it has.
    if (isUpnp && portReconciler.removalPending()) {
      log.info('checkMyAppsAvailability - the router has yet to remove a mapping of this node; no test mapping until it has');
      countPortFailure(dosState, thresholds.dos, UPNP_DOS_MESSAGE);
      await waitForNextPass(dosState.portFailureScore >= thresholds.dos ? timeouts.dos : timeouts.error);
      setImmediate(() => checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane));
      return;
    }

    // installed apps, and what this node maps on its router now - an app mid-install among them
    if (appPorts.includes(dosState.testingPort) || portReconciler.isWanted(dosState.testingPort)) {
      log.info(`checkMyAppsAvailability - Skipped checking ${dosState.testingPort} - in use`);
      setNextPort();
      await waitForNextPass(timeouts.failure);
      setImmediate(() => checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane));
      return;
    }

    if (await portHeldAtThisAddress(dosState.testingPort, localSocketAddress)) {
      log.info(`checkMyAppsAvailability - Skipped checking ${dosState.testingPort} - held by an application at this address`);
      setNextPort();
      await waitForNextPass(timeouts.failure);
      setImmediate(() => checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane));
      return;
    }

    const protocols = passProtocols(isUpnp, dosState);
    const tcpTested = protocols.includes('tcp');
    const udpTested = protocols.includes('udp');

    // A port one peer heard nothing on over UDP is tested again by another.
    const udpSuspect = udpTested && dosState.udpSuspect?.port === dosState.testingPort ? dosState.udpSuspect : null;

    // An external observer: this asks a peer whether it can reach US, and a Flux
    // node sharing our public address cannot answer that. Null when there is no
    // such node, which the retry below already handles.
    const remoteSocketAddress = await networkStateService.getRandomExternalObserver(
      localSocketAddress,
      { exclude: udpSuspect ? [udpSuspect.peer] : [] },
    );
    if (!remoteSocketAddress) {
      await waitForNextPass(timeouts.appError);
      setImmediate(() => checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane));
      return;
    }

    if (failedNodesTestPortsCache.has(remoteSocketAddress)) {
      await waitForNextPass(timeouts.failure);
      setImmediate(() => checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane));
      return;
    }

    portClaim = portClaims.claim([dosState.testingPort], portClaims.ClaimKind.CHECK, 'availabilityCheck');
    if (!portClaim) {
      log.info(`checkMyAppsAvailability - Skipped checking ${dosState.testingPort} - held by an installation of ${portClaims.holderOf([dosState.testingPort]).owner}`);
      setNextPort();
      await waitForNextPass(timeouts.failure);
      setImmediate(() => checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane));
      return;
    }

    const firewallActive = isArcane ? true : await fluxNetworkHelper.isFirewallActive();
    if (firewallActive) {
      // eslint-disable-next-line no-restricted-syntax
      for (const protocol of protocols) {
        // eslint-disable-next-line no-await-in-loop
        await fluxNetworkHelper.allowTestPort(dosState.testingPort, protocol);
      }
    }

    let error = null;
    let httpListening = false;
    if (tcpTested) {
      const listening = new Promise((resolve, reject) => {
        testHttpServer
          .once('error', (err) => {
            testHttpServer.removeAllListeners('listening');
            reject(err.message);
          })
          .once('listening', () => {
            testHttpServer.removeAllListeners('error');
            resolve(null);
          });
        testHttpServer.listen(dosState.testingPort);
      });
      error = await listening.catch((err) => err);
      httpListening = !error;
    }
    if (!error && udpTested) {
      udpTestServer = new fluxUdpTestServer.FluxUdpTestServer(portTestToken);
      error = await udpTestServer.listen(dosState.testingPort).then(() => null, (err) => err.message);
    }
    // Listened on before the router is asked to forward the port, so a port this
    // node cannot open costs the router no mapping.
    if (error) {
      log.warn(`Unable to listen on port: ${dosState.testingPort}. Error: ${error}`);
      setNextPort();
      await handleTestShutdown(dosState.testingPort, testHttpServer, isArcane, {
        skipFirewall: !firewallActive,
        skipUpnp: true,
        skipHttpServer: !httpListening,
        udpTestServer,
        protocols,
        portClaim,
      });
      await waitForNextPass(timeouts.error);
      setImmediate(() => checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane));
      return;
    }
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.AVAILABILITY_LISTENING, dosState.testingPort);

    if (isUpnp) {
      // A router refusing either protocol's mapping for a reason of its own is
      // a router fault, counted as one.
      const upnpMapResult = await portReconciler.want(dosState.testingPort, 'Flux_Test_App', { protocols: protocols.map((protocol) => protocol.toUpperCase()), holder });
      fluxEventBus.publish('availability:testMapping', { port: dosState.testingPort, mapped: upnpMapResult.mapped, reason: upnpMapResult.reason });
      routerRefused = routerRefusedSinceLastPass(dosState);
      if (routerRefused) countPortFailure(dosState, thresholds.dos, UPNP_DOS_MESSAGE);
      if (!upnpMapResult.mapped) {
        log.info(`checkMyAppsAvailability - Testing port ${dosState.testingPort} failed to create UPnP mapping: ${upnpMapResult.reason}`);
        setNextPort();
        await handleTestShutdown(dosState.testingPort, testHttpServer, isArcane, {
          skipFirewall: !firewallActive,
          skipHttpServer: !httpListening,
          udpTestServer,
          protocols,
          holder,
          portClaim,
        });
        const upnpDelay = dosState.portFailureScore >= thresholds.dos ? timeouts.dos : timeouts.error;
        await waitForNextPass(upnpDelay);
        setImmediate(() => checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane));
        return;
      }
    }

    // The pass holds its port claim across this call, and an install of the
    // port waits on that claim. `timeout` alone is an idle timeout in Node,
    // restarted by every byte the peer sends; the signal ends the call outright.
    const timeout = 10_000;
    const axiosConfig = {
      timeout,
      signal: AbortSignal.timeout(timeout),
      headers: { 'content-type': '' },
    };

    const signer = await nodeSigner();
    if (!signer) throw new Error('checkMyAppsAvailability - this node cannot sign the port test');

    const localIp = extractIp(localSocketAddress);
    const localPort = extractPort(localSocketAddress);
    const remoteIp = extractIp(remoteSocketAddress);
    const remotePort = extractPort(remoteSocketAddress);

    // Tested where the node list holds this node, which is where every other
    // node reaches it, and asked who answers there. A node the list does not yet
    // hold is tested where its request comes from.
    const listed = await ownListedAddress();
    const identityChallenge = listed ? crypto.randomBytes(16).toString('hex') : null;

    const data = {
      ip: listed ? extractIp(listed) : localIp,
      port: String(listed ? extractPort(listed) : localPort),
      ...(listed ? { identity: identityChallenge } : {}),
      appname: 'appPortsTest',
      ports: [dosState.testingPort],
      // Read the port back rather than merely reach it, over this pass's protocols.
      echo: true,
      protocols,
    };

    const request = await signedRequestTo(signer, remoteSocketAddress, data);
    if (!request) throw new Error('checkMyAppsAvailability - the port test could not be signed');

    if (udpTestServer) udpTestServer.allow(remoteIp);

    const resMyAppAvailability = await axios
      .post(`http://${remoteIp}:${remotePort}/flux/checkappavailability`, JSON.stringify(request), axiosConfig)
      .catch(() => {
        log.error(`checkMyAppsAvailability - ${remoteSocketAddress} for app availability is not reachable`);
        // eslint-disable-next-line no-param-reassign
        dosState.nextTestingPort = dosState.testingPort;
        failedNodesTestPortsCache.set(remoteSocketAddress, '');
        return null;
      });

    await handleTestShutdown(dosState.testingPort, testHttpServer, isArcane, {
      skipFirewall: !firewallActive,
      skipUpnp: !isUpnp,
      skipHttpServer: !httpListening,
      udpTestServer,
      protocols,
      holder,
      portClaim,
    });

    if (!resMyAppAvailability) {
      await waitForNextPass(timeouts.failure);
      setImmediate(() => checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane));
      return;
    }

    const {
      data: {
        status: responseStatus = null,
        data: { message: responseMessage = 'No response' } = { message: 'No response' },
      },
    } = resMyAppAvailability;

    if (!['success', 'error'].includes(responseStatus)) {
      log.warn(`checkMyAppsAvailability - Unexpected response status: ${responseStatus}`);
      await waitForNextPass(timeouts.error);
      setImmediate(() => checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane));
      return;
    }

    // Another node answering at the listed address answered the ports too:
    // what they said is about that node, and this pass counts nothing.
    if (listed && await judgeListedAddress(signer, remoteSocketAddress, listed, identityChallenge, resMyAppAvailability.data.data)) {
      await waitForNextPass(timeouts.default);
      setImmediate(() => checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane));
      return;
    }

    const { answered, udpAnswered } = resMyAppAvailability.data.data || {};
    // A pass that does not test TCP reads nothing from the peer's TCP answer: a
    // peer that does not know `protocols` tests TCP anyway, and finds it unmapped.
    let portTestFailed = tcpTested && responseStatus === 'error';
    let tcpOutcome = 'notTested';
    if (tcpTested) tcpOutcome = portTestFailed ? 'unreachable' : 'passed';
    let failure = portTestFailed ? PortFailure.TCP : null;

    // A peer that read the port: only our token says this node is what
    // answered. Anything else holding the port leaves it as unusable here as
    // nothing answering. A peer that does not read ports is taken at its word.
    if (tcpTested && !portTestFailed && answered && portManager.portNotOurs([dosState.testingPort], answered, portTestToken) !== null) {
      log.warn(`checkMyAppsAvailability - Port ${dosState.testingPort} answered ${remoteIp}:${remotePort} as something other than this node`);
      portTestFailed = true;
      tcpOutcome = 'notOurs';
      failure = PortFailure.TCP_OTHER;
    }

    // Over UDP, our token heard by one peer proves the port; silence heard by
    // one peer is tested again by another, and counts once two have heard it.
    let retestUdp = false;
    let firstUdpSilence = false;
    const udp = !udpTested || portTestFailed ? 'unknown' : udpVerdict(udpAnswered, dosState.testingPort, portTestToken);
    if (udp === 'proven') {
      // eslint-disable-next-line no-param-reassign
      dosState.udpSuspect = null;
      fluxNetworkHelper.setUdpReachability({ reachable: true });
    } else if (udp === 'silent' && !udpSuspect) {
      // The pass's TCP result is handled as any other's; only the port and the
      // wait are the retest's.
      log.warn(`checkMyAppsAvailability - ${remoteIp}:${remotePort} heard nothing of this node on port ${dosState.testingPort} over UDP; asking another peer`);
      // eslint-disable-next-line no-param-reassign
      dosState.udpSuspect = { port: dosState.testingPort, peer: remoteSocketAddress, retests: 0 };
      retestUdp = true;
      firstUdpSilence = true;
    } else if (udp === 'silent') {
      const peers = [extractIp(udpSuspect.peer), remoteIp];
      log.error(`checkMyAppsAvailability - Port ${dosState.testingPort} does not answer this node over UDP, as heard by ${peers.join(' and ')}`
        + `${udpDosEnabled() ? '' : '; reported in health, not counted'}`);
      // eslint-disable-next-line no-param-reassign
      dosState.udpSuspect = null;
      fluxNetworkHelper.setUdpReachability({ reachable: false, port: dosState.testingPort, peers });
      if (udpDosEnabled()) {
        portTestFailed = true;
        failure = PortFailure.UDP;
      }
    } else if (udpSuspect && !portTestFailed) {
      udpSuspect.retests += 1;
      retestUdp = udpSuspect.retests < UDP_RETESTS;
      // eslint-disable-next-line no-param-reassign
      if (!retestUdp) dosState.udpSuspect = null;
    } else if (udpTested && !tcpTested) {
      // A UDP pass whose peer does not probe UDP learned nothing.
      // eslint-disable-next-line no-param-reassign
      dosState.udpUnsettled = (dosState.udpUnsettled ?? 0) + 1;
      retestUdp = dosState.udpUnsettled < UDP_RETESTS;
    }
    if (udp !== 'unknown' || !retestUdp) {
      // eslint-disable-next-line no-param-reassign
      dosState.udpUnsettled = 0;
    }

    let waitMs = 0;
    let passed = false;

    if (portTestFailed && portsNotWorking.size < thresholds.portsHighEdge) {
      portsNotWorking.set(dosState.testingPort, failure);
      if (!dosState.originalPortFailed) {
        // eslint-disable-next-line no-param-reassign
        dosState.originalPortFailed = dosState.testingPort;
        // eslint-disable-next-line no-param-reassign
        dosState.nextTestingPort = dosState.testingPort < 65535 ? dosState.testingPort + 1 : dosState.testingPort - 1;
      } else if (dosState.testingPort >= dosState.originalPortFailed && dosState.testingPort + 1 <= 65535) {
        // eslint-disable-next-line no-param-reassign
        dosState.nextTestingPort = dosState.testingPort + 1;
      } else if (dosState.testingPort - 1 > 0) {
        // eslint-disable-next-line no-param-reassign
        dosState.nextTestingPort = dosState.testingPort - 1;
      } else {
        // eslint-disable-next-line no-param-reassign
        dosState.nextTestingPort = null;
        // eslint-disable-next-line no-param-reassign
        dosState.originalPortFailed = null;
      }
      waitMs = timeouts.failure;
    } else if (portTestFailed) {
      if (portsNotWorking.has(dosState.testingPort)) portsNotWorking.set(dosState.testingPort, failure);
      setRandomPort();
      countPortFailure(dosState, thresholds.dos, portsDosMessage(portsNotWorking));
      waitMs = dosState.portFailureScore >= thresholds.dos ? timeouts.dos : timeouts.failure;
    } else if (!portTestFailed && portsNotWorking.size > thresholds.portsLowEdge) {
      portsNotWorking.delete(dosState.testingPort);
      setRandomPort();
      waitMs = timeouts.failure;
    } else {
      passed = true;
      portsNotWorking.clear();
      // eslint-disable-next-line no-param-reassign
      dosState.nextTestingPort = null;
      // eslint-disable-next-line no-param-reassign
      dosState.originalPortFailed = null;
      // a router refusing others' mappings is not cleared by one that took this test's
      if (!routerRefused) releaseOwnDos(dosState);
      waitMs = timeouts.default;
    }

    if (portTestFailed) {
      log.error(`checkMyAppsAvailability - Port ${dosState.testingPort} unreachable. Detected from ${remoteIp}:${remotePort}. Port failure score: ${dosState.portFailureScore}`);
    } else {
      log.info(`${responseMessage} Detected from ${remoteIp}:${remotePort} on port ${dosState.testingPort}. Port failure score: ${dosState.portFailureScore}`);
    }

    if (portsNotWorking.size) {
      log.error(`checkMyAppsAvailability - Count: ${portsNotWorking.size}. portsNotWorking: ${JSON.stringify(Object.fromEntries(portsNotWorking))}`);
    }

    if (retestUdp) {
      // eslint-disable-next-line no-param-reassign
      dosState.nextTestingPort = dosState.testingPort;
      waitMs = Math.min(waitMs, timeouts.failure);
    } else if (isUpnp && passed) {
      // The other protocol's turn, once this one has passed.
      // eslint-disable-next-line no-param-reassign
      dosState.testingProtocol = tcpTested ? 'udp' : 'tcp';
    }

    // A router that refused this node a mapping or has yet to remove one is
    // looked at again soon, so the pass that finds it working again comes
    // soon; a refusal during this pass gave no wake, the check not waiting.
    const routerFaulting = routerRefused
      || upnpService.routerRefusals() > dosState.routerRefusalsSeen
      || portReconciler.removalPending();
    if (isUpnp && routerFaulting) {
      waitMs = Math.min(waitMs, dosState.portFailureScore >= thresholds.dos ? timeouts.dos : timeouts.error);
    }
    // Which branch each pass took, as a tally: the passes run too often to stream.
    fluxEventBus.count('availability:pass', tcpOutcome, udpTested ? udp : 'notTested');
    if (firstUdpSilence) {
      fluxEventBus.count('availability:firstUdpSilence', tcpOutcome, portsNotWorking.size === 0 ? 'cleared' : 'notCleared');
    }
    await waitForNextPass(waitMs);
    setImmediate(() => checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane));
  } catch (error) {
    await handleTestShutdown(dosState.testingPort, testHttpServer, isArcane, {
      skipUpnp: !isUpnp, udpTestServer, protocols: passProtocols(isUpnp, dosState), holder, portClaim,
    });
    log.error(`checkMyAppsAvailability - Error: ${error}`);
    await waitForNextPass(timeouts.appError);
    setImmediate(() => checkMyAppsAvailability(installedAppsFn, dosState, portsNotWorking, failedNodesTestPortsCache, isArcane));
  }
}

module.exports = {
  PortFailure,
  checkMyAppsAvailability,
  releaseOwnDos,
  countPortFailure,
  portsDosMessage,
};
