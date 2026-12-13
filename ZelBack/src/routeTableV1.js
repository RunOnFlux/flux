/**
 * The v1 route table: every route as data, registered by routeBuilder.
 *
 * A route is its method and path, its guards (by name), its cache, its limit
 * (by name), and its handler: a service module and the name of the function in
 * it that answers. routeBuilder registers guards, then the cache, then the
 * limit, then the handler, and calls the module's function by name on each
 * request.
 *
 * `auth` is what a route asks of a grant-authenticated caller. The route guard
 * verifies a grant on every route that carries one; `teamApproval` says whether
 * a caller whose authority here is the flux team's also needs a wallet-signed
 * approval for this request (the routes that change something), and `scope`
 * names the delegation scope an app route admits (a route with no scope cannot
 * be delegated), and `signedUrl` that the route takes a grant in its URL, which
 * only file downloads opened as links do.
 */

const daemonServiceAddressRpcs = require('./services/daemonService/daemonServiceAddressRpcs');
const daemonServiceTransactionRpcs = require('./services/daemonService/daemonServiceTransactionRpcs');
const daemonServiceBlockchainRpcs = require('./services/daemonService/daemonServiceBlockchainRpcs');
const daemonServiceBenchmarkRpcs = require('./services/daemonService/daemonServiceBenchmarkRpcs');
const daemonServiceMiningRpcs = require('./services/daemonService/daemonServiceMiningRpcs');
const daemonServiceNetworkRpcs = require('./services/daemonService/daemonServiceNetworkRpcs');
const daemonServiceNodeRpcs = require('./services/daemonService/daemonServiceFluxnodeRpcs');
const daemonServiceUtilityRpcs = require('./services/daemonService/daemonServiceUtilityRpcs');
const daemonServiceControlRpcs = require('./services/daemonService/daemonServiceControlRpcs');
const benchmarkService = require('./services/benchmarkService');
const idService = require('./services/idService');
const nodeHealthService = require('./services/nodeHealthService');
const fluxService = require('./services/fluxService');
const fluxCommunication = require('./services/fluxCommunication');
const nodeOperators = require('./services/nodeOperators');
const paymentRelayService = require('./services/paymentRelayService');
const fluxCommunicationMessagesSender = require('./services/fluxCommunicationMessagesSender');
const appQueryService = require('./services/appQuery/appQueryService');
const updatePeers = require('./services/appLifecycle/updatePeers');
const neighbourMesh = require('./services/appNeighbours/neighbourMesh');
const folderGeneration = require('./services/appLifecycle/folderGeneration');
const resourceQueryService = require('./services/appQuery/resourceQueryService');
const deploymentInfoService = require('./services/appQuery/deploymentInfoService');
const fileQueryService = require('./services/appQuery/fileQueryService');
const fileSystemManager = require('./services/appSystem/fileSystemManager');
const volumeExecutor = require('./services/appSystem/volumeExecutor');
const operationsController = require('./services/appManagement/operationsController');
const cryptographicKeys = require('./services/appMessaging/cryptographicKeys');
const registryManager = require('./services/appDatabase/registryManager');
const appValidator = require('./services/appRequirements/appValidator');
const placementFeasibility = require('./services/appPlacement/placementFeasibility');
const appSpecHelpers = require('./services/utils/appSpecHelpers');
const appInspector = require('./services/appManagement/appInspector');
const appController = require('./services/appManagement/appController');
const appInstaller = require('./services/appLifecycle/appInstaller');
const appUninstaller = require('./services/appLifecycle/appUninstaller');
const advancedWorkflows = require('./services/appLifecycle/advancedWorkflows');
const imageManager = require('./services/appSecurity/imageManager');
const messageVerifier = require('./services/appMessaging/messageVerifier');
const appHashSyncService = require('./services/appMessaging/appHashSyncService');
const permanentMessageLog = require('./services/appMessaging/permanentMessageLog');
const monitoringOrchestrator = require('./services/appMonitoring/monitoringOrchestrator');
const systemIntegration = require('./services/appSystem/systemIntegration');
const explorerService = require('./services/explorerService');
const generalService = require('./services/generalService');
const upnpService = require('./services/upnpService');
const syncthingService = require('./services/syncthingService');
const fluxNetworkHelper = require('./services/fluxNetworkHelper');
const portManager = require('./services/appNetwork/portManager');
const peerIdentityService = require('./services/peerIdentityService');
const outboundPathService = require('./services/outboundPathService');
const enterpriseNodesService = require('./services/enterpriseNodesService');
const backupRestoreService = require('./services/backupRestoreService');
const appTamperingDetectionService = require('./services/appTamperingDetectionService');
const uplinkService = require('./services/uplinkService');
const kernelService = require('./services/kernelService');
const cpuVerifyService = require('./services/cpuVerifyService');
const fluxEventBus = require('./services/utils/fluxEventBus');
const sessionRevocations = require('./services/sessionGrants/sessionRevocations');
const appInstructions = require('./services/appInstructions/appInstructions');
const { Privilege, PUBLIC } = require('./services/utils/privileges');
const { NodeForm } = require('./services/nodeRequests/nodeRequest');
const { HEALTH_CACHE_GROUP } = nodeHealthService;
const { REGISTRY_CACHE_GROUP } = require('./services/utils/registryCache');

// The largest body of a route that carries an app specification or a raw transaction:
// room for the largest specification, a v9 one encrypted (2,797,227 bytes), and the
// message around it.
const SPEC_BODY_LIMIT = 3 * 1024 * 1024;

// Who may call each route. A team change (teamApproval) needs a wallet-signed approval
// from a grant-authenticated team caller; a route a browser opens as a link (signedUrl)
// may carry its grant in its URL.
const ANYONE = Object.freeze({ privilege: PUBLIC, teamApproval: false });
// A route anyone may call that answers which privilege its caller holds (routeBuilder).
const REPORTS_PRIVILEGE = Object.freeze({ privilege: PUBLIC, reportsPrivilege: true, teamApproval: false });
const SIGNED_IN = Object.freeze({ privilege: Privilege.USER, teamApproval: false });
const OPERATOR = Object.freeze({ privilege: Privilege.NODE_OPERATOR, teamApproval: false });
const OPERATOR_OR_TEAM = Object.freeze({ privilege: Privilege.NODE_OPERATOR_OR_FLUX_TEAM, teamApproval: false });
const TEAM = Object.freeze({ privilege: Privilege.FLUX_TEAM, teamApproval: false });
const TEAM_CHANGE = Object.freeze({ privilege: Privilege.FLUX_TEAM, teamApproval: true });
const APP_OWNER = Object.freeze({ privilege: Privilege.APP_OWNER, app: 'appname', teamApproval: false });
/**
 * A route on the app its `appname` names, for its owner or the flux team, and for a
 * delegate within `scope` where one is given.
 *
 * Never the node operator: hosting an app is not owning it. These routes read what
 * is the customer's - argv, the container's environment, logs, files - or decide
 * whether the app runs, which an operator could script against every install to keep
 * a customer's app off their node.
 * @param {'view'|'control'|'files'|'console'|undefined} scope
 * @param {boolean} teamApproval
 * @returns {object}
 */
const app = (scope, teamApproval) => Object.freeze({
  privilege: Privilege.APP_OWNER_OR_FLUX_TEAM, app: 'appname', ...(scope ? { scope } : {}), teamApproval,
});
/**
 * An app file download a delegation within `scope` admits, which may carry its grant as a signed URL.
 * @param {'view'|'control'|'files'|'console'} scope
 * @returns {object}
 */
const download = (scope) => Object.freeze({ ...app(scope, false), signedUrl: true });
/**
 * A route another Flux node calls by signing its request, which the flux team (or
 * `privilege`) may also call. A node signs in the ADDRESSED form; `legacyForm` is the
 * one an older node sends to this route.
 * @param {string[]} privileges - the privileges admitted beside FLUX_NODE
 * @param {string|undefined} legacyForm - a NodeForm older nodes send. REMOVE it from
 *   every route when the FluxOS version floor is raised to the release that sends
 *   ADDRESSED.
 * @param {object} [extra] - further `auth` fields
 * @returns {object}
 */
const fluxNode = (privileges, legacyForm, extra = {}) => Object.freeze({
  privilege: [...privileges, Privilege.FLUX_NODE],
  nodeForms: legacyForm ? [NodeForm.ADDRESSED, legacyForm] : [NodeForm.ADDRESSED],
  teamApproval: false,
  ...extra,
});

module.exports = [
  // GET PUBLIC methods
  { method: 'get', path: '/daemon/help/:command?', cache: { duration: '1 hour', query: ['command'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceControlRpcs, fn: 'help' }, // accept both help/command and ?command=getinfo. If ommited, default help will be displayed. Other calls works in similar way
  { method: 'get', path: '/daemon/getinfo', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceControlRpcs, fn: 'getInfo' },
  { method: 'get', path: '/daemon/getfluxnodestatus', cache: '60 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNodeRpcs, fn: 'getFluxNodeStatusApi' },
  { method: 'get', path: '/daemon/getzelnodestatus', cache: '60 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNodeRpcs, fn: 'getFluxNodeStatusApi' }, // DEPRECATED
  { method: 'get', path: '/daemon/listfluxnodes/:filter?', cache: { duration: '30 seconds', query: ['filter', 'limit'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNodeRpcs, fn: 'listFluxNodes' },
  { method: 'get', path: '/daemon/listzelnodes/:filter?', cache: { duration: '30 seconds', query: ['filter', 'limit'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNodeRpcs, fn: 'listFluxNodes' }, // DEPRECATED
  { method: 'get', path: '/daemon/viewdeterministicfluxnodelist/:filter?', cache: { duration: '30 seconds', query: ['filter', 'limit'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNodeRpcs, fn: 'listFluxNodes' },
  { method: 'get', path: '/daemon/viewdeterministiczelnodelist/:filter?', cache: { duration: '30 seconds', query: ['filter', 'limit'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNodeRpcs, fn: 'listFluxNodes' }, // DEPRECATED
  { method: 'get', path: '/daemon/listfluxnodedelegates/:txid?/:index?', cache: { duration: '30 seconds', query: ['txid', 'index'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNodeRpcs, fn: 'listFluxNodeDelegates' },
  { method: 'get', path: '/daemon/getidentitykey/:txid?/:index?/:height?', cache: { duration: '30 seconds', query: ['txid', 'index', 'height'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNodeRpcs, fn: 'getIdentityKey' },
  { method: 'get', path: '/daemon/getidentitystate/:txid?/:index?', cache: { duration: '30 seconds', query: ['txid', 'index'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNodeRpcs, fn: 'getIdentityState' },
  { method: 'get', path: '/daemon/getfluxnodecount', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNodeRpcs, fn: 'getFluxNodeCount' },
  { method: 'get', path: '/daemon/getzelnodecount', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNodeRpcs, fn: 'getFluxNodeCount' }, // DEPRECATED
  { method: 'get', path: '/daemon/getdoslist', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNodeRpcs, fn: 'getDOSList' },
  { method: 'get', path: '/daemon/getstartlist', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNodeRpcs, fn: 'getStartList' },
  { method: 'get', path: '/daemon/fluxnodecurrentwinner', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNodeRpcs, fn: 'fluxNodeCurrentWinner' },
  { method: 'get', path: '/daemon/getbestblockhash', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceBlockchainRpcs, fn: 'getBestBlockHash' },
  { method: 'get', path: '/daemon/getblock/:hashheight?/:verbosity?', cache: { duration: '30 seconds', query: ['hashheight', 'verbosity'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceBlockchainRpcs, fn: 'getBlock' },
  { method: 'get', path: '/daemon/getblockchaininfo', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceBlockchainRpcs, fn: 'getBlockchainInfo' },
  { method: 'get', path: '/daemon/getblockcount', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceBlockchainRpcs, fn: 'getBlockCount' },
  { method: 'get', path: '/daemon/getblockdeltas/:hash?', cache: { duration: '30 seconds', query: ['hash'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceBlockchainRpcs, fn: 'getBlockDeltas' },
  { method: 'get', path: '/daemon/getblockhash/:index?', cache: { duration: '30 seconds', query: ['index'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceBlockchainRpcs, fn: 'getBlockHash' },
  { method: 'get', path: '/daemon/getblockheader/:hash?/:verbose?', cache: { duration: '30 seconds', query: ['hash', 'verbose'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceBlockchainRpcs, fn: 'getBlockHeader' },
  { method: 'get', path: '/daemon/getdifficulty', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceBlockchainRpcs, fn: 'getDifficulty' },
  { method: 'get', path: '/daemon/getmempoolinfo', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceBlockchainRpcs, fn: 'getMempoolInfo' },
  { method: 'get', path: '/daemon/getrawmempool/:verbose?', cache: { duration: '30 seconds', query: ['verbose'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceBlockchainRpcs, fn: 'getRawMemPool' },
  { method: 'get', path: '/daemon/gettxout/:txid?/:n?/:includemempool?', cache: { duration: '30 seconds', query: ['includemempool', 'n', 'txid'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceBlockchainRpcs, fn: 'getTxOut' },
  { method: 'get', path: '/daemon/gettxoutproof/:txids?/:blockhash?', cache: { duration: '30 seconds', query: ['blockhash', 'txids'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceBlockchainRpcs, fn: 'getTxOutProof' }, // comma separated list of txids. For example: /gettxoutproof/abc,efg,asd/blockhash
  { method: 'get', path: '/daemon/gettxoutsetinfo', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceBlockchainRpcs, fn: 'getTxOutSetInfo' },
  { method: 'get', path: '/daemon/verifytxoutproof/:proof?', cache: { duration: '30 seconds', query: ['proof'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceBlockchainRpcs, fn: 'verifyTxOutProof' },
  { method: 'get', path: '/daemon/getspentinfo/:txid?/:index?', cache: { duration: '30 seconds', query: ['index', 'txid'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceBlockchainRpcs, fn: 'getSpentInfo' },
  { method: 'get', path: '/daemon/getblocksubsidy/:height?', cache: { duration: '30 seconds', query: ['height'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceMiningRpcs, fn: 'getBlockSubsidy' },
  { method: 'get', path: '/daemon/getmininginfo', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceMiningRpcs, fn: 'getMiningInfo' },
  { method: 'get', path: '/daemon/getconnectioncount', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNetworkRpcs, fn: 'getConnectionCount' },
  { method: 'get', path: '/daemon/getdeprecationinfo', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNetworkRpcs, fn: 'getDeprecationInfo' },
  { method: 'get', path: '/daemon/getnettotals', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNetworkRpcs, fn: 'getNetTotals' },
  { method: 'get', path: '/daemon/getnetworkinfo', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNetworkRpcs, fn: 'getNetworkInfo' },
  { method: 'get', path: '/daemon/getpeerinfo', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNetworkRpcs, fn: 'getPeerInfo' },
  { method: 'get', path: '/daemon/listbanned', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceNetworkRpcs, fn: 'listBanned' },
  { method: 'get', path: '/daemon/createrawtransaction/:transactions?/:addresses?/:locktime?/:expiryheight?', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceTransactionRpcs, fn: 'createRawTransaction' },
  { method: 'get', path: '/daemon/decoderawtransaction/:hexstring?', cache: { duration: '30 seconds', query: ['hexstring'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceTransactionRpcs, fn: 'decodeRawTransaction' },
  { method: 'get', path: '/daemon/decodescript/:hex?', cache: { duration: '30 seconds', query: ['hex'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceTransactionRpcs, fn: 'decodeScript' },
  { method: 'get', path: '/daemon/getrawtransaction/:txid?/:verbose?', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceTransactionRpcs, fn: 'getRawTransaction' },
  { method: 'get', path: '/daemon/sendrawtransaction/:hexstring?/:allowhighfees?', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceTransactionRpcs, fn: 'sendRawTransaction' },
  { method: 'get', path: '/daemon/getaddresstxids/:address?/:start?/:end?', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceAddressRpcs, fn: 'getSingleAddresssTxids' },
  { method: 'get', path: '/daemon/getaddressbalance/:address?', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceAddressRpcs, fn: 'getSingleAddressBalance' },
  { method: 'get', path: '/daemon/getaddressutxos/:address?/:chaininfo?', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceAddressRpcs, fn: 'getSingleAddressUtxos' },
  { method: 'get', path: '/daemon/getaddressmempool/:address?', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceAddressRpcs, fn: 'getSingleAddressMempool' },
  { method: 'get', path: '/daemon/createmultisig/:n?/:keys?', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceUtilityRpcs, fn: 'createMultiSig' },
  { method: 'get', path: '/daemon/estimatefee/:nblocks?', cache: { duration: '30 seconds', query: ['nblocks'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceUtilityRpcs, fn: 'estimateFee' },
  { method: 'get', path: '/daemon/estimatepriority/:nblocks?', cache: { duration: '30 seconds', query: ['nblocks'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceUtilityRpcs, fn: 'estimatePriority' },
  { method: 'get', path: '/daemon/validateaddress/:fluxaddress?', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceUtilityRpcs, fn: 'validateAddress' },
  { method: 'get', path: '/daemon/verifymessage/:fluxaddress?/:signature?/:message?', cache: { duration: '30 seconds', query: ['fluxaddress', 'message', 'signature'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceUtilityRpcs, fn: 'verifyMessage' },
  { method: 'get', path: '/daemon/zvalidateaddress/:zaddr?', cache: { duration: '30 seconds', query: ['zaddr'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceUtilityRpcs, fn: 'zValidateAddress' },
  { method: 'get', path: '/daemon/getbenchmarks', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceBenchmarkRpcs, fn: 'getBenchmarks' },
  { method: 'get', path: '/daemon/getbenchstatus', cache: '30 seconds', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceBenchmarkRpcs, fn: 'getBenchStatus' },
  { method: 'get', path: '/id/loginphrase', auth: ANYONE, module: idService, fn: 'loginPhrase' },
  { method: 'get', path: '/id/emergencyphrase', auth: ANYONE, module: idService, fn: 'emergencyPhrase' },
  { method: 'get', path: '/zelid/loginphrase', auth: ANYONE, module: idService, fn: 'loginPhrase' }, // DEPRECATED
  { method: 'get', path: '/zelid/emergencyphrase', auth: ANYONE, module: idService, fn: 'emergencyPhrase' }, // DEPRECATED
  { method: 'get', path: '/flux/nodetier', cache: '30 seconds', auth: ANYONE, module: fluxService, fn: 'getNodeTier' },
  { method: 'get', path: '/flux/info', cache: '60 seconds', auth: ANYONE, module: fluxService, fn: 'getFluxInfo' },
  { method: 'get', path: '/flux/timezone', auth: ANYONE, module: fluxService, fn: 'getFluxTimezone' },
  { method: 'get', path: '/flux/version', cache: '30 seconds', auth: ANYONE, module: fluxService, fn: 'getFluxVersion' },
  { method: 'get', path: '/flux/nodejsversions', cache: '30 seconds', auth: ANYONE, module: fluxService, fn: 'getNodeJsVersions' },
  { method: 'get', path: '/flux/ip', cache: '30 seconds', auth: ANYONE, module: fluxService, fn: 'getFluxIP' },
  { method: 'get', path: '/flux/staticip', cache: '30 seconds', auth: ANYONE, module: fluxService, fn: 'isStaticIPapi' },
  { method: 'get', path: '/flux/geolocation', cache: '30 seconds', auth: ANYONE, module: fluxService, fn: 'getFluxGeolocation' },
  // Uncached: the answer depends on who is asking.
  { method: 'get', path: '/flux/uplink', guards: ['rejectQueryParameters'], auth: TEAM_CHANGE, module: uplinkService, fn: 'uplinkAPI' },
  { method: 'get', path: '/flux/kernel', guards: ['rejectQueryParameters'], cache: '60 seconds', auth: ANYONE, module: kernelService, fn: 'kernelAPI' },
  { method: 'get', path: '/flux/cpu', guards: ['rejectQueryParameters'], cache: '60 seconds', auth: ANYONE, module: cpuVerifyService, fn: 'cpuAPI' },
  { method: 'get', path: '/flux/zelid', cache: '30 seconds', auth: ANYONE, module: fluxService, fn: 'getFluxZelID' }, // DEPERCATED
  { method: 'get', path: '/flux/id', cache: '30 seconds', auth: ANYONE, module: fluxService, fn: 'getFluxZelID' },
  { method: 'get', path: '/flux/fluxids', cache: '30 seconds', auth: ANYONE, module: fluxService, fn: 'getFluxIds' },
  { method: 'get', path: '/flux/pgp', cache: '30 seconds', auth: ANYONE, module: fluxService, fn: 'getFluxPGPidentity' },
  { method: 'get', path: '/flux/kadena', cache: '30 seconds', auth: ANYONE, module: fluxService, fn: 'getFluxKadena' },
  // Not cached: it reads one value from memory, and a cache would only answer a router IP since changed.
  { method: 'get', path: '/flux/routerip', auth: ANYONE, module: fluxService, fn: 'getRouterIP' },
  { method: 'get', path: '/flux/apiport', auth: ANYONE, module: fluxService, fn: 'getAPIPort' },
  { method: 'get', path: '/flux/enterpriseappowners', cache: '1 hour', auth: ANYONE, module: fluxService, fn: 'getEnterpriseAppOwners' },
  { method: 'get', path: '/flux/marketplaceurl', cache: '1 day', auth: ANYONE, module: fluxService, fn: 'getMarketplaceURL' },
  { method: 'get', path: '/flux/restart', auth: TEAM_CHANGE, module: fluxService, fn: 'restartFluxOS' },
  { method: 'get', path: '/flux/dosstate', cache: '30 seconds', auth: ANYONE, module: fluxNetworkHelper, fn: 'getDOSState' },
  { method: 'get', path: '/flux/health', guards: ['rejectQueryParameters'], cache: { duration: '30 seconds', group: HEALTH_CACHE_GROUP }, auth: ANYONE, module: nodeHealthService, fn: 'nodeHealth' },
  { method: 'post', path: '/flux/dosstate', auth: TEAM_CHANGE, module: fluxNetworkHelper, fn: 'setDOSStateApi' },
  // New peer endpoints
  { method: 'get', path: '/flux/peers/:filter?', cache: '30 seconds', auth: ANYONE, module: fluxCommunication, fn: 'getPeers' },
  { method: 'get', path: '/flux/unstablenodes', cache: '30 seconds', auth: ANYONE, module: fluxCommunication, fn: 'getUnstableNodes' },
  // Each node's operator Flux ID as the node announced it, as the signed announcement
  // itself, so a caller verifies it without trusting the node it asked.
  { method: 'get', path: '/flux/nodeoperators', guards: ['rejectQueryParameters'], cache: '30 seconds', auth: ANYONE, module: nodeOperators, fn: 'getNodeOperatorsApi' },
  { method: 'get', path: '/flux/nodeoperators/node/:socketaddress', guards: ['rejectQueryParameters'], cache: '30 seconds', auth: ANYONE, module: nodeOperators, fn: 'getNodeOperatorOfNodeApi' },
  { method: 'get', path: '/flux/nodeoperators/operator/:fluxid', guards: ['rejectQueryParameters'], cache: '30 seconds', auth: ANYONE, module: nodeOperators, fn: 'getNodesOfOperatorApi' },
  { method: 'get', path: '/flux/peerhistory', auth: OPERATOR_OR_TEAM, module: fluxCommunication, fn: 'getPeerHistory' },
  { method: 'get', path: '/flux/topology', cache: '5 seconds', auth: ANYONE, module: fluxCommunication, fn: 'getTopology' },
  { method: 'get', path: '/flux/networkhealth', cache: '5 seconds', auth: ANYONE, module: fluxCommunication, fn: 'getNetworkHealth' },
  { method: 'get', path: '/flux/networkpaths', auth: OPERATOR_OR_TEAM, module: fluxCommunication, fn: 'getNetworkPaths' },
  // Deprecated peer endpoints — kept for backward compatibility. Not cached: each
  // reads the peers this node holds in memory.
  { method: 'get', path: '/flux/connectedpeers', auth: ANYONE, module: fluxCommunication, fn: 'connectedPeers' },
  { method: 'get', path: '/flux/connectedpeersinfo', auth: ANYONE, module: fluxCommunication, fn: 'connectedPeersInfo' },
  { method: 'get', path: '/flux/incomingconnections', auth: ANYONE, module: fluxNetworkHelper, fn: 'getIncomingConnections' },
  { method: 'get', path: '/flux/incomingconnectionsinfo', auth: ANYONE, module: fluxNetworkHelper, fn: 'getIncomingConnectionsInfo' },
  // Not cached: the answer is whether this node lists the address and reaches it
  // now, and the nodes that ask act on it.
  { method: 'get', path: '/flux/checkfluxavailability/:ip?/:port?', auth: ANYONE, module: fluxNetworkHelper, fn: 'checkFluxAvailability' },
  // A node asks a peer to test its ports. The flux team may also drive it, naming the
  // address to test; not the node operator, whose own node already reaches it by
  // signing. UNSTAMPED: REMOVE when the version floor is raised (NodeForm).
  { method: 'post', path: '/flux/checkappavailability', guards: ['requireOwnIdentity'], auth: fluxNode([Privilege.FLUX_TEAM], NodeForm.UNSTAMPED), module: fluxNetworkHelper, fn: 'checkAppAvailability' },
  // SECONDS: REMOVE when the version floor is raised (NodeForm).
  { method: 'post', path: '/flux/keepupnpportsopen', guards: ['requireOwnIdentity'], auth: fluxNode([Privilege.FLUX_TEAM], NodeForm.SECONDS, { teamApproval: true }), module: fluxNetworkHelper, fn: 'keepUPNPPortsOpen' },
  // POST because the ask carries a signature, which makes it a body and not a
  // URL. No cache() follows from that: apicache keys on the URL alone, so it
  // would answer every different ask alike and answer it before the handler ran
  // - and it caches only GETs regardless. portsInUse caches the value instead.
  // No rejectQueryParameters, because with the ask in the body there is no URL
  // surface for a query string to reach.
  //
  // Any listed Flux node may ask, not only a sibling: which ports a node holds is a
  // fact about that node. Signed because answering reads and decrypts this node's
  // specifications and signs the answer, which an anonymous caller could ask for as
  // often as it liked. The operator or the team may ask by hand.
  // MILLISECONDS: REMOVE when the version floor is raised (NodeForm).
  { method: 'post', path: '/flux/portsinuse', guards: ['requireOwnIdentity'], auth: fluxNode([Privilege.NODE_OPERATOR_OR_FLUX_TEAM], NodeForm.MILLISECONDS), module: portManager, fn: 'portsInUseApi' },
  // Which node this is, signed over the caller's challenge. POST because the
  // challenge is a body, and uncached because every answer is to one challenge:
  // a cached one would be a recording, which is what the challenge exists to
  // refuse.
  { method: 'post', path: '/flux/identity', guards: ['requireOwnIdentity'], auth: ANYONE, module: peerIdentityService, fn: 'identityAnswerAPI' },
  // Whether this node's calls to other nodes reach them. Served from the state
  // the scheduled check holds, so a request does no work.
  { method: 'get', path: '/flux/outboundpath', guards: ['rejectQueryParameters'], auth: ANYONE, module: outboundPathService, fn: 'outboundPathAPI' },
  // Apps routes - now directly calling modular services
  //
  // Several names below say "apps" and mean something else. listrunningapps and
  // listallapps return CONTAINERS, listappsimages returns IMAGES, and each repeats
  // "apps" inside a path that is already under /apps. The names are wrong and are
  // left wrong deliberately: renaming a v1 route is a 404 for every caller, which is
  // a different and louder break than changing what a response contains, and v2 gets
  // the correct names for free in a new URL space. Do not rename them here.
  //
  // Both container listings are public and answer every caller identically, with
  // {Names, State, Status} built from docker's own fields - which is what lets
  // them keep a cache that answers before any handler runs.
  //
  // Not a filter of listallapps, whatever the name says. This answers "which containers
  // should FDM route to", which is the running ones PLUS any stopped container whose app
  // is mid-backup or mid-restore - a fact that lives in this process's memory and is not
  // on the container, so no caller can derive this list from the one below. FDM's
  // checkAppRunning reads it for every app and matches on Names[0] alone, so dropping a
  // container from here takes that app out of routing.
  { method: 'get', path: '/apps/listrunningapps', cache: '15 seconds', auth: ANYONE, module: appQueryService, fn: 'listRunningAppsApi' },
  // Read by peers mid-election. Both are unauthenticated, and the API has no rate
  // limiting, so neither may do unbounded backend work per request.
  //
  // heldcomponents still lists docker containers: a component's commitment is
  // in-memory and a FluxOS restart drops it while the container keeps running, so
  // docker is the only thing that answers for a primary that outlived the process
  // holding its intent. Cached at one second - long enough to bound an anonymous
  // caller to one docker call a second, short enough to be meaningless against the
  // tens of seconds this exists to cover. The cache keys on the request URL, so
  // that bound holds only while the URL is the endpoint and nothing else: without
  // the guard a caller varies a parameter and every request is a fresh miss.
  { method: 'get', path: '/apps/heldcomponents', guards: ['rejectQueryParameters'], cache: '1 second', auth: ANYONE, module: appQueryService, fn: 'heldComponents' },
  // The same list signed for the caller, over the challenge its body carries, so
  // the caller can show that the node it dialled is the node that answered. Not
  // cached here: each answer is for one call, and the handler bounds the docker
  // read behind it instead.
  { method: 'post', path: '/apps/heldcomponents', guards: ['requireOwnIdentityHoldingNothingWhenOut'], auth: ANYONE, module: appQueryService, fn: 'heldComponentsAnswer' },
  // Asked by another holder of an app before it goes down for the app's update: what this node is
  // doing for that update, from one database read, signed over the challenge the body carries.
  { method: 'post', path: '/apps/updatestate', guards: ['requireOwnIdentity'], auth: ANYONE, module: updatePeers, fn: 'updateStateAnswer' },
  // Another holder of an app this node holds sends the entries it passes on (neighbourMesh).
  { method: 'post', path: '/apps/holderentries', guards: ['requireNetworkState', 'requireOwnIdentity'], auth: fluxNode([]), module: neighbourMesh, fn: 'holderEntriesAnswer' },
  // Another holder of an app this node holds says this node is its neighbour, and catches up.
  { method: 'post', path: '/apps/neighbour', guards: ['requireNetworkState', 'requireOwnIdentity'], auth: fluxNode([]), module: neighbourMesh, fn: 'neighbourAnswer' },
  // promotedfolders needs no cache: it is served from the set the syncthing monitor
  // already refreshes each pass, so the request touches nothing. Guarded on the
  // same terms as its neighbour - it takes no parameters either, and the two are
  // read by the same callers on the same path.
  { method: 'get', path: '/apps/promotedfolders', guards: ['rejectQueryParameters'], auth: ANYONE, module: appQueryService, fn: 'promotedFolders' },
  // The same answer with what each receive-only folder HOLDS, which is a size and a
  // last-write time per app and therefore the tenant's: for a Flux node or the flux
  // team. POST because a signature needs a body to be over. Signed back over the
  // challenge the body carries, as heldcomponents is.
  { method: 'post', path: '/apps/promotedfolderholdings', guards: ['requireNetworkState', 'requireOwnIdentityHoldingNothingWhenOut'], auth: fluxNode([Privilege.FLUX_TEAM]), module: appQueryService, fn: 'promotedFolderHoldings' },
  // The open answer to anyone, and the holdings to a Flux node that signs. REMOVE when
  // the FluxOS version floor is raised to the release that asks promotedfolderholdings:
  // older nodes ask here.
  { method: 'post', path: '/apps/promotedfolders', guards: ['requireNetworkState', 'requireOwnIdentityHoldingNothingWhenOut'], auth: { privilege: PUBLIC, nodeForms: [NodeForm.ADDRESSED], teamApproval: false }, module: appQueryService, fn: 'promotedFoldersSigned' },
  // A node holding the folder's app asks about its items, or the flux team does.
  { method: 'post', path: '/apps/folderrecords', guards: ['requireNetworkState', 'requireOwnIdentity'], auth: fluxNode([Privilege.FLUX_TEAM], undefined, { nodeHolds: 'folder' }), module: appQueryService, fn: 'folderRecords' },
  { method: 'post', path: '/apps/foldergeneration', guards: ['requireNetworkState', 'requireOwnIdentity'], auth: fluxNode([Privilege.FLUX_TEAM], undefined, { nodeHolds: 'folder' }), module: folderGeneration, fn: 'folderGeneration' },
  { method: 'get', path: '/apps/listallapps', cache: '30 seconds', auth: ANYONE, module: appQueryService, fn: 'listAllAppsApi' },
  // Answers the flux team, so it takes no cache: apicache keys an entry on the
  // request URL alone and serves it before the handler runs, which would hand
  // one authorised answer to every caller after it.
  { method: 'get', path: '/apps/listappsimages', auth: TEAM, module: appInspector, fn: 'listAppsImagesApi' },
  { method: 'get', path: '/apps/installedapps/:appname?', cache: { duration: '30 seconds', query: ['appname'] }, auth: ANYONE, module: appQueryService, fn: 'installedApps' },
  { method: 'get', path: '/apps/availableapps', cache: '30 seconds', auth: ANYONE, module: registryManager, fn: 'availableApps' },
  { method: 'get', path: '/apps/fluxusage', cache: '30 seconds', auth: ANYONE, module: resourceQueryService, fn: 'fluxUsage' },
  { method: 'get', path: '/apps/appsresources', cache: '30 seconds', auth: ANYONE, module: resourceQueryService, fn: 'appsResourcesApi' },
  { method: 'get', path: '/apps/registrationinformation', cache: '30 seconds', auth: ANYONE, module: registryManager, fn: 'registrationInformation' },
  { method: 'get', path: '/apps/temporarymessages/:hash?', cache: { duration: '5 seconds', query: ['hash'] }, auth: ANYONE, module: messageVerifier, fn: 'getAppsTemporaryMessages' },
  { method: 'get', path: '/apps/permanentmessages/:hash?/:owner?/:appname?', cache: { duration: '15 minutes', query: ['appname', 'hash', 'owner'], group: REGISTRY_CACHE_GROUP }, limit: 'permanentMessageQuery', auth: ANYONE, module: messageVerifier, fn: 'getAppsPermanentMessages' },
  // Each app's newest message, of an owner's apps or of one app: small, and keyed on the path alone.
  // Public, as the messages are; answered once the registry is current, as an answer from an
  // incomplete message store cannot be told from a complete one.
  { method: 'get', path: '/apps/newestspecifications/owner/:owner', guards: ['rejectQueryParameters', 'requireRegistryReady'], cache: '30 seconds', auth: ANYONE, module: messageVerifier, fn: 'getNewestAppSpecifications' },
  { method: 'get', path: '/apps/newestspecifications/app/:appname', guards: ['rejectQueryParameters', 'requireRegistryReady'], cache: '30 seconds', auth: ANYONE, module: messageVerifier, fn: 'getNewestAppSpecifications' },
  // Streamed from the database as it is read, so it takes no cache: an entry would hold the whole
  // body in memory.
  { method: 'get', path: '/apps/permanentmessagesbyheight', limit: 'permanentMessageLog', auth: ANYONE, module: permanentMessageLog, fn: 'getPermanentMessagesByHeightAPI' },
  { method: 'get', path: '/apps/globalappsspecifications/:hash?/:owner?/:appname?', guards: ['requireRegistryReady'], cache: { duration: '15 minutes', query: ['appname', 'hash', 'owner'], group: REGISTRY_CACHE_GROUP }, auth: ANYONE, module: registryManager, fn: 'getGlobalAppsSpecifications' },
  { method: 'get', path: '/apps/latestspecificationversion', cache: '5 minutes', auth: ANYONE, module: appQueryService, fn: 'getlatestApplicationSpecificationAPI' },
  // The owner alone: it hands back the whole stored specification,
  // environmentParameters and repoauth included, encrypted to a session key the
  // caller supplies.
  { method: 'get', path: '/apps/updatetolatestspecs/:appname', auth: APP_OWNER, module: registryManager, fn: 'updateApplicationSpecificationAPI' },
  // An enterprise app's specification decrypted is its owner's alone: a partly
  // redacted one written back as an update would blank its secrets. Registered ahead
  // of the route below, which never decrypts. The `/true` path flag is to become an
  // endpoint of its own, with the frontend, both MCP servers and games-website.
  { method: 'get', path: '/apps/appspecifications/:appname/true', guards: ['requireRegistryReady'], auth: APP_OWNER, module: registryManager, fn: 'getApplicationSpecificationDecryptedAPI' },
  { method: 'get', path: '/apps/appspecifications/:appname/:decrypt?', guards: ['requireRegistryReady'], auth: ANYONE, module: registryManager, fn: 'getApplicationSpecificationAPI' },
  // Component names and their election mode, for the flux team: an owner reads
  // the specification itself, and the node operator is not a party to a
  // customer's app.
  { method: 'get', path: '/apps/appcomponentnames/:appname?', guards: ['requireRegistryReady'], auth: TEAM, module: registryManager, fn: 'getApplicationComponentNamesAPI' },
  { method: 'get', path: '/apps/appowner/:appname?', guards: ['requireRegistryReady'], cache: { duration: '15 minutes', query: ['appname'], group: REGISTRY_CACHE_GROUP }, auth: ANYONE, module: registryManager, fn: 'getApplicationOwnerAPI' },
  { method: 'get', path: '/apps/apporiginalowner/:appname?', cache: { duration: '15 minutes', query: ['appname'], group: REGISTRY_CACHE_GROUP }, auth: ANYONE, module: appQueryService, fn: 'getApplicationOriginalOwner' },
  { method: 'get', path: '/apps/messagescount/:appowner?', cache: { duration: '30 seconds', query: ['appowner'] }, auth: ANYONE, module: appQueryService, fn: 'getAppsMessagesCount' },
  { method: 'get', path: '/apps/hashes', cache: '30 seconds', auth: ANYONE, module: registryManager, fn: 'getAppHashes' },
  { method: 'get', path: '/apps/registrystatus', guards: ['rejectQueryParameters'], cache: '10 seconds', auth: ANYONE, module: registryManager, fn: 'getRegistryStatus' },
  { method: 'get', path: '/apps/location/:appname?', guards: ['requireLocationsReady'], cache: { duration: '30 seconds', query: ['appname'] }, auth: ANYONE, module: registryManager, fn: 'getAppsLocation' },
  { method: 'get', path: '/apps/locations', guards: ['requireLocationsReady'], cache: '30 seconds', auth: ANYONE, module: registryManager, fn: 'getAppsLocations' },
  { method: 'get', path: '/apps/installinglocation/:appname?', guards: ['requireInstallingLocationsReady'], cache: { duration: '30 seconds', query: ['appname'] }, auth: ANYONE, module: registryManager, fn: 'getAppInstallingLocation' },
  { method: 'get', path: '/apps/installinglocations', guards: ['requireInstallingLocationsReady'], cache: '30 seconds', auth: ANYONE, module: appQueryService, fn: 'getAppsInstallingLocations' },
  { method: 'get', path: '/apps/installingerrorslocation/:appname?', guards: ['requireInstallErrorsReady'], cache: { duration: '30 seconds', query: ['appname'] }, auth: ANYONE, module: registryManager, fn: 'getAppInstallingErrorsLocation' },
  { method: 'get', path: '/apps/installingerrorslocations', guards: ['requireInstallErrorsReady'], cache: '30 seconds', auth: ANYONE, module: registryManager, fn: 'getAppsInstallingErrorsLocations' },
  { method: 'post', path: '/apps/calculateprice', bodyLimit: SPEC_BODY_LIMIT, guards: ['refuseBannedCaller'], auth: ANYONE, module: appSpecHelpers, fn: 'getAppPrice' }, // returns price in flux for both new registration of app and update of app
  { method: 'post', path: '/apps/calculatefiatandfluxprice', bodyLimit: SPEC_BODY_LIMIT, guards: ['refuseBannedCaller'], auth: ANYONE, module: appSpecHelpers, fn: 'getAppFiatAndFluxPrice' }, // returns price in usd and flux for both new registration of app and update of app
  { method: 'get', path: '/apps/whitelistedrepositories', cache: '30 seconds', auth: ANYONE, module: generalService, fn: 'whitelistedRepositories' }, // deprecated: whitelist retired, always returns []
  { method: 'post', path: '/apps/verifyappregistrationspecifications', bodyLimit: SPEC_BODY_LIMIT, guards: ['refuseBannedCaller'], auth: ANYONE, module: appValidator, fn: 'verifyAppRegistrationParameters' }, // returns formatted app specifications
  { method: 'post', path: '/apps/verifyappupdatespecifications', bodyLimit: SPEC_BODY_LIMIT, guards: ['refuseBannedCaller'], auth: ANYONE, module: appValidator, fn: 'verifyAppUpdateApi' }, // returns formatted app specifications
  { method: 'post', path: '/apps/placementfeasibility', guards: ['refuseBannedCaller'], auth: SIGNED_IN, module: placementFeasibility, fn: 'placementFeasibilityAPI' }, // fault domains and per-domain instance share for a prospective spec
  { method: 'get', path: '/apps/placementlocations', guards: ['rejectQueryParameters'], cache: '30 seconds', auth: ANYONE, module: placementFeasibility, fn: 'placementLocationsAPI' }, // node, fault-domain and tier counts per continent/country
  { method: 'get', path: '/apps/deploymentinformation', cache: '30 seconds', auth: ANYONE, module: deploymentInfoService, fn: 'deploymentInformation' },
  { method: 'get', path: '/apps/enterprisenodes', cache: '30 seconds', auth: ANYONE, module: enterpriseNodesService, fn: 'getEnterpriseNodesAPI' },
  { method: 'get', path: '/apps/getappspecsusdprice', cache: '30 minutes', auth: ANYONE, module: deploymentInfoService, fn: 'getAppSpecsUSDPrice' },
  { method: 'get', path: '/apps/tamperingevents/:appname?', cache: { duration: '30 seconds', query: ['appname', 'limit'] }, auth: ANYONE, module: appTamperingDetectionService, fn: 'getEvents' },
  // app.get('/explorer/allutxos', (req, res) => {
  //   explorerService.getAllUtxos(req, res);
  // });
  // app.get('/explorer/alladdresseswithtransactions', (req, res) => {
  //   explorerService.getAllAddressesWithTransactions(req, res);
  // });
  // app.get('/explorer/alladdresses', (req, res) => {
  //   explorerService.getAllAddresses(req, res);
  // });
  { method: 'get', path: '/explorer/transactions/:address?/:start?/:end?', cache: { duration: '30 seconds', query: ['address', 'end', 'start'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: explorerService, fn: 'getAddressTransactions' },
  { method: 'get', path: '/explorer/balance/:address?', cache: { duration: '30 seconds', query: ['address'] }, limit: 'publicDaemonQuery', auth: ANYONE, module: explorerService, fn: 'getAddressBalance' },
  { method: 'get', path: '/explorer/scannedheight', cache: '30 seconds', auth: ANYONE, module: explorerService, fn: 'getScannedHeight' },
  // app.get('/explorer/fusion/coinbase/all', cache('30 seconds'), (req, res) => {
  //   explorerService.getAllFusionCoinbase(req, res);
  // });
  { method: 'get', path: '/explorer/fusion/coinbase/:address?', cache: '30 seconds', auth: ANYONE, module: explorerService, fn: 'getAddressFusionCoinbase' }, // deprecated
  // GET PROTECTED API - Node operator or flux team level
  { method: 'get', path: '/daemon/prioritisetransaction/:txid?/:prioritydelta?/:feedelta?', auth: TEAM_CHANGE, module: daemonServiceMiningRpcs, fn: 'prioritiseTransaction' },
  // GET PROTECTED API - User level
  { method: 'get', path: '/id/loggedsessions', auth: SIGNED_IN, module: idService, fn: 'loggedSessions' },
  { method: 'get', path: '/id/logoutcurrentsession', auth: SIGNED_IN, module: idService, fn: 'logoutCurrentSession' },
  { method: 'get', path: '/id/logoutallsessions', auth: SIGNED_IN, module: idService, fn: 'logoutAllSessions' },
  { method: 'get', path: '/zelid/loggedsessions', auth: SIGNED_IN, module: idService, fn: 'loggedSessions' }, // DEPRECATED
  { method: 'get', path: '/zelid/logoutcurrentsession', auth: SIGNED_IN, module: idService, fn: 'logoutCurrentSession' }, // DEPRECATED
  { method: 'get', path: '/zelid/logoutallsessions', auth: SIGNED_IN, module: idService, fn: 'logoutAllSessions' }, // DEPRECATED
  { method: 'get', path: '/benchmark/getstatus', cache: '30 seconds', auth: ANYONE, module: benchmarkService, fn: 'getStatus' },
  { method: 'get', path: '/benchmark/help/:command?', cache: { duration: '1 hour', query: ['command'] }, auth: ANYONE, module: benchmarkService, fn: 'help' },
  { method: 'get', path: '/benchmark/getbenchmarks', cache: '30 seconds', auth: ANYONE, module: benchmarkService, fn: 'getBenchmarks' },
  { method: 'get', path: '/benchmark/getstoredbenchmark', cache: '1 hour', auth: ANYONE, module: benchmarkService, fn: 'getStoredBenchmark' },
  { method: 'get', path: '/benchmark/getinfo', cache: '30 seconds', auth: ANYONE, module: benchmarkService, fn: 'getInfo' },
  { method: 'get', path: '/syncthing/deviceid', cache: '30 seconds', auth: ANYONE, module: syncthingService, fn: 'getDeviceIdApi' },
  // BACKUP & RESTORE
  { method: 'get', path: '/backup/getvolumedataofcomponent/:appname?/:component?/:multiplier?/:decimal?/:fields?', auth: app('view', false), module: backupRestoreService, fn: 'getVolumeDataOfComponent' },
  { method: 'get', path: '/backup/getremotefilesize/:fileurl?/:multiplier?/:decimal?/:number?/:appname?', auth: app('view', false), module: backupRestoreService, fn: 'getRemoteFileSize' },
  { method: 'get', path: '/backup/getlocalbackuplist/:path?/:multiplier?/:decimal?/:number?/:appname?', auth: app('view', false), module: backupRestoreService, fn: 'getLocalBackupList' },
  { method: 'get', path: '/backup/removebackupfile/:filepath?/:appname?', auth: app('files', true), module: backupRestoreService, fn: 'removeBackupFile' },
  { method: 'get', path: '/backup/downloadlocalfile/:filepath?/:appname?', auth: download('files'), module: backupRestoreService, fn: 'downloadLocalFile' },
  { method: 'post', path: '/apps/appendbackuptask', auth: app('files', true), module: advancedWorkflows, fn: 'appendBackupTask' },
  { method: 'post', path: '/apps/appendrestoretask', auth: app('files', true), module: advancedWorkflows, fn: 'appendRestoreTask' },
  { method: 'post', path: '/ioutils/fileupload/:type?/:appname?/:component?/:folder?/:filename?', upload: true, guards: ['requireBootSettled'], auth: app('files', true), module: fileSystemManager, fn: 'uploadAppsFiles' },
  // GET PROTECTED API - Fluxnode Owner
  { method: 'get', path: '/daemon/listfluxnodeconf/:filter?', auth: OPERATOR, module: daemonServiceNodeRpcs, fn: 'listFluxNodeConf' },
  { method: 'get', path: '/daemon/listzelnodeconf/:filter?', auth: OPERATOR, module: daemonServiceNodeRpcs, fn: 'listFluxNodeConf' }, // DEPRECATED
  { method: 'get', path: '/daemon/getfluxnodeoutputs', auth: OPERATOR, module: daemonServiceNodeRpcs, fn: 'getFluxNodeOutputs' },
  { method: 'get', path: '/daemon/getzelnodeoutputs', auth: OPERATOR, module: daemonServiceNodeRpcs, fn: 'getFluxNodeOutputs' }, // DEPRECATED
  { method: 'get', path: '/daemon/getaddednodeinfo/:dns?/:node?', auth: OPERATOR, module: daemonServiceNetworkRpcs, fn: 'getAddedNodeInfo' },
  { method: 'get', path: '/id/loggedusers', auth: OPERATOR, module: idService, fn: 'loggedUsers' },
  { method: 'get', path: '/id/activeloginphrases', auth: OPERATOR, module: idService, fn: 'activeLoginPhrases' },
  { method: 'get', path: '/id/logoutallusers', auth: OPERATOR, module: idService, fn: 'logoutAllUsers' },
  { method: 'get', path: '/zelid/loggedusers', auth: OPERATOR, module: idService, fn: 'loggedUsers' }, // DEPRECATED
  { method: 'get', path: '/zelid/activeloginphrases', auth: OPERATOR, module: idService, fn: 'activeLoginPhrases' }, // DEPRECATED
  { method: 'get', path: '/zelid/logoutallusers', auth: OPERATOR, module: idService, fn: 'logoutAllUsers' }, // DEPRECATED
  // GET PROTECTED API - FluxTeam
  { method: 'get', path: '/daemon/start', auth: TEAM_CHANGE, module: fluxService, fn: 'startDaemon' },
  { method: 'get', path: '/daemon/restart', auth: TEAM_CHANGE, module: fluxService, fn: 'restartDaemon' },
  { method: 'get', path: '/daemon/ping', auth: OPERATOR_OR_TEAM, module: daemonServiceNetworkRpcs, fn: 'ping' }, // we do not want this to be issued by anyone.
  { method: 'get', path: '/daemon/startbenchmark', auth: TEAM_CHANGE, module: fluxService, fn: 'startBenchmarkByDaemon' },
  { method: 'get', path: '/daemon/stopbenchmark', auth: TEAM_CHANGE, module: fluxService, fn: 'stopBenchmarkByDaemon' },
  { method: 'get', path: '/flux/startbenchmark', auth: TEAM_CHANGE, module: fluxService, fn: 'startBenchmark' },
  { method: 'get', path: '/flux/restartbenchmark', auth: TEAM_CHANGE, module: fluxService, fn: 'restartBenchmark' },
  { method: 'get', path: '/flux/startdaemon', auth: TEAM_CHANGE, module: fluxService, fn: 'startDaemon' },
  { method: 'get', path: '/flux/restartdaemon', auth: TEAM_CHANGE, module: fluxService, fn: 'restartDaemon' },
  // What this node reports it is running, read from the working tree it was deployed
  // from. A diagnostic for whoever switches the branch below, and only that: it is the
  // node's own account of itself, so it answers what is on disk rather than settling
  // whether that is what should be there.
  { method: 'get', path: '/flux/currentbranch', auth: TEAM, module: fluxService, fn: 'getCurrentBranchApi' },
  { method: 'get', path: '/flux/currentcommitid', auth: TEAM, module: fluxService, fn: 'getCurrentCommitIdApi' },
  { method: 'get', path: '/flux/entermaster', auth: TEAM_CHANGE, module: fluxService, fn: 'enterMasterApi' },
  { method: 'get', path: '/flux/enterdevelopment', auth: TEAM_CHANGE, module: fluxService, fn: 'enterDevelopmentApi' },
  { method: 'get', path: '/flux/updateflux', auth: TEAM_CHANGE, module: fluxService, fn: 'updateFlux' }, // method shall be called only if flux version is obsolete.
  { method: 'get', path: '/flux/softupdateflux', auth: TEAM_CHANGE, module: fluxService, fn: 'softUpdateFluxApi' }, // method shall be called only if flux version is obsolete.
  { method: 'get', path: '/flux/softupdatefluxinstall', auth: TEAM_CHANGE, module: fluxService, fn: 'softUpdateFluxInstallApi' }, // method shall be called only if flux version is obsolete.
  { method: 'get', path: '/flux/hardupdateflux', auth: TEAM_CHANGE, module: fluxService, fn: 'hardUpdateFlux' }, // method shall be called only if flux version is obsolete and updatezeflux is not working correctly
  { method: 'get', path: '/flux/rebuildui', auth: TEAM_CHANGE, module: fluxService, fn: 'rebuildUi' },
  { method: 'get', path: '/flux/updatedaemon', auth: TEAM_CHANGE, module: fluxService, fn: 'updateDaemon' }, // method shall be called only if daemon version is obsolete
  { method: 'get', path: '/flux/updatebenchmark', auth: TEAM_CHANGE, module: fluxService, fn: 'updateBenchmark' }, // method shall be called only if benchamrk version is obsolete
  { method: 'get', path: '/flux/daemondebug', auth: OPERATOR_OR_TEAM, module: fluxService, fn: 'daemonDebug' },
  { method: 'get', path: '/flux/benchmarkdebug', auth: OPERATOR_OR_TEAM, module: fluxService, fn: 'benchmarkDebug' },
  { method: 'get', path: '/flux/taildaemondebug', auth: OPERATOR_OR_TEAM, module: fluxService, fn: 'tailDaemonDebug' },
  { method: 'get', path: '/flux/tailbenchmarkdebug', auth: OPERATOR_OR_TEAM, module: fluxService, fn: 'tailBenchmarkDebug' },
  { method: 'get', path: '/flux/errorlog', auth: OPERATOR_OR_TEAM, module: fluxService, fn: 'fluxErrorLog' },
  { method: 'get', path: '/flux/warnlog', auth: OPERATOR_OR_TEAM, module: fluxService, fn: 'fluxWarnLog' },
  { method: 'get', path: '/flux/debuglog', auth: OPERATOR_OR_TEAM, module: fluxService, fn: 'fluxDebugLog' },
  { method: 'get', path: '/flux/infolog', auth: OPERATOR_OR_TEAM, module: fluxService, fn: 'fluxInfoLog' },
  { method: 'get', path: '/flux/tailerrorlog', auth: OPERATOR_OR_TEAM, module: fluxService, fn: 'tailFluxErrorLog' },
  { method: 'get', path: '/flux/tailwarnlog', auth: OPERATOR_OR_TEAM, module: fluxService, fn: 'tailFluxWarnLog' },
  { method: 'get', path: '/flux/taildebuglog', auth: OPERATOR_OR_TEAM, module: fluxService, fn: 'tailFluxDebugLog' },
  { method: 'get', path: '/flux/tailinfolog', auth: OPERATOR_OR_TEAM, module: fluxService, fn: 'tailFluxInfoLog' },
  { method: 'get', path: '/flux/broadcastmessage/:data?', auth: TEAM_CHANGE, module: fluxCommunicationMessagesSender, fn: 'broadcastMessageFromUser' },
  { method: 'get', path: '/flux/broadcastmessagetooutgoing/:data?', auth: TEAM_CHANGE, module: fluxCommunicationMessagesSender, fn: 'broadcastMessageToOutgoingFromUser' },
  { method: 'get', path: '/flux/broadcastmessagetoincoming/:data?', auth: TEAM_CHANGE, module: fluxCommunicationMessagesSender, fn: 'broadcastMessageToIncomingFromUser' },
  { method: 'get', path: '/flux/addpeer/:ip?', auth: TEAM_CHANGE, module: fluxCommunication, fn: 'addPeer' },
  { method: 'get', path: '/flux/removepeer/:ip?', auth: TEAM_CHANGE, module: fluxCommunication, fn: 'removePeer' },
  { method: 'get', path: '/flux/addoutgoingpeer/:ip?', guards: ['requireOwnIdentity'], auth: ANYONE, module: fluxCommunication, fn: 'addOutgoingPeer' },
  { method: 'get', path: '/flux/removeincomingpeer/:ip?', auth: TEAM_CHANGE, module: fluxCommunication, fn: 'removeIncomingPeer' },
  { method: 'get', path: '/flux/startdiscovery', auth: TEAM_CHANGE, module: fluxCommunication, fn: 'startDiscoveryApi' },
  { method: 'get', path: '/flux/allowport/:port?', auth: TEAM_CHANGE, module: fluxNetworkHelper, fn: 'allowPortApi' },
  { method: 'get', path: '/flux/checkcommunication', auth: ANYONE, module: fluxNetworkHelper, fn: 'isCommunicationEstablished' },
  { method: 'get', path: '/flux/uptime', cache: '30 seconds', auth: ANYONE, module: fluxNetworkHelper, fn: 'fluxUptime' },
  { method: 'get', path: '/flux/systemuptime', cache: '30 seconds', auth: ANYONE, module: fluxNetworkHelper, fn: 'fluxSystemUptime' },
  { method: 'get', path: '/flux/clockdrift', cache: '30 seconds', auth: ANYONE, module: fluxNetworkHelper, fn: 'clockDrift' },
  { method: 'get', path: '/flux/backendfolder', guards: ['isLocal'], auth: ANYONE, module: fluxService, fn: 'fluxBackendFolder' },
  { method: 'get', path: '/flux/mapport/:port?', auth: TEAM_CHANGE, module: upnpService, fn: 'mapPortApi' },
  { method: 'get', path: '/flux/unmapport/:port?', auth: TEAM_CHANGE, module: upnpService, fn: 'removeMapPortApi' },
  { method: 'get', path: '/flux/getmap', auth: OPERATOR_OR_TEAM, module: upnpService, fn: 'getMapApi' },
  { method: 'get', path: '/flux/getip', auth: OPERATOR_OR_TEAM, module: upnpService, fn: 'getIpApi' },
  { method: 'get', path: '/flux/getgateway', auth: OPERATOR_OR_TEAM, module: upnpService, fn: 'getGatewayApi' },
  { method: 'get', path: '/flux/isarcaneos', cache: '1 day', auth: ANYONE, module: fluxService, fn: 'isArcaneOs' },
  { method: 'get', path: '/benchmark/start', auth: TEAM_CHANGE, module: fluxService, fn: 'startBenchmark' },
  { method: 'get', path: '/benchmark/restart', auth: TEAM_CHANGE, module: fluxService, fn: 'restartBenchmark' },
  { method: 'get', path: '/benchmark/restartnodebenchmarks', auth: TEAM_CHANGE, module: benchmarkService, fn: 'restartNodeBenchmarks' },
  { method: 'get', path: '/explorer/reindex/:reindexapps?', auth: TEAM_CHANGE, module: explorerService, fn: 'reindexExplorer' },
  { method: 'get', path: '/explorer/start', auth: TEAM_CHANGE, module: explorerService, fn: 'startBlockProcessing' },
  { method: 'get', path: '/explorer/restart', auth: TEAM_CHANGE, module: explorerService, fn: 'restartBlockProcessing' },
  { method: 'get', path: '/explorer/stop', auth: TEAM_CHANGE, module: explorerService, fn: 'stopBlockProcessing' },
  { method: 'get', path: '/explorer/rescan/:blockheight?/:rescanapps?', auth: TEAM_CHANGE, module: explorerService, fn: 'rescanExplorer' },
  { method: 'get', path: '/apps/checkhashes', auth: TEAM_CHANGE, module: appHashSyncService, fn: 'triggerAppHashesCheckAPI' },
  { method: 'get', path: '/apps/requestmessage/:hash', auth: TEAM_CHANGE, module: messageVerifier, fn: 'requestAppMessageAPI' },
  // Whether each component of an app exists and runs here, why one does not, since when, and its health.
  { method: 'get', path: '/apps/componentstates/:appname?', auth: app('view', false), module: appController, fn: 'componentStates' },
  // App-control routes run alwaysRespond before requireBootSettled, so the boot
  // gate's 503 also carries Cache-Control: no-store.
  { method: 'get', path: '/apps/appstart/:appname?/:global?', guards: ['alwaysRespond', 'requireBootSettled'], auth: app('control', true), module: appController, fn: 'appStart' },
  { method: 'get', path: '/apps/appstop/:appname?/:global?', guards: ['alwaysRespond', 'requireBootSettled'], auth: app('control', true), module: appController, fn: 'appStop' },
  { method: 'get', path: '/apps/apprestart/:appname?/:global?', guards: ['alwaysRespond', 'requireBootSettled'], auth: app('control', true), module: appController, fn: 'appRestart' },
  // No :global - a kill is deliberately per-node. Its privilege is the same as
  // its siblings' above: every run-state verb asks for appownerorfluxteam, so
  // the node operator can order none of them on an app they only host.
  { method: 'get', path: '/apps/appkill/:appname?', guards: ['alwaysRespond', 'requireBootSettled'], auth: app('control', true), module: appController, fn: 'appKill' },
  { method: 'get', path: '/apps/apppause/:appname?/:global?', guards: ['alwaysRespond', 'requireBootSettled'], auth: app(undefined, true), module: appController, fn: 'appPause' },
  { method: 'get', path: '/apps/appunpause/:appname?/:global?', guards: ['alwaysRespond', 'requireBootSettled'], auth: app(undefined, true), module: appController, fn: 'appUnpause' },
  { method: 'get', path: '/apps/apptop/:appname?', auth: app('view', false), module: appInspector, fn: 'appTop' },
  { method: 'get', path: '/apps/applog/:appname?/:lines?', auth: app('view', false), module: appInspector, fn: 'appLog' },
  { method: 'get', path: '/apps/applogpolling/:appname?/:lines?/:since?', auth: app('view', false), module: appInspector, fn: 'appLogPolling' },
  { method: 'get', path: '/apps/appinspect/:appname?', auth: app('view', false), module: appInspector, fn: 'appInspect' },
  { method: 'get', path: '/apps/appstats/:appname?', auth: app('view', false), module: appInspector, fn: 'appStats' },
  { method: 'get', path: '/apps/appmonitor/:appname?/:range?', auth: app('view', false), module: appInspector, fn: 'appMonitorAPI' },
  { method: 'get', path: '/apps/appchanges/:appname?', auth: app('view', false), module: appInspector, fn: 'appChanges' },
  // What runs inside an app's containers is the owner's, or a delegate's with console: never the
  // flux team's.
  { method: 'post', path: '/apps/appexec', auth: Object.freeze({ privilege: Privilege.INSTALLED_APP_OWNER, app: 'appname', scope: 'console', teamApproval: false }), module: appInspector, fn: 'appExec' },
  { method: 'get', path: '/apps/appremove/:appname?/:force?/:global?', guards: ['alwaysRespond', 'requireBootSettled'], auth: app('control', true), module: appUninstaller, fn: 'removeAppLocallyApi' },
  // Placing an app is the spawner's decision, not the node operator's. An app not
  // yet paid for is tried through testappinstall, which tears it down again and
  // never announces it.
  { method: 'get', path: '/apps/installapplocally/:appname?', guards: ['requireBootSettled', 'requirePolicyReady', 'requireUpnpKnown'], auth: TEAM_CHANGE, module: appInstaller, fn: 'installAppLocally' },
  // Testing an app on a node: the flux team any app; its owner an app not yet paid for,
  // addressed by the hash of the message they sign. Placing a registered app by name is
  // not the node operator's call: the new instance would sync the customer's data to
  // hardware the operator controls.
  { method: 'get', path: '/apps/testappinstall/:appname?', guards: ['refuseBannedCaller', 'requireBootSettled', 'requirePolicyReady', 'requireUpnpKnown'], auth: { privilege: [Privilege.FLUX_TEAM, Privilege.USER], signs: 'appname', teamApproval: false }, module: appInstaller, fn: 'testAppInstall' },
  { method: 'get', path: '/apps/createfluxnetwork', auth: TEAM_CHANGE, module: systemIntegration, fn: 'createFluxNetworkAPI' },
  { method: 'get', path: '/apps/rescanglobalappsinformation/:blockheight?/:removelastinformation?', auth: TEAM_CHANGE, module: registryManager, fn: 'rescanGlobalAppsInformationAPI' },
  { method: 'get', path: '/apps/reindexglobalappsinformation', auth: TEAM_CHANGE, module: registryManager, fn: 'reindexGlobalAppsInformationAPI' },
  { method: 'get', path: '/apps/reindexglobalappslocation', auth: TEAM_CHANGE, module: registryManager, fn: 'reindexGlobalAppsLocationAPI' },
  { method: 'get', path: '/apps/redeploy/:appname?/:force?/:global?', guards: ['alwaysRespond', 'requireBootSettled', 'requirePolicyReady'], auth: app('control', true), module: advancedWorkflows, fn: 'redeployAPI' },
  { method: 'get', path: '/apps/redeploycomponent/:appname?/:component?/:force?', guards: ['alwaysRespond', 'requireBootSettled', 'requirePolicyReady'], auth: app('control', true), module: advancedWorkflows, fn: 'redeployComponentAPI' },
  { method: 'get', path: '/apps/reconstructhashes', auth: TEAM_CHANGE, module: registryManager, fn: 'reconstructAppMessagesHashCollectionAPI' },
  // alwaysRespond, like the other retired routes: the body is byte-identical on
  // every call, so express fingerprints it with a strong ETag and any caller that
  // revalidates gets an empty 304 from the second call on. Explaining why the
  // endpoint stopped working is the only job these routes have left, and a repeat
  // caller could never read the explanation.
  { method: 'get', path: '/apps/startmonitoring/:appname?', guards: ['alwaysRespond'], auth: ANYONE, module: monitoringOrchestrator, fn: 'startAppMonitoringAPI' },
  { method: 'get', path: '/apps/stopmonitoring/:appname?/:deletedata?', guards: ['alwaysRespond'], auth: ANYONE, module: monitoringOrchestrator, fn: 'stopAppMonitoringAPI' },
  { method: 'get', path: '/apps/appmonitorstream/:appname?', guards: ['alwaysRespond'], auth: ANYONE, module: monitoringOrchestrator, fn: 'appMonitorStreamAPI' },
  { method: 'get', path: '/syncthing/metrics', auth: TEAM, module: syncthingService, fn: 'getSyncthingMetrics' },
  { method: 'get', path: '/syncthing/metrics/health', auth: TEAM, module: syncthingService, fn: 'getSyncthingHealthSummary' },
  { method: 'get', path: '/syncthing/metrics/history/:limit?', auth: TEAM, module: syncthingService, fn: 'getSyncthingMetricsHistory' },
  { method: 'get', path: '/syncthing/peer/diagnostics', auth: TEAM, module: syncthingService, fn: 'getPeerSyncDiagnosticsApi' },
  // POST PUBLIC methods route
  { method: 'post', path: '/id/verifylogin', form: true, auth: ANYONE, module: idService, fn: 'verifyLogin' },
  { method: 'post', path: '/id/providesign', form: true, bodyLimit: SPEC_BODY_LIMIT, auth: ANYONE, module: idService, fn: 'provideSign' },
  { method: 'post', path: '/id/checkprivilege', form: true, auth: REPORTS_PRIVILEGE, module: idService, fn: 'checkLoggedUser' },
  { method: 'post', path: '/session/revoke', limit: 'sessionRevocation', auth: ANYONE, module: sessionRevocations, fn: 'postRevocation' },
  { method: 'post', path: '/apps/instruction', guards: ['requireRegistryReady'], auth: ANYONE, module: appInstructions, fn: 'postInstruction' },
  { method: 'get', path: '/apps/instructions/:appname', guards: ['requireRegistryReady', 'requireInstructionsReady'], auth: ANYONE, module: appInstructions, fn: 'getInstructions' },
  { method: 'get', path: '/session/revocation/:fluxid', auth: ANYONE, module: sessionRevocations, fn: 'getGrantRevocation' },
  { method: 'post', path: '/zelid/verifylogin', form: true, auth: ANYONE, module: idService, fn: 'verifyLogin' }, // DEPRECATED
  { method: 'post', path: '/zelid/providesign', form: true, bodyLimit: SPEC_BODY_LIMIT, auth: ANYONE, module: idService, fn: 'provideSign' }, // DEPRECATED
  { method: 'post', path: '/zelid/checkprivilege', form: true, auth: REPORTS_PRIVILEGE, module: idService, fn: 'checkLoggedUser' }, // DEPRECATED
  // The rendezvous a wallet posts to, addressed by the sites that open it.
  { method: 'get', path: '/payment/paymentrequest', auth: ANYONE, module: paymentRelayService, fn: 'paymentRequest' },
  { method: 'post', path: '/payment/verifypayment', form: true, bodyLimit: paymentRelayService.MAX_BODY_SIZE, auth: ANYONE, module: paymentRelayService, fn: 'receivePaymentCallback' },
  { method: 'post', path: '/daemon/createrawtransaction', bodyLimit: SPEC_BODY_LIMIT, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceTransactionRpcs, fn: 'createRawTransactionPost' },
  { method: 'post', path: '/daemon/decoderawtransaction', bodyLimit: SPEC_BODY_LIMIT, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceTransactionRpcs, fn: 'decodeRawTransactionPost' },
  { method: 'post', path: '/daemon/decodescript', bodyLimit: SPEC_BODY_LIMIT, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceTransactionRpcs, fn: 'decodeScriptPost' },
  { method: 'post', path: '/daemon/sendrawtransaction', bodyLimit: SPEC_BODY_LIMIT, limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceTransactionRpcs, fn: 'sendRawTransactionPost' },
  { method: 'post', path: '/daemon/createmultisig', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceUtilityRpcs, fn: 'createMultiSigPost' },
  { method: 'post', path: '/daemon/verifymessage', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceUtilityRpcs, fn: 'verifyMessagePost' },
  { method: 'post', path: '/daemon/getspentinfo', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceBlockchainRpcs, fn: 'getSpentInfoPost' },
  { method: 'post', path: '/daemon/getaddresstxids', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceAddressRpcs, fn: 'getAddressTxids' },
  { method: 'post', path: '/daemon/getaddressbalance', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceAddressRpcs, fn: 'getAddressBalance' },
  { method: 'post', path: '/daemon/getaddressutxos', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceAddressRpcs, fn: 'getAddressUtxos' },
  { method: 'post', path: '/daemon/getaddressmempool', limit: 'publicDaemonQuery', auth: ANYONE, module: daemonServiceAddressRpcs, fn: 'getAddressMempool' },
  { method: 'get', path: '/flux/streamchainpreparation', auth: ANYONE, module: fluxService, fn: 'streamChainPreparation' },
  { method: 'post', path: '/flux/streamchain', auth: ANYONE, module: fluxService, fn: 'streamChain' },
  // POST PROTECTED API - USER LEVEL
  { method: 'post', path: '/id/logoutspecificsession', form: true, auth: SIGNED_IN, module: idService, fn: 'logoutSpecificSession' }, // ends only a login of the caller's own Flux ID
  { method: 'post', path: '/zelid/logoutspecificsession', form: true, auth: SIGNED_IN, module: idService, fn: 'logoutSpecificSession' }, // DEPRECATED
  { method: 'post', path: '/apps/checkdockerexistance', guards: ['refuseBannedCaller'], auth: SIGNED_IN, module: imageManager, fn: 'checkDockerAccessibility' },
  { method: 'post', path: '/apps/appregister', bodyLimit: SPEC_BODY_LIMIT, guards: ['refuseBannedCaller'], auth: SIGNED_IN, module: registryManager, fn: 'registerAppGlobalyApi' },
  { method: 'post', path: '/apps/appupdate', bodyLimit: SPEC_BODY_LIMIT, guards: ['refuseBannedCaller'], auth: SIGNED_IN, module: advancedWorkflows, fn: 'updateAppGlobalyApi' },
  { method: 'post', path: '/apps/getpublickey', form: true, guards: ['refuseBannedCaller'], auth: SIGNED_IN, module: cryptographicKeys, fn: 'getPublicKey' },
  // POST PROTECTED API - FluxNode owner level
  // POST PROTECTED API - FluxTeam
  { method: 'post', path: '/flux/broadcastmessage', auth: TEAM_CHANGE, module: fluxCommunicationMessagesSender, fn: 'broadcastMessageFromUserPost' },
  { method: 'post', path: '/flux/broadcastmessagetooutgoing', auth: TEAM_CHANGE, module: fluxCommunicationMessagesSender, fn: 'broadcastMessageToOutgoingFromUserPost' },
  { method: 'post', path: '/flux/broadcastmessagetoincoming', auth: TEAM_CHANGE, module: fluxCommunicationMessagesSender, fn: 'broadcastMessageToIncomingFromUserPost' },
  // Handing the file operation image to a node that cannot reach the registry.
  // Open to other Flux nodes rather than to an owner: it carries no app data,
  // and a node needing it has nobody to authenticate as.
  { method: 'get', path: '/apps/fileoperationimage/:imageid', auth: ANYONE, module: volumeExecutor, fn: 'serveImageToPeer' },
  // Volume Browser
  { method: 'get', path: '/apps/getfolderinfo/:appname?/:component?/:folder?', auth: app('files', false), module: fileQueryService, fn: 'getAppsFolder' },
  { method: 'get', path: '/apps/createfolder/:appname?/:component?/:folder?', guards: ['requireBootSettled'], auth: app('files', true), module: fileSystemManager, fn: 'createAppsFolder' },
  { method: 'get', path: '/apps/renameobject/:appname?/:component?/:oldpath?/:newname?', guards: ['requireBootSettled'], auth: app('files', true), module: fileSystemManager, fn: 'renameAppsObject' },
  { method: 'get', path: '/apps/removeobject/:appname?/:component?/:object?', guards: ['requireBootSettled'], auth: app('files', true), module: fileSystemManager, fn: 'removeAppsObject' },
  // Every endpoint that answers 202 points here: one status resource, one
  // status enum, one error shape, so a client polls the same way whatever it
  // started.
  { method: 'get', path: '/apps/operations/:jobId', auth: SIGNED_IN, module: operationsController, fn: 'getOperation' },
  { method: 'delete', path: '/apps/operations/:jobId', auth: SIGNED_IN, module: operationsController, fn: 'cancelOperation' },
  // POST, with the operands in a JSON body:
  //   { appname, component, source, destination, overwrite? }
  //
  // compressobject also takes `source` as a list of entries, and archives each
  // by its path from the deepest folder holding all of them.
  //
  // Not GET. These create, overwrite and destroy, and a GET may be replayed by
  // a proxy, a retry or a refresh - `overwrite: true` sitting in a URL is a
  // destructive operation waiting to be repeated. Thirty of the /apps/ GET
  // routes in this file are served through apicache, which makes a cached
  // destructive GET one config line away rather than impossible. A path also
  // puts every filename into the access log and the URL length limit.
  //
  // It matches the endpoints that already answer 202 here - imagepreflight,
  // playground and imagecache are all POST - rather than the older file API
  // whose GET shape these otherwise sit beside.
  //
  // `destination` is the full target path INCLUDING the new name, not the
  // parent directory, so copy and move share -T semantics and there is no
  // paste-into versus paste-as ambiguity.
  //
  // All four answer 202 with a jobId to poll at /apps/operations/:jobId. Move
  // included, even though its visible part is a rename: paste is one gesture in
  // a file browser, and cut-paste returning a result while copy-paste returns a
  // job would put two response shapes inside one user action.
  { method: 'post', path: '/apps/moveobject', guards: ['requireBootSettled'], auth: app('files', true), module: fileSystemManager, fn: 'moveAppsObject' },
  { method: 'post', path: '/apps/copyobject', guards: ['requireBootSettled'], auth: app('files', true), module: fileSystemManager, fn: 'copyAppsObject' },
  { method: 'post', path: '/apps/compressobject', guards: ['requireBootSettled'], auth: app('files', true), module: fileSystemManager, fn: 'compressAppsObject' },
  { method: 'post', path: '/apps/extractobject', guards: ['requireBootSettled'], auth: app('files', true), module: fileSystemManager, fn: 'extractAppsObject' },
  { method: 'get', path: '/apps/downloadfile/:appname?/:component?/:file?', auth: download('files'), module: fileSystemManager, fn: 'downloadAppsFile' },
  { method: 'get', path: '/apps/downloadfolder/:appname?/:component?/:folder?', auth: download('files'), module: fileSystemManager, fn: 'downloadAppsFolder' },
  { method: 'get', path: '/explorer/issynced', cache: '30 seconds', auth: ANYONE, module: explorerService, fn: 'isExplorerSynced' },
  { method: 'get', path: '/flux/eventstream', auth: ANYONE, module: fluxEventBus, fn: 'sseHandler' },
  // Cadence, read rather than streamed - see the rule at the top of
  // fluxEventBus.js. 404s in production, like the stream above.
  { method: 'get', path: '/flux/testcounters', auth: ANYONE, module: fluxEventBus, fn: 'countersHandler' },
  // Pauses a named code path while a test holds a window open - see
  // checkpoint() in fluxEventBus.js. 404s in production, like the counters.
  { method: 'post', path: '/flux/testcheckpoints', auth: ANYONE, module: fluxEventBus, fn: 'checkpointsHandler' },
  // State, read at the moment of asking - see the rule at the top of
  // fluxEventBus.js. Uncached by design. 404s in production, like the routes above.
  { method: 'get', path: '/flux/teststate/:name', auth: ANYONE, module: fluxEventBus, fn: 'snapshotHandler' },
];
