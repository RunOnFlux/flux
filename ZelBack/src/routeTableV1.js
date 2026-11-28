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
const fluxshareService = require('./services/fluxshareService');
const paymentRelayService = require('./services/paymentRelayService');
const fluxCommunicationMessagesSender = require('./services/fluxCommunicationMessagesSender');
const appQueryService = require('./services/appQuery/appQueryService');
const updatePeers = require('./services/appLifecycle/updatePeers');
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
const fluxEventBus = require('./services/utils/fluxEventBus');
const sessionRevocations = require('./services/sessionGrants/sessionRevocations');
const { HEALTH_CACHE_GROUP } = nodeHealthService;
const { REGISTRY_CACHE_GROUP } = require('./services/utils/registryCache');

// A team caller needs no approval here.
const NO_APPROVAL = Object.freeze({ teamApproval: false });
// A change: a team caller makes it only with a wallet-signed approval.
const TEAM_APPROVAL = Object.freeze({ teamApproval: true });
/**
 * An app route a delegation within `scope` admits.
 * @param {'view'|'control'|'files'|'console'} scope
 * @param {boolean} teamApproval
 * @returns {{scope: string, teamApproval: boolean}}
 */
const app = (scope, teamApproval) => Object.freeze({ scope, teamApproval });
// A file download a browser opens as a link: it may carry its grant as a signed URL.
const DOWNLOAD = Object.freeze({ teamApproval: false, signedUrl: true });
/**
 * An app file download a delegation within `scope` admits, which may carry its grant as a signed URL.
 * @param {'view'|'control'|'files'|'console'} scope
 * @returns {{scope: string, teamApproval: boolean, signedUrl: boolean}}
 */
const download = (scope) => Object.freeze({ scope, teamApproval: false, signedUrl: true });

module.exports = [
  // GET PUBLIC methods
  { method: 'get', path: '/daemon/help/:command?', cache: { duration: '1 hour', query: ['command'] }, auth: NO_APPROVAL, module: daemonServiceControlRpcs, fn: 'help' }, // accept both help/command and ?command=getinfo. If ommited, default help will be displayed. Other calls works in similar way
  { method: 'get', path: '/daemon/getinfo', auth: NO_APPROVAL, module: daemonServiceControlRpcs, fn: 'getInfo' },
  { method: 'get', path: '/daemon/getfluxnodestatus', cache: '60 seconds', auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'getFluxNodeStatusApi' },
  { method: 'get', path: '/daemon/getzelnodestatus', cache: '60 seconds', auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'getFluxNodeStatusApi' }, // DEPRECATED
  { method: 'get', path: '/daemon/listfluxnodes/:filter?', cache: { duration: '30 seconds', query: ['filter', 'limit'] }, auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'listFluxNodes' },
  { method: 'get', path: '/daemon/listzelnodes/:filter?', cache: { duration: '30 seconds', query: ['filter', 'limit'] }, auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'listFluxNodes' }, // DEPRECATED
  { method: 'get', path: '/daemon/viewdeterministicfluxnodelist/:filter?', cache: { duration: '30 seconds', query: ['filter', 'limit'] }, auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'listFluxNodes' },
  { method: 'get', path: '/daemon/viewdeterministiczelnodelist/:filter?', cache: { duration: '30 seconds', query: ['filter', 'limit'] }, auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'listFluxNodes' }, // DEPRECATED
  { method: 'get', path: '/daemon/listfluxnodedelegates/:txid?/:index?', cache: { duration: '30 seconds', query: ['txid', 'index'] }, auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'listFluxNodeDelegates' },
  { method: 'get', path: '/daemon/getidentitykey/:txid?/:index?/:height?', cache: { duration: '30 seconds', query: ['txid', 'index', 'height'] }, auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'getIdentityKey' },
  { method: 'get', path: '/daemon/getidentitystate/:txid?/:index?', cache: { duration: '30 seconds', query: ['txid', 'index'] }, auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'getIdentityState' },
  { method: 'get', path: '/daemon/getfluxnodecount', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'getFluxNodeCount' },
  { method: 'get', path: '/daemon/getzelnodecount', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'getFluxNodeCount' }, // DEPRECATED
  { method: 'get', path: '/daemon/getdoslist', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'getDOSList' },
  { method: 'get', path: '/daemon/getstartlist', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'getStartList' },
  { method: 'get', path: '/daemon/fluxnodecurrentwinner', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'fluxNodeCurrentWinner' },
  { method: 'get', path: '/daemon/getbestblockhash', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceBlockchainRpcs, fn: 'getBestBlockHash' },
  { method: 'get', path: '/daemon/getblock/:hashheight?/:verbosity?', cache: { duration: '30 seconds', query: ['hashheight', 'verbosity'] }, auth: NO_APPROVAL, module: daemonServiceBlockchainRpcs, fn: 'getBlock' },
  { method: 'get', path: '/daemon/getblockchaininfo', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceBlockchainRpcs, fn: 'getBlockchainInfo' },
  { method: 'get', path: '/daemon/getblockcount', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceBlockchainRpcs, fn: 'getBlockCount' },
  { method: 'get', path: '/daemon/getblockdeltas/:hash?', cache: { duration: '30 seconds', query: ['hash'] }, auth: NO_APPROVAL, module: daemonServiceBlockchainRpcs, fn: 'getBlockDeltas' },
  { method: 'get', path: '/daemon/getblockhashes/:high?/:low?/:noorphans?/:logicaltimes?', cache: { duration: '30 seconds', query: ['high', 'logicalTimes', 'low', 'noOrphans'] }, auth: NO_APPROVAL, module: daemonServiceBlockchainRpcs, fn: 'getBlockHashes' },
  { method: 'get', path: '/daemon/getblockhash/:index?', cache: { duration: '30 seconds', query: ['index'] }, auth: NO_APPROVAL, module: daemonServiceBlockchainRpcs, fn: 'getBlockHash' },
  { method: 'get', path: '/daemon/getblockheader/:hash?/:verbose?', cache: { duration: '30 seconds', query: ['hash', 'verbose'] }, auth: NO_APPROVAL, module: daemonServiceBlockchainRpcs, fn: 'getBlockHeader' },
  { method: 'get', path: '/daemon/getdifficulty', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceBlockchainRpcs, fn: 'getDifficulty' },
  { method: 'get', path: '/daemon/getmempoolinfo', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceBlockchainRpcs, fn: 'getMempoolInfo' },
  { method: 'get', path: '/daemon/getrawmempool/:verbose?', cache: { duration: '30 seconds', query: ['verbose'] }, auth: NO_APPROVAL, module: daemonServiceBlockchainRpcs, fn: 'getRawMemPool' },
  { method: 'get', path: '/daemon/gettxout/:txid?/:n?/:includemempool?', cache: { duration: '30 seconds', query: ['includemempool', 'n', 'txid'] }, auth: NO_APPROVAL, module: daemonServiceBlockchainRpcs, fn: 'getTxOut' },
  { method: 'get', path: '/daemon/gettxoutproof/:txids?/:blockhash?', cache: { duration: '30 seconds', query: ['blockhash', 'txids'] }, auth: NO_APPROVAL, module: daemonServiceBlockchainRpcs, fn: 'getTxOutProof' }, // comma separated list of txids. For example: /gettxoutproof/abc,efg,asd/blockhash
  { method: 'get', path: '/daemon/gettxoutsetinfo', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceBlockchainRpcs, fn: 'getTxOutSetInfo' },
  { method: 'get', path: '/daemon/verifytxoutproof/:proof?', cache: { duration: '30 seconds', query: ['proof'] }, auth: NO_APPROVAL, module: daemonServiceBlockchainRpcs, fn: 'verifyTxOutProof' },
  { method: 'get', path: '/daemon/getspentinfo/:txid?/:index?', cache: { duration: '30 seconds', query: ['index', 'txid'] }, auth: NO_APPROVAL, module: daemonServiceBlockchainRpcs, fn: 'getSpentInfo' },
  { method: 'get', path: '/daemon/getblocksubsidy/:height?', cache: { duration: '30 seconds', query: ['height'] }, auth: NO_APPROVAL, module: daemonServiceMiningRpcs, fn: 'getBlockSubsidy' },
  { method: 'get', path: '/daemon/getmininginfo', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceMiningRpcs, fn: 'getMiningInfo' },
  { method: 'get', path: '/daemon/getconnectioncount', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceNetworkRpcs, fn: 'getConnectionCount' },
  { method: 'get', path: '/daemon/getdeprecationinfo', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceNetworkRpcs, fn: 'getDeprecationInfo' },
  { method: 'get', path: '/daemon/getnettotals', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceNetworkRpcs, fn: 'getNetTotals' },
  { method: 'get', path: '/daemon/getnetworkinfo', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceNetworkRpcs, fn: 'getNetworkInfo' },
  { method: 'get', path: '/daemon/getpeerinfo', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceNetworkRpcs, fn: 'getPeerInfo' },
  { method: 'get', path: '/daemon/listbanned', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceNetworkRpcs, fn: 'listBanned' },
  { method: 'get', path: '/daemon/createrawtransaction/:transactions?/:addresses?/:locktime?/:expiryheight?', auth: NO_APPROVAL, module: daemonServiceTransactionRpcs, fn: 'createRawTransaction' },
  { method: 'get', path: '/daemon/decoderawtransaction/:hexstring?', cache: { duration: '30 seconds', query: ['hexstring'] }, auth: NO_APPROVAL, module: daemonServiceTransactionRpcs, fn: 'decodeRawTransaction' },
  { method: 'get', path: '/daemon/decodescript/:hex?', cache: { duration: '30 seconds', query: ['hex'] }, auth: NO_APPROVAL, module: daemonServiceTransactionRpcs, fn: 'decodeScript' },
  { method: 'get', path: '/daemon/getrawtransaction/:txid?/:verbose?', auth: NO_APPROVAL, module: daemonServiceTransactionRpcs, fn: 'getRawTransaction' },
  { method: 'get', path: '/daemon/sendrawtransaction/:hexstring?/:allowhighfees?', auth: NO_APPROVAL, module: daemonServiceTransactionRpcs, fn: 'sendRawTransaction' },
  { method: 'get', path: '/daemon/getaddresstxids/:address?/:start?/:end?', auth: NO_APPROVAL, module: daemonServiceAddressRpcs, fn: 'getSingleAddresssTxids' },
  { method: 'get', path: '/daemon/getaddressbalance/:address?', auth: NO_APPROVAL, module: daemonServiceAddressRpcs, fn: 'getSingleAddressBalance' },
  { method: 'get', path: '/daemon/getaddressdeltas/:address?/:start?/:end?/:chaininfo?', auth: NO_APPROVAL, module: daemonServiceAddressRpcs, fn: 'getSingleAddressDeltas' },
  { method: 'get', path: '/daemon/getaddressutxos/:address?/:chaininfo?', auth: NO_APPROVAL, module: daemonServiceAddressRpcs, fn: 'getSingleAddressUtxos' },
  { method: 'get', path: '/daemon/getaddressmempool/:address?', auth: NO_APPROVAL, module: daemonServiceAddressRpcs, fn: 'getSingleAddressMempool' },
  { method: 'get', path: '/daemon/createmultisig/:n?/:keys?', auth: NO_APPROVAL, module: daemonServiceUtilityRpcs, fn: 'createMultiSig' },
  { method: 'get', path: '/daemon/estimatefee/:nblocks?', cache: { duration: '30 seconds', query: ['nblocks'] }, auth: NO_APPROVAL, module: daemonServiceUtilityRpcs, fn: 'estimateFee' },
  { method: 'get', path: '/daemon/estimatepriority/:nblocks?', cache: { duration: '30 seconds', query: ['nblocks'] }, auth: NO_APPROVAL, module: daemonServiceUtilityRpcs, fn: 'estimatePriority' },
  { method: 'get', path: '/daemon/validateaddress/:fluxaddress?', auth: NO_APPROVAL, module: daemonServiceUtilityRpcs, fn: 'validateAddress' },
  { method: 'get', path: '/daemon/verifymessage/:fluxaddress?/:signature?/:message?', cache: { duration: '30 seconds', query: ['fluxaddress', 'message', 'signature'] }, auth: NO_APPROVAL, module: daemonServiceUtilityRpcs, fn: 'verifyMessage' },
  { method: 'get', path: '/daemon/zvalidateaddress/:zaddr?', cache: { duration: '30 seconds', query: ['zaddr'] }, auth: NO_APPROVAL, module: daemonServiceUtilityRpcs, fn: 'zValidateAddress' },
  { method: 'get', path: '/daemon/getbenchmarks', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceBenchmarkRpcs, fn: 'getBenchmarks' },
  { method: 'get', path: '/daemon/getbenchstatus', cache: '30 seconds', auth: NO_APPROVAL, module: daemonServiceBenchmarkRpcs, fn: 'getBenchStatus' },
  { method: 'get', path: '/id/loginphrase', auth: NO_APPROVAL, module: idService, fn: 'loginPhrase' },
  { method: 'get', path: '/id/emergencyphrase', auth: NO_APPROVAL, module: idService, fn: 'emergencyPhrase' },
  { method: 'get', path: '/zelid/loginphrase', auth: NO_APPROVAL, module: idService, fn: 'loginPhrase' }, // DEPRECATED
  { method: 'get', path: '/zelid/emergencyphrase', auth: NO_APPROVAL, module: idService, fn: 'emergencyPhrase' }, // DEPRECATED
  { method: 'get', path: '/flux/nodetier', cache: '30 seconds', auth: NO_APPROVAL, module: fluxService, fn: 'getNodeTier' },
  { method: 'get', path: '/flux/info', cache: '60 seconds', auth: NO_APPROVAL, module: fluxService, fn: 'getFluxInfo' },
  { method: 'get', path: '/flux/timezone', auth: NO_APPROVAL, module: fluxService, fn: 'getFluxTimezone' },
  { method: 'get', path: '/flux/version', cache: '30 seconds', auth: NO_APPROVAL, module: fluxService, fn: 'getFluxVersion' },
  { method: 'get', path: '/flux/nodejsversions', cache: '30 seconds', auth: NO_APPROVAL, module: fluxService, fn: 'getNodeJsVersions' },
  { method: 'get', path: '/flux/ip', cache: '30 seconds', auth: NO_APPROVAL, module: fluxService, fn: 'getFluxIP' },
  { method: 'get', path: '/flux/staticip', cache: '30 seconds', auth: NO_APPROVAL, module: fluxService, fn: 'isStaticIPapi' },
  { method: 'get', path: '/flux/geolocation', cache: '30 seconds', auth: NO_APPROVAL, module: fluxService, fn: 'getFluxGeolocation' },
  // Uncached: the answer depends on who is asking.
  { method: 'get', path: '/flux/uplink', guards: ['rejectQueryParameters'], auth: TEAM_APPROVAL, module: uplinkService, fn: 'uplinkAPI' },
  { method: 'get', path: '/flux/kernel', guards: ['rejectQueryParameters'], cache: '60 seconds', auth: NO_APPROVAL, module: kernelService, fn: 'kernelAPI' },
  { method: 'get', path: '/flux/zelid', cache: '30 seconds', auth: NO_APPROVAL, module: fluxService, fn: 'getFluxZelID' }, // DEPERCATED
  { method: 'get', path: '/flux/id', cache: '30 seconds', auth: NO_APPROVAL, module: fluxService, fn: 'getFluxZelID' },
  { method: 'get', path: '/flux/fluxids', cache: '30 seconds', auth: NO_APPROVAL, module: fluxService, fn: 'getFluxIds' },
  { method: 'get', path: '/flux/pgp', cache: '30 seconds', auth: NO_APPROVAL, module: fluxService, fn: 'getFluxPGPidentity' },
  { method: 'get', path: '/flux/kadena', cache: '30 seconds', auth: NO_APPROVAL, module: fluxService, fn: 'getFluxKadena' },
  // Not cached: it reads one value from memory, and a cache would only answer a router IP since changed.
  { method: 'get', path: '/flux/routerip', auth: NO_APPROVAL, module: fluxService, fn: 'getRouterIP' },
  { method: 'get', path: '/flux/apiport', auth: NO_APPROVAL, module: fluxService, fn: 'getAPIPort' },
  { method: 'get', path: '/flux/enterpriseappowners', cache: '1 hour', auth: NO_APPROVAL, module: fluxService, fn: 'getEnterpriseAppOwners' },
  { method: 'get', path: '/flux/marketplaceurl', cache: '1 day', auth: NO_APPROVAL, module: fluxService, fn: 'getMarketplaceURL' },
  { method: 'get', path: '/flux/restart', auth: TEAM_APPROVAL, module: fluxService, fn: 'restartFluxOS' },
  { method: 'get', path: '/flux/dosstate', cache: '30 seconds', auth: TEAM_APPROVAL, module: fluxNetworkHelper, fn: 'getDOSState' },
  { method: 'get', path: '/flux/health', guards: ['rejectQueryParameters'], cache: { duration: '30 seconds', group: HEALTH_CACHE_GROUP }, auth: NO_APPROVAL, module: nodeHealthService, fn: 'nodeHealth' },
  { method: 'post', path: '/flux/dosstate', auth: TEAM_APPROVAL, module: fluxNetworkHelper, fn: 'setDOSStateApi' },
  // New peer endpoints
  { method: 'get', path: '/flux/peers/:filter?', cache: '30 seconds', auth: NO_APPROVAL, module: fluxCommunication, fn: 'getPeers' },
  { method: 'get', path: '/flux/unstablenodes', cache: '30 seconds', auth: NO_APPROVAL, module: fluxCommunication, fn: 'getUnstableNodes' },
  { method: 'get', path: '/flux/peerhistory', auth: NO_APPROVAL, module: fluxCommunication, fn: 'getPeerHistory' },
  { method: 'get', path: '/flux/topology', cache: '5 seconds', auth: NO_APPROVAL, module: fluxCommunication, fn: 'getTopology' },
  { method: 'get', path: '/flux/networkhealth', cache: '5 seconds', auth: NO_APPROVAL, module: fluxCommunication, fn: 'getNetworkHealth' },
  { method: 'get', path: '/flux/networkpaths', auth: NO_APPROVAL, module: fluxCommunication, fn: 'getNetworkPaths' },
  // Deprecated peer endpoints — kept for backward compatibility. Not cached: each
  // reads the peers this node holds in memory.
  { method: 'get', path: '/flux/connectedpeers', auth: NO_APPROVAL, module: fluxCommunication, fn: 'connectedPeers' },
  { method: 'get', path: '/flux/connectedpeersinfo', auth: NO_APPROVAL, module: fluxCommunication, fn: 'connectedPeersInfo' },
  { method: 'get', path: '/flux/incomingconnections', auth: NO_APPROVAL, module: fluxNetworkHelper, fn: 'getIncomingConnections' },
  { method: 'get', path: '/flux/incomingconnectionsinfo', auth: NO_APPROVAL, module: fluxNetworkHelper, fn: 'getIncomingConnectionsInfo' },
  // Not cached: the answer is whether this node lists the address and reaches it
  // now, and the nodes that ask act on it.
  { method: 'get', path: '/flux/checkfluxavailability/:ip?/:port?', auth: NO_APPROVAL, module: fluxNetworkHelper, fn: 'checkFluxAvailability' },
  { method: 'post', path: '/flux/checkappavailability', guards: ['requireOwnIdentity'], auth: NO_APPROVAL, module: fluxNetworkHelper, fn: 'checkAppAvailability' },
  { method: 'post', path: '/flux/keepupnpportsopen', guards: ['requireOwnIdentity'], auth: TEAM_APPROVAL, module: fluxNetworkHelper, fn: 'keepUPNPPortsOpen' },
  // POST because the ask carries a signature, which makes it a body and not a
  // URL. No cache() follows from that: apicache keys on the URL alone, so it
  // would answer every different ask alike and answer it before the handler ran
  // - and it caches only GETs regardless. portsInUse caches the value instead.
  // No rejectQueryParameters, because with the ask in the body there is no URL
  // surface for a query string to reach.
  //
  // What this endpoint is for, who may call it and why it is signed is on
  // portsInUseApi, with the code that enforces it.
  { method: 'post', path: '/flux/portsinuse', guards: ['requireOwnIdentity'], auth: NO_APPROVAL, module: portManager, fn: 'portsInUseApi' },
  // Which node this is, signed over the caller's challenge. POST because the
  // challenge is a body, and uncached because every answer is to one challenge:
  // a cached one would be a recording, which is what the challenge exists to
  // refuse.
  { method: 'post', path: '/flux/identity', guards: ['requireOwnIdentity'], auth: NO_APPROVAL, module: peerIdentityService, fn: 'identityAnswerAPI' },
  // Whether this node's calls to other nodes reach them. Served from the state
  // the scheduled check holds, so a request does no work.
  { method: 'get', path: '/flux/outboundpath', guards: ['rejectQueryParameters'], auth: NO_APPROVAL, module: outboundPathService, fn: 'outboundPathAPI' },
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
  { method: 'get', path: '/apps/listrunningapps', cache: '15 seconds', auth: NO_APPROVAL, module: appQueryService, fn: 'listRunningAppsApi' },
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
  { method: 'get', path: '/apps/heldcomponents', guards: ['rejectQueryParameters'], cache: '1 second', auth: NO_APPROVAL, module: appQueryService, fn: 'heldComponents' },
  // The same list signed for the caller, over the challenge its body carries, so
  // the caller can show that the node it dialled is the node that answered. Not
  // cached here: each answer is for one call, and the handler bounds the docker
  // read behind it instead.
  { method: 'post', path: '/apps/heldcomponents', guards: ['requireOwnIdentityHoldingNothingWhenOut'], auth: NO_APPROVAL, module: appQueryService, fn: 'heldComponentsAnswer' },
  // Asked by another holder of an app before it goes down for the app's update: what this node is
  // doing for that update, from one database read, signed over the challenge the body carries.
  { method: 'post', path: '/apps/updatestate', guards: ['requireOwnIdentity'], auth: NO_APPROVAL, module: updatePeers, fn: 'updateStateAnswer' },
  // promotedfolders needs no cache: it is served from the set the syncthing monitor
  // already refreshes each pass, so the request touches nothing. Guarded on the
  // same terms as its neighbour - it takes no parameters either, and the two are
  // read by the same callers on the same path.
  { method: 'get', path: '/apps/promotedfolders', guards: ['rejectQueryParameters'], auth: NO_APPROVAL, module: appQueryService, fn: 'promotedFolders' },
  // The same answer with what each receive-only folder HOLDS, which is a size and a
  // last-write time per app and therefore the tenant's. A caller signs as a node on the
  // deterministic list, or holds Flux team privilege; one that does neither is answered
  // without it rather than refused, because a peer too old to sign is not doing anything
  // wrong. POST because a signature needs a body to be over. Signed back over the
  // challenge the body carries, as heldcomponents is.
  { method: 'post', path: '/apps/promotedfolders', guards: ['requireOwnIdentityHoldingNothingWhenOut'], auth: NO_APPROVAL, module: appQueryService, fn: 'promotedFolderHoldings' },
  // Answers a node or the Flux team, on the terms of the holdings above, so it takes no
  // cache either.
  { method: 'post', path: '/apps/folderrecords', guards: ['requireOwnIdentity'], auth: NO_APPROVAL, module: appQueryService, fn: 'folderRecords' },
  { method: 'get', path: '/apps/listallapps', cache: '30 seconds', auth: NO_APPROVAL, module: appQueryService, fn: 'listAllAppsApi' },
  // Answers the flux team, so it takes no cache: apicache keys an entry on the
  // request URL alone and serves it before the handler runs, which would hand
  // one authorised answer to every caller after it.
  { method: 'get', path: '/apps/listappsimages', auth: NO_APPROVAL, module: appInspector, fn: 'listAppsImagesApi' },
  { method: 'get', path: '/apps/installedapps/:appname?', cache: { duration: '30 seconds', query: ['appname'] }, auth: NO_APPROVAL, module: appQueryService, fn: 'installedApps' },
  { method: 'get', path: '/apps/availableapps', cache: '30 seconds', auth: NO_APPROVAL, module: registryManager, fn: 'availableApps' },
  { method: 'get', path: '/apps/fluxusage', cache: '30 seconds', auth: NO_APPROVAL, module: resourceQueryService, fn: 'fluxUsage' },
  { method: 'get', path: '/apps/appsresources', cache: '30 seconds', auth: NO_APPROVAL, module: resourceQueryService, fn: 'appsResourcesApi' },
  { method: 'get', path: '/apps/registrationinformation', cache: '30 seconds', auth: NO_APPROVAL, module: registryManager, fn: 'registrationInformation' },
  { method: 'get', path: '/apps/temporarymessages/:hash?', cache: { duration: '5 seconds', query: ['hash'] }, auth: NO_APPROVAL, module: messageVerifier, fn: 'getAppsTemporaryMessages' },
  { method: 'get', path: '/apps/permanentmessages/:hash?/:owner?/:appname?', cache: { duration: '15 minutes', query: ['appname', 'hash', 'owner'], group: REGISTRY_CACHE_GROUP }, limit: 'permanentMessageQuery', auth: NO_APPROVAL, module: messageVerifier, fn: 'getAppsPermanentMessages' },
  // Each app's newest message, of an owner's apps or of one app: small, and keyed on the path alone.
  // Public, as the messages are; answered once the registry is current, as an answer from an
  // incomplete message store cannot be told from a complete one.
  { method: 'get', path: '/apps/newestspecifications/owner/:owner', guards: ['rejectQueryParameters', 'requireRegistryReady'], cache: '30 seconds', auth: NO_APPROVAL, module: messageVerifier, fn: 'getNewestAppSpecifications' },
  { method: 'get', path: '/apps/newestspecifications/app/:appname', guards: ['rejectQueryParameters', 'requireRegistryReady'], cache: '30 seconds', auth: NO_APPROVAL, module: messageVerifier, fn: 'getNewestAppSpecifications' },
  // Streamed from the database as it is read, so it takes no cache: an entry would hold the whole
  // body in memory.
  { method: 'get', path: '/apps/permanentmessagesbyheight', limit: 'permanentMessageLog', auth: NO_APPROVAL, module: permanentMessageLog, fn: 'getPermanentMessagesByHeightAPI' },
  { method: 'get', path: '/apps/globalappsspecifications/:hash?/:owner?/:appname?', guards: ['requireRegistryReady'], cache: { duration: '15 minutes', query: ['appname', 'hash', 'owner'], group: REGISTRY_CACHE_GROUP }, auth: NO_APPROVAL, module: registryManager, fn: 'getGlobalAppsSpecifications' },
  { method: 'get', path: '/apps/latestspecificationversion', cache: '5 minutes', auth: NO_APPROVAL, module: appQueryService, fn: 'getlatestApplicationSpecificationAPI' },
  // Not cached. apicache keys an entry on the URL alone and answers from it
  // before the handler runs, so a privilege-checked route behind one hands the
  // first caller's response to the next without checking them at all. This
  // route's response is also built for one caller in particular - the payload is
  // encrypted to a session key they supply in a header - so there is nothing in
  // it another caller could use even if it were shared.
  { method: 'get', path: '/apps/updatetolatestspecs/:appname', auth: NO_APPROVAL, module: registryManager, fn: 'updateApplicationSpecificationAPI' },
  { method: 'get', path: '/apps/appspecifications/:appname/:decrypt?', guards: ['requireRegistryReady'], auth: NO_APPROVAL, module: registryManager, fn: 'getApplicationSpecificationAPI' },
  // Component names and their election mode, for the flux team. Not cached: the
  // answer depends on who is asking, and a shared cache in front of a
  // privilege-checked route serves one caller's answer to the next.
  { method: 'get', path: '/apps/appcomponentnames/:appname?', guards: ['requireRegistryReady'], auth: NO_APPROVAL, module: registryManager, fn: 'getApplicationComponentNamesAPI' },
  { method: 'get', path: '/apps/appowner/:appname?', guards: ['requireRegistryReady'], cache: { duration: '15 minutes', query: ['appname'], group: REGISTRY_CACHE_GROUP }, auth: NO_APPROVAL, module: registryManager, fn: 'getApplicationOwnerAPI' },
  { method: 'get', path: '/apps/apporiginalowner/:appname?', cache: { duration: '15 minutes', query: ['appname'], group: REGISTRY_CACHE_GROUP }, auth: NO_APPROVAL, module: appQueryService, fn: 'getApplicationOriginalOwner' },
  { method: 'get', path: '/apps/messagescount/:appowner?', cache: { duration: '30 seconds', query: ['appowner'] }, auth: NO_APPROVAL, module: appQueryService, fn: 'getAppsMessagesCount' },
  { method: 'get', path: '/apps/hashes', cache: '30 seconds', auth: NO_APPROVAL, module: registryManager, fn: 'getAppHashes' },
  { method: 'get', path: '/apps/registrystatus', guards: ['rejectQueryParameters'], cache: '10 seconds', auth: NO_APPROVAL, module: registryManager, fn: 'getRegistryStatus' },
  { method: 'get', path: '/apps/location/:appname?', guards: ['requireLocationsReady'], cache: { duration: '30 seconds', query: ['appname'] }, auth: NO_APPROVAL, module: registryManager, fn: 'getAppsLocation' },
  { method: 'get', path: '/apps/locations', guards: ['requireLocationsReady'], cache: '30 seconds', auth: NO_APPROVAL, module: registryManager, fn: 'getAppsLocations' },
  { method: 'get', path: '/apps/installinglocation/:appname?', guards: ['requireInstallingLocationsReady'], cache: { duration: '30 seconds', query: ['appname'] }, auth: NO_APPROVAL, module: registryManager, fn: 'getAppInstallingLocation' },
  { method: 'get', path: '/apps/installinglocations', guards: ['requireInstallingLocationsReady'], cache: '30 seconds', auth: NO_APPROVAL, module: appQueryService, fn: 'getAppsInstallingLocations' },
  { method: 'get', path: '/apps/installingerrorslocation/:appname?', guards: ['requireInstallErrorsReady'], cache: { duration: '30 seconds', query: ['appname'] }, auth: NO_APPROVAL, module: registryManager, fn: 'getAppInstallingErrorsLocation' },
  { method: 'get', path: '/apps/installingerrorslocations', guards: ['requireInstallErrorsReady'], cache: '30 seconds', auth: NO_APPROVAL, module: registryManager, fn: 'getAppsInstallingErrorsLocations' },
  { method: 'post', path: '/apps/calculateprice', guards: ['refuseBannedCaller'], auth: NO_APPROVAL, module: appSpecHelpers, fn: 'getAppPrice' }, // returns price in flux for both new registration of app and update of app
  { method: 'post', path: '/apps/calculatefiatandfluxprice', guards: ['refuseBannedCaller'], auth: NO_APPROVAL, module: appSpecHelpers, fn: 'getAppFiatAndFluxPrice' }, // returns price in usd and flux for both new registration of app and update of app
  { method: 'get', path: '/apps/whitelistedrepositories', cache: '30 seconds', auth: NO_APPROVAL, module: generalService, fn: 'whitelistedRepositories' }, // deprecated: whitelist retired, always returns []
  { method: 'post', path: '/apps/verifyappregistrationspecifications', guards: ['refuseBannedCaller'], auth: NO_APPROVAL, module: appValidator, fn: 'verifyAppRegistrationParameters' }, // returns formatted app specifications
  { method: 'post', path: '/apps/verifyappupdatespecifications', guards: ['refuseBannedCaller'], auth: NO_APPROVAL, module: appValidator, fn: 'verifyAppUpdateApi' }, // returns formatted app specifications
  { method: 'post', path: '/apps/placementfeasibility', guards: ['refuseBannedCaller'], auth: NO_APPROVAL, module: placementFeasibility, fn: 'placementFeasibilityAPI' }, // fault domains and per-domain instance share for a prospective spec
  { method: 'get', path: '/apps/placementlocations', guards: ['rejectQueryParameters'], cache: '30 seconds', auth: NO_APPROVAL, module: placementFeasibility, fn: 'placementLocationsAPI' }, // node, fault-domain and tier counts per continent/country
  { method: 'get', path: '/apps/deploymentinformation', cache: '30 seconds', auth: NO_APPROVAL, module: deploymentInfoService, fn: 'deploymentInformation' },
  { method: 'get', path: '/apps/enterprisenodes', cache: '30 seconds', auth: NO_APPROVAL, module: enterpriseNodesService, fn: 'getEnterpriseNodesAPI' },
  { method: 'get', path: '/apps/getappspecsusdprice', cache: '30 minutes', auth: NO_APPROVAL, module: deploymentInfoService, fn: 'getAppSpecsUSDPrice' },
  { method: 'get', path: '/apps/tamperingevents/:appname?', cache: { duration: '30 seconds', query: ['appname', 'limit'] }, auth: NO_APPROVAL, module: appTamperingDetectionService, fn: 'getEvents' },
  // app.get('/explorer/allutxos', (req, res) => {
  //   explorerService.getAllUtxos(req, res);
  // });
  // app.get('/explorer/alladdresseswithtransactions', (req, res) => {
  //   explorerService.getAllAddressesWithTransactions(req, res);
  // });
  // app.get('/explorer/alladdresses', (req, res) => {
  //   explorerService.getAllAddresses(req, res);
  // });
  { method: 'get', path: '/explorer/utxo/:address?', cache: { duration: '30 seconds', query: ['address'] }, auth: NO_APPROVAL, module: explorerService, fn: 'getAddressUtxos' },
  { method: 'get', path: '/explorer/transactions/:address?', cache: { duration: '30 seconds', query: ['address'] }, auth: NO_APPROVAL, module: explorerService, fn: 'getAddressTransactions' },
  { method: 'get', path: '/explorer/balance/:address?', cache: { duration: '30 seconds', query: ['address'] }, auth: NO_APPROVAL, module: explorerService, fn: 'getAddressBalance' },
  { method: 'get', path: '/explorer/scannedheight', cache: '30 seconds', auth: NO_APPROVAL, module: explorerService, fn: 'getScannedHeight' },
  // app.get('/explorer/fusion/coinbase/all', cache('30 seconds'), (req, res) => {
  //   explorerService.getAllFusionCoinbase(req, res);
  // });
  { method: 'get', path: '/explorer/fusion/coinbase/:address?', cache: '30 seconds', auth: NO_APPROVAL, module: explorerService, fn: 'getAddressFusionCoinbase' }, // deprecated
  // GET PROTECTED API - Node operator or flux team level
  { method: 'get', path: '/daemon/prioritisetransaction/:txid?/:prioritydelta?/:feedelta?', auth: TEAM_APPROVAL, module: daemonServiceMiningRpcs, fn: 'prioritiseTransaction' },
  // GET PROTECTED API - User level
  { method: 'get', path: '/id/loggedsessions', auth: NO_APPROVAL, module: idService, fn: 'loggedSessions' },
  { method: 'get', path: '/id/logoutcurrentsession', auth: NO_APPROVAL, module: idService, fn: 'logoutCurrentSession' },
  { method: 'get', path: '/id/logoutallsessions', auth: NO_APPROVAL, module: idService, fn: 'logoutAllSessions' },
  { method: 'get', path: '/zelid/loggedsessions', auth: NO_APPROVAL, module: idService, fn: 'loggedSessions' }, // DEPRECATED
  { method: 'get', path: '/zelid/logoutcurrentsession', auth: NO_APPROVAL, module: idService, fn: 'logoutCurrentSession' }, // DEPRECATED
  { method: 'get', path: '/zelid/logoutallsessions', auth: NO_APPROVAL, module: idService, fn: 'logoutAllSessions' }, // DEPRECATED
  { method: 'get', path: '/benchmark/getstatus', cache: '30 seconds', auth: NO_APPROVAL, module: benchmarkService, fn: 'getStatus' },
  { method: 'get', path: '/benchmark/help/:command?', cache: { duration: '1 hour', query: ['command'] }, auth: NO_APPROVAL, module: benchmarkService, fn: 'help' },
  { method: 'get', path: '/benchmark/getbenchmarks', cache: '30 seconds', auth: NO_APPROVAL, module: benchmarkService, fn: 'getBenchmarks' },
  { method: 'get', path: '/benchmark/getstoredbenchmark', cache: '1 hour', auth: NO_APPROVAL, module: benchmarkService, fn: 'getStoredBenchmark' },
  { method: 'get', path: '/benchmark/getinfo', cache: '30 seconds', auth: NO_APPROVAL, module: benchmarkService, fn: 'getInfo' },
  { method: 'get', path: '/syncthing/deviceid', cache: '30 seconds', auth: NO_APPROVAL, module: syncthingService, fn: 'getDeviceIdApi' },
  // BACKUP & RESTORE
  { method: 'get', path: '/backup/getvolumedataofcomponent/:appname?/:component?/:multiplier?/:decimal?/:fields?', auth: app('view', false), module: backupRestoreService, fn: 'getVolumeDataOfComponent' },
  { method: 'get', path: '/backup/getremotefilesize/:fileurl?/:multiplier?/:decimal?/:number?/:appname?', auth: app('view', false), module: backupRestoreService, fn: 'getRemoteFileSize' },
  { method: 'get', path: '/backup/getlocalbackuplist/:path?/:multiplier?/:decimal?/:number?/:appname?', auth: app('view', false), module: backupRestoreService, fn: 'getLocalBackupList' },
  { method: 'get', path: '/backup/removebackupfile/:filepath?/:appname?', auth: app('files', true), module: backupRestoreService, fn: 'removeBackupFile' },
  { method: 'get', path: '/backup/downloadlocalfile/:filepath?/:appname?', auth: download('files'), module: backupRestoreService, fn: 'downloadLocalFile' },
  { method: 'post', path: '/apps/appendbackuptask', auth: app('files', true), module: advancedWorkflows, fn: 'appendBackupTask' },
  { method: 'post', path: '/apps/appendrestoretask', auth: app('files', true), module: advancedWorkflows, fn: 'appendRestoreTask' },
  { method: 'post', path: '/ioutils/fileupload/:type?/:appname?/:component?/:folder?/:filename?', guards: ['requireBootSettled'], auth: app('files', true), module: fileSystemManager, fn: 'uploadAppsFiles' },
  // GET PROTECTED API - Fluxnode Owner
  { method: 'get', path: '/daemon/stop', auth: NO_APPROVAL, module: fluxService, fn: 'stopDaemon' },
  { method: 'get', path: '/daemon/reindex', auth: NO_APPROVAL, module: fluxService, fn: 'reindexDaemon' },
  { method: 'get', path: '/daemon/createfluxnodekey', auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'createFluxNodeKey' },
  { method: 'get', path: '/daemon/createzelnodekey', auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'createFluxNodeKey' }, // DEPRECATED
  { method: 'get', path: '/daemon/listfluxnodeconf/:filter?', auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'listFluxNodeConf' },
  { method: 'get', path: '/daemon/listzelnodeconf/:filter?', auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'listFluxNodeConf' }, // DEPRECATED
  { method: 'get', path: '/daemon/getfluxnodeoutputs', auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'getFluxNodeOutputs' },
  { method: 'get', path: '/daemon/getzelnodeoutputs', auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'getFluxNodeOutputs' }, // DEPRECATED
  { method: 'get', path: '/daemon/startfluxnode/:set?/:lockwallet?/:alias?', auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'startFluxNode' },
  { method: 'get', path: '/daemon/startzelnode/:set?/:lockwallet?/:alias?', auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'startFluxNode' }, // DEPRECATED
  { method: 'get', path: '/daemon/startdeterministicfluxnode/:alias?/:lockwallet?', auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'startDeterministicFluxNode' },
  { method: 'get', path: '/daemon/startdeterministiczelnode/:alias?/:lockwallet?', auth: NO_APPROVAL, module: daemonServiceNodeRpcs, fn: 'startDeterministicFluxNode' }, // DEPRECATED
  { method: 'get', path: '/daemon/verifychain/:checklevel?/:numblocks?', auth: NO_APPROVAL, module: daemonServiceBlockchainRpcs, fn: 'verifyChain' },
  { method: 'get', path: '/daemon/addnode/:node?/:command?', auth: NO_APPROVAL, module: daemonServiceNetworkRpcs, fn: 'addNode' },
  { method: 'get', path: '/daemon/clearbanned', auth: NO_APPROVAL, module: daemonServiceNetworkRpcs, fn: 'clearBanned' },
  { method: 'get', path: '/daemon/disconnectnode/:node?', auth: NO_APPROVAL, module: daemonServiceNetworkRpcs, fn: 'disconnectNode' },
  { method: 'get', path: '/daemon/getaddednodeinfo/:dns?/:node?', auth: NO_APPROVAL, module: daemonServiceNetworkRpcs, fn: 'getAddedNodeInfo' },
  { method: 'get', path: '/daemon/setban/:ip?/:command?/:bantime?/:absolute?', auth: NO_APPROVAL, module: daemonServiceNetworkRpcs, fn: 'setBan' },
  { method: 'get', path: '/id/loggedusers', auth: NO_APPROVAL, module: idService, fn: 'loggedUsers' },
  { method: 'get', path: '/id/activeloginphrases', auth: NO_APPROVAL, module: idService, fn: 'activeLoginPhrases' },
  { method: 'get', path: '/id/logoutallusers', auth: NO_APPROVAL, module: idService, fn: 'logoutAllUsers' },
  { method: 'get', path: '/zelid/loggedusers', auth: NO_APPROVAL, module: idService, fn: 'loggedUsers' }, // DEPRECATED
  { method: 'get', path: '/zelid/activeloginphrases', auth: NO_APPROVAL, module: idService, fn: 'activeLoginPhrases' }, // DEPRECATED
  { method: 'get', path: '/zelid/logoutallusers', auth: NO_APPROVAL, module: idService, fn: 'logoutAllUsers' }, // DEPRECATED
  { method: 'get', path: '/flux/adjustkadena/:account?/:chainid?', auth: NO_APPROVAL, module: fluxService, fn: 'adjustKadenaAccount' }, // note this essentially rebuilds flux use with caution!
  { method: 'get', path: '/flux/adjustrouterip/:routerip?', auth: NO_APPROVAL, module: fluxService, fn: 'adjustRouterIP' }, // note this essentially rebuilds flux use with caution!
  { method: 'get', path: '/flux/adjustapiport/:apiport?', auth: NO_APPROVAL, module: fluxService, fn: 'adjustAPIPort' }, // note this essentially rebuilds flux use with caution!
  { method: 'get', path: '/flux/reindexdaemon', auth: NO_APPROVAL, module: fluxService, fn: 'reindexDaemon' },
  { method: 'get', path: '/benchmark/signfluxnodetransaction/:hexstring?', auth: NO_APPROVAL, module: benchmarkService, fn: 'signFluxTransaction' },
  { method: 'get', path: '/benchmark/signzelnodetransaction/:hexstring?', auth: NO_APPROVAL, module: benchmarkService, fn: 'signFluxTransaction' }, // DEPRECATED
  { method: 'get', path: '/benchmark/stop', auth: NO_APPROVAL, module: fluxService, fn: 'stopBenchmark' },
  // GET PROTECTED API - FluxTeam
  { method: 'get', path: '/daemon/start', auth: TEAM_APPROVAL, module: fluxService, fn: 'startDaemon' },
  { method: 'get', path: '/daemon/restart', auth: TEAM_APPROVAL, module: fluxService, fn: 'restartDaemon' },
  { method: 'get', path: '/daemon/ping', auth: NO_APPROVAL, module: daemonServiceNetworkRpcs, fn: 'ping' }, // we do not want this to be issued by anyone.
  { method: 'get', path: '/daemon/startbenchmark', auth: NO_APPROVAL, module: fluxService, fn: 'startBenchmarkByDaemon' },
  { method: 'get', path: '/daemon/stopbenchmark', auth: NO_APPROVAL, module: fluxService, fn: 'stopBenchmarkByDaemon' },
  { method: 'get', path: '/flux/startbenchmark', auth: TEAM_APPROVAL, module: fluxService, fn: 'startBenchmark' },
  { method: 'get', path: '/flux/restartbenchmark', auth: TEAM_APPROVAL, module: fluxService, fn: 'restartBenchmark' },
  { method: 'get', path: '/flux/startdaemon', auth: TEAM_APPROVAL, module: fluxService, fn: 'startDaemon' },
  { method: 'get', path: '/flux/restartdaemon', auth: TEAM_APPROVAL, module: fluxService, fn: 'restartDaemon' },
  // What this node reports it is running, read from the working tree it was deployed
  // from. A diagnostic for whoever switches the branch below, and only that: it is the
  // node's own account of itself, so it answers what is on disk rather than settling
  // whether that is what should be there.
  { method: 'get', path: '/flux/currentbranch', auth: NO_APPROVAL, module: fluxService, fn: 'getCurrentBranchApi' },
  { method: 'get', path: '/flux/currentcommitid', auth: NO_APPROVAL, module: fluxService, fn: 'getCurrentCommitIdApi' },
  { method: 'get', path: '/flux/entermaster', auth: TEAM_APPROVAL, module: fluxService, fn: 'enterMasterApi' },
  { method: 'get', path: '/flux/enterdevelopment', auth: TEAM_APPROVAL, module: fluxService, fn: 'enterDevelopmentApi' },
  { method: 'get', path: '/flux/updateflux', auth: TEAM_APPROVAL, module: fluxService, fn: 'updateFlux' }, // method shall be called only if flux version is obsolete.
  { method: 'get', path: '/flux/softupdateflux', auth: TEAM_APPROVAL, module: fluxService, fn: 'softUpdateFluxApi' }, // method shall be called only if flux version is obsolete.
  { method: 'get', path: '/flux/softupdatefluxinstall', auth: TEAM_APPROVAL, module: fluxService, fn: 'softUpdateFluxInstallApi' }, // method shall be called only if flux version is obsolete.
  { method: 'get', path: '/flux/hardupdateflux', auth: TEAM_APPROVAL, module: fluxService, fn: 'hardUpdateFlux' }, // method shall be called only if flux version is obsolete and updatezeflux is not working correctly
  { method: 'get', path: '/flux/rebuildui', auth: TEAM_APPROVAL, module: fluxService, fn: 'rebuildUi' },
  { method: 'get', path: '/flux/updatedaemon', auth: TEAM_APPROVAL, module: fluxService, fn: 'updateDaemon' }, // method shall be called only if daemon version is obsolete
  { method: 'get', path: '/flux/updatebenchmark', auth: TEAM_APPROVAL, module: fluxService, fn: 'updateBenchmark' }, // method shall be called only if benchamrk version is obsolete
  { method: 'get', path: '/flux/daemondebug', auth: NO_APPROVAL, module: fluxService, fn: 'daemonDebug' },
  { method: 'get', path: '/flux/benchmarkdebug', auth: NO_APPROVAL, module: fluxService, fn: 'benchmarkDebug' },
  { method: 'get', path: '/flux/taildaemondebug', auth: NO_APPROVAL, module: fluxService, fn: 'tailDaemonDebug' },
  { method: 'get', path: '/flux/tailbenchmarkdebug', auth: NO_APPROVAL, module: fluxService, fn: 'tailBenchmarkDebug' },
  { method: 'get', path: '/flux/errorlog', auth: NO_APPROVAL, module: fluxService, fn: 'fluxErrorLog' },
  { method: 'get', path: '/flux/warnlog', auth: NO_APPROVAL, module: fluxService, fn: 'fluxWarnLog' },
  { method: 'get', path: '/flux/debuglog', auth: NO_APPROVAL, module: fluxService, fn: 'fluxDebugLog' },
  { method: 'get', path: '/flux/infolog', auth: NO_APPROVAL, module: fluxService, fn: 'fluxInfoLog' },
  { method: 'get', path: '/flux/tailerrorlog', auth: NO_APPROVAL, module: fluxService, fn: 'tailFluxErrorLog' },
  { method: 'get', path: '/flux/tailwarnlog', auth: NO_APPROVAL, module: fluxService, fn: 'tailFluxWarnLog' },
  { method: 'get', path: '/flux/taildebuglog', auth: NO_APPROVAL, module: fluxService, fn: 'tailFluxDebugLog' },
  { method: 'get', path: '/flux/tailinfolog', auth: NO_APPROVAL, module: fluxService, fn: 'tailFluxInfoLog' },
  { method: 'get', path: '/flux/broadcastmessage/:data?', auth: TEAM_APPROVAL, module: fluxCommunicationMessagesSender, fn: 'broadcastMessageFromUser' },
  { method: 'get', path: '/flux/broadcastmessagetooutgoing/:data?', auth: TEAM_APPROVAL, module: fluxCommunicationMessagesSender, fn: 'broadcastMessageToOutgoingFromUser' },
  { method: 'get', path: '/flux/broadcastmessagetoincoming/:data?', auth: TEAM_APPROVAL, module: fluxCommunicationMessagesSender, fn: 'broadcastMessageToIncomingFromUser' },
  { method: 'get', path: '/flux/addpeer/:ip?', auth: TEAM_APPROVAL, module: fluxCommunication, fn: 'addPeer' },
  { method: 'get', path: '/flux/removepeer/:ip?', auth: TEAM_APPROVAL, module: fluxCommunication, fn: 'removePeer' },
  { method: 'get', path: '/flux/addoutgoingpeer/:ip?', guards: ['requireOwnIdentity'], auth: NO_APPROVAL, module: fluxCommunication, fn: 'addOutgoingPeer' },
  { method: 'get', path: '/flux/removeincomingpeer/:ip?', auth: TEAM_APPROVAL, module: fluxCommunication, fn: 'removeIncomingPeer' },
  { method: 'get', path: '/flux/startdiscovery', auth: TEAM_APPROVAL, module: fluxCommunication, fn: 'startDiscoveryApi' },
  { method: 'get', path: '/flux/allowport/:port?', auth: TEAM_APPROVAL, module: fluxNetworkHelper, fn: 'allowPortApi' },
  { method: 'get', path: '/flux/checkcommunication', auth: NO_APPROVAL, module: fluxNetworkHelper, fn: 'isCommunicationEstablished' },
  { method: 'get', path: '/flux/uptime', cache: '30 seconds', auth: NO_APPROVAL, module: fluxNetworkHelper, fn: 'fluxUptime' },
  { method: 'get', path: '/flux/systemuptime', cache: '30 seconds', auth: NO_APPROVAL, module: fluxNetworkHelper, fn: 'fluxSystemUptime' },
  { method: 'get', path: '/flux/clockdrift', cache: '30 seconds', auth: NO_APPROVAL, module: fluxNetworkHelper, fn: 'clockDrift' },
  { method: 'get', path: '/flux/backendfolder', guards: ['isLocal'], auth: NO_APPROVAL, module: fluxService, fn: 'fluxBackendFolder' },
  { method: 'get', path: '/flux/mapport/:port?', auth: TEAM_APPROVAL, module: upnpService, fn: 'mapPortApi' },
  { method: 'get', path: '/flux/unmapport/:port?', auth: TEAM_APPROVAL, module: upnpService, fn: 'removeMapPortApi' },
  { method: 'get', path: '/flux/getmap', auth: NO_APPROVAL, module: upnpService, fn: 'getMapApi' },
  { method: 'get', path: '/flux/getip', auth: NO_APPROVAL, module: upnpService, fn: 'getIpApi' },
  { method: 'get', path: '/flux/getgateway', auth: NO_APPROVAL, module: upnpService, fn: 'getGatewayApi' },
  { method: 'get', path: '/flux/isarcaneos', cache: '1 day', auth: NO_APPROVAL, module: fluxService, fn: 'isArcaneOs' },
  { method: 'get', path: '/benchmark/start', auth: TEAM_APPROVAL, module: fluxService, fn: 'startBenchmark' },
  { method: 'get', path: '/benchmark/restart', auth: TEAM_APPROVAL, module: fluxService, fn: 'restartBenchmark' },
  { method: 'get', path: '/benchmark/restartnodebenchmarks', auth: TEAM_APPROVAL, module: benchmarkService, fn: 'restartNodeBenchmarks' },
  { method: 'get', path: '/explorer/reindex/:reindexapps?', auth: TEAM_APPROVAL, module: explorerService, fn: 'reindexExplorer' },
  { method: 'get', path: '/explorer/start', auth: TEAM_APPROVAL, module: explorerService, fn: 'startBlockProcessing' },
  { method: 'get', path: '/explorer/restart', auth: TEAM_APPROVAL, module: explorerService, fn: 'restartBlockProcessing' },
  { method: 'get', path: '/explorer/stop', auth: TEAM_APPROVAL, module: explorerService, fn: 'stopBlockProcessing' },
  { method: 'get', path: '/explorer/rescan/:blockheight?/:rescanapps?', auth: TEAM_APPROVAL, module: explorerService, fn: 'rescanExplorer' },
  { method: 'get', path: '/apps/checkhashes', auth: TEAM_APPROVAL, module: appHashSyncService, fn: 'triggerAppHashesCheckAPI' },
  { method: 'get', path: '/apps/requestmessage/:hash', auth: TEAM_APPROVAL, module: messageVerifier, fn: 'requestAppMessageAPI' },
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
  { method: 'get', path: '/apps/apppause/:appname?/:global?', guards: ['alwaysRespond', 'requireBootSettled'], auth: TEAM_APPROVAL, module: appController, fn: 'appPause' },
  { method: 'get', path: '/apps/appunpause/:appname?/:global?', guards: ['alwaysRespond', 'requireBootSettled'], auth: TEAM_APPROVAL, module: appController, fn: 'appUnpause' },
  { method: 'get', path: '/apps/apptop/:appname?', auth: app('view', false), module: appInspector, fn: 'appTop' },
  { method: 'get', path: '/apps/applog/:appname?/:lines?', auth: app('view', false), module: appInspector, fn: 'appLog' },
  { method: 'get', path: '/apps/applogpolling/:appname?/:lines?/:since?', auth: app('view', false), module: appInspector, fn: 'appLogPolling' },
  { method: 'get', path: '/apps/appinspect/:appname?', auth: app('view', false), module: appInspector, fn: 'appInspect' },
  { method: 'get', path: '/apps/appstats/:appname?', auth: app('view', false), module: appInspector, fn: 'appStats' },
  { method: 'get', path: '/apps/appmonitor/:appname?/:range?', auth: app('view', false), module: appInspector, fn: 'appMonitorAPI' },
  { method: 'get', path: '/apps/appchanges/:appname?', auth: app('view', false), module: appInspector, fn: 'appChanges' },
  { method: 'post', path: '/apps/appexec', auth: app('console', true), module: appInspector, fn: 'appExec' },
  { method: 'get', path: '/apps/appremove/:appname?/:force?/:global?', guards: ['alwaysRespond', 'requireBootSettled'], auth: app('control', true), module: appUninstaller, fn: 'removeAppLocallyApi' },
  { method: 'get', path: '/apps/installapplocally/:appname?', guards: ['requireBootSettled', 'requirePolicyReady', 'requireUpnpKnown'], auth: TEAM_APPROVAL, module: appInstaller, fn: 'installAppLocally' },
  { method: 'get', path: '/apps/testappinstall/:appname?', guards: ['refuseBannedCaller', 'requireBootSettled', 'requirePolicyReady', 'requireUpnpKnown'], auth: NO_APPROVAL, module: appInstaller, fn: 'testAppInstall' },
  { method: 'get', path: '/apps/createfluxnetwork', auth: TEAM_APPROVAL, module: systemIntegration, fn: 'createFluxNetworkAPI' },
  { method: 'get', path: '/apps/rescanglobalappsinformation/:blockheight?/:removelastinformation?', auth: TEAM_APPROVAL, module: registryManager, fn: 'rescanGlobalAppsInformationAPI' },
  { method: 'get', path: '/apps/reindexglobalappsinformation', auth: TEAM_APPROVAL, module: registryManager, fn: 'reindexGlobalAppsInformationAPI' },
  { method: 'get', path: '/apps/reindexglobalappslocation', auth: TEAM_APPROVAL, module: registryManager, fn: 'reindexGlobalAppsLocationAPI' },
  { method: 'get', path: '/apps/redeploy/:appname?/:force?/:global?', guards: ['alwaysRespond', 'requireBootSettled', 'requirePolicyReady'], auth: app('control', true), module: advancedWorkflows, fn: 'redeployAPI' },
  { method: 'get', path: '/apps/redeploycomponent/:appname?/:component?/:force?', guards: ['alwaysRespond', 'requireBootSettled', 'requirePolicyReady'], auth: app('control', true), module: advancedWorkflows, fn: 'redeployComponentAPI' },
  { method: 'get', path: '/apps/reconstructhashes', auth: TEAM_APPROVAL, module: registryManager, fn: 'reconstructAppMessagesHashCollectionAPI' },
  // alwaysRespond, like the other retired routes: the body is byte-identical on
  // every call, so express fingerprints it with a strong ETag and any caller that
  // revalidates gets an empty 304 from the second call on. Explaining why the
  // endpoint stopped working is the only job these routes have left, and a repeat
  // caller could never read the explanation.
  { method: 'get', path: '/apps/startmonitoring/:appname?', guards: ['alwaysRespond'], auth: NO_APPROVAL, module: monitoringOrchestrator, fn: 'startAppMonitoringAPI' },
  { method: 'get', path: '/apps/stopmonitoring/:appname?/:deletedata?', guards: ['alwaysRespond'], auth: NO_APPROVAL, module: monitoringOrchestrator, fn: 'stopAppMonitoringAPI' },
  { method: 'get', path: '/apps/appmonitorstream/:appname?', guards: ['alwaysRespond'], auth: NO_APPROVAL, module: monitoringOrchestrator, fn: 'appMonitorStreamAPI' },
  { method: 'get', path: '/syncthing/metrics', auth: NO_APPROVAL, module: syncthingService, fn: 'getSyncthingMetrics' },
  { method: 'get', path: '/syncthing/metrics/health', auth: NO_APPROVAL, module: syncthingService, fn: 'getSyncthingHealthSummary' },
  { method: 'get', path: '/syncthing/metrics/history/:limit?', auth: NO_APPROVAL, module: syncthingService, fn: 'getSyncthingMetricsHistory' },
  { method: 'get', path: '/syncthing/peer/diagnostics', auth: NO_APPROVAL, module: syncthingService, fn: 'getPeerSyncDiagnosticsApi' },
  // POST PUBLIC methods route
  { method: 'post', path: '/id/verifylogin', auth: NO_APPROVAL, module: idService, fn: 'verifyLogin' },
  { method: 'post', path: '/id/providesign', auth: NO_APPROVAL, module: idService, fn: 'provideSign' },
  { method: 'post', path: '/id/checkprivilege', auth: NO_APPROVAL, module: idService, fn: 'checkLoggedUser' },
  { method: 'post', path: '/session/revoke', auth: NO_APPROVAL, module: sessionRevocations, fn: 'postRevocation' },
  { method: 'post', path: '/zelid/verifylogin', auth: NO_APPROVAL, module: idService, fn: 'verifyLogin' }, // DEPRECATED
  { method: 'post', path: '/zelid/providesign', auth: NO_APPROVAL, module: idService, fn: 'provideSign' }, // DEPRECATED
  { method: 'post', path: '/zelid/checkprivilege', auth: NO_APPROVAL, module: idService, fn: 'checkLoggedUser' }, // DEPRECATED
  // The rendezvous a wallet posts to, addressed by the sites that open it.
  { method: 'get', path: '/payment/paymentrequest', auth: NO_APPROVAL, module: paymentRelayService, fn: 'paymentRequest' },
  { method: 'post', path: '/payment/verifypayment', auth: NO_APPROVAL, module: paymentRelayService, fn: 'receivePaymentCallback' },
  { method: 'post', path: '/daemon/createrawtransaction', auth: NO_APPROVAL, module: daemonServiceTransactionRpcs, fn: 'createRawTransactionPost' },
  { method: 'post', path: '/daemon/decoderawtransaction', auth: NO_APPROVAL, module: daemonServiceTransactionRpcs, fn: 'decodeRawTransactionPost' },
  { method: 'post', path: '/daemon/decodescript', auth: NO_APPROVAL, module: daemonServiceTransactionRpcs, fn: 'decodeScriptPost' },
  { method: 'post', path: '/daemon/sendrawtransaction', auth: NO_APPROVAL, module: daemonServiceTransactionRpcs, fn: 'sendRawTransactionPost' },
  { method: 'post', path: '/daemon/createmultisig', auth: NO_APPROVAL, module: daemonServiceUtilityRpcs, fn: 'createMultiSigPost' },
  { method: 'post', path: '/daemon/verifymessage', auth: NO_APPROVAL, module: daemonServiceUtilityRpcs, fn: 'verifyMessagePost' },
  { method: 'post', path: '/daemon/getblockhashes', auth: NO_APPROVAL, module: daemonServiceBlockchainRpcs, fn: 'getBlockHashesPost' },
  { method: 'post', path: '/daemon/getspentinfo', auth: NO_APPROVAL, module: daemonServiceBlockchainRpcs, fn: 'getSpentInfoPost' },
  { method: 'post', path: '/daemon/getaddresstxids', auth: NO_APPROVAL, module: daemonServiceAddressRpcs, fn: 'getAddressTxids' },
  { method: 'post', path: '/daemon/getaddressbalance', auth: NO_APPROVAL, module: daemonServiceAddressRpcs, fn: 'getAddressBalance' },
  { method: 'post', path: '/daemon/getaddressdeltas', auth: NO_APPROVAL, module: daemonServiceAddressRpcs, fn: 'getAddressDeltas' },
  { method: 'post', path: '/daemon/getaddressutxos', auth: NO_APPROVAL, module: daemonServiceAddressRpcs, fn: 'getAddressUtxos' },
  { method: 'post', path: '/daemon/getaddressmempool', auth: NO_APPROVAL, module: daemonServiceAddressRpcs, fn: 'getAddressMempool' },
  { method: 'get', path: '/flux/streamchainpreparation', auth: NO_APPROVAL, module: fluxService, fn: 'streamChainPreparation' },
  { method: 'post', path: '/flux/streamchain', auth: NO_APPROVAL, module: fluxService, fn: 'streamChain' },
  // POST PROTECTED API - USER LEVEL
  { method: 'post', path: '/id/logoutspecificsession', auth: NO_APPROVAL, module: idService, fn: 'logoutSpecificSession' }, // ends only a login of the caller's own Flux ID
  { method: 'post', path: '/zelid/logoutspecificsession', auth: NO_APPROVAL, module: idService, fn: 'logoutSpecificSession' }, // DEPRECATED
  { method: 'post', path: '/apps/checkdockerexistance', guards: ['refuseBannedCaller'], auth: NO_APPROVAL, module: imageManager, fn: 'checkDockerAccessibility' },
  { method: 'post', path: '/apps/appregister', guards: ['refuseBannedCaller'], auth: NO_APPROVAL, module: registryManager, fn: 'registerAppGlobalyApi' },
  { method: 'post', path: '/apps/appupdate', guards: ['refuseBannedCaller'], auth: NO_APPROVAL, module: advancedWorkflows, fn: 'updateAppGlobalyApi' },
  { method: 'post', path: '/apps/getpublickey', guards: ['refuseBannedCaller'], auth: NO_APPROVAL, module: cryptographicKeys, fn: 'getPublicKey' },
  // POST PROTECTED API - FluxNode owner level
  { method: 'post', path: '/benchmark/signfluxnodetransaction', auth: NO_APPROVAL, module: benchmarkService, fn: 'signFluxTransactionPost' },
  { method: 'post', path: '/benchmark/signzelnodetransaction', auth: NO_APPROVAL, module: benchmarkService, fn: 'signFluxTransactionPost' }, // DEPRECATED
  // POST PROTECTED API - FluxTeam
  { method: 'post', path: '/flux/broadcastmessage', auth: TEAM_APPROVAL, module: fluxCommunicationMessagesSender, fn: 'broadcastMessageFromUserPost' },
  { method: 'post', path: '/flux/broadcastmessagetooutgoing', auth: TEAM_APPROVAL, module: fluxCommunicationMessagesSender, fn: 'broadcastMessageToOutgoingFromUserPost' },
  { method: 'post', path: '/flux/broadcastmessagetoincoming', auth: TEAM_APPROVAL, module: fluxCommunicationMessagesSender, fn: 'broadcastMessageToIncomingFromUserPost' },
  // What is left of FluxShare: an operator collects the files a previous
  // release let them put on the node. Read only, and the node's operator only -
  // the token that served a file to whoever held the link is gone with the rest.
  { method: 'get', path: '/apps/fluxshare/getfolder/:folder?', auth: NO_APPROVAL, module: fluxshareService, fn: 'fluxShareGetFolder' },
  { method: 'get', path: '/apps/fluxshare/getfile/:file?', auth: DOWNLOAD, module: fluxshareService, fn: 'fluxShareDownloadFile' },
  // Handing the file operation image to a node that cannot reach the registry.
  // Open to other Flux nodes rather than to an owner: it carries no app data,
  // and a node needing it has nobody to authenticate as.
  { method: 'get', path: '/apps/fileoperationimage/:imageid', auth: NO_APPROVAL, module: volumeExecutor, fn: 'serveImageToPeer' },
  // Volume Browser
  { method: 'get', path: '/apps/getfolderinfo/:appname?/:component?/:folder?', auth: app('files', false), module: fileQueryService, fn: 'getAppsFolder' },
  { method: 'get', path: '/apps/createfolder/:appname?/:component?/:folder?', guards: ['requireBootSettled'], auth: app('files', true), module: fileSystemManager, fn: 'createAppsFolder' },
  { method: 'get', path: '/apps/renameobject/:appname?/:component?/:oldpath?/:newname?', guards: ['requireBootSettled'], auth: app('files', true), module: fileSystemManager, fn: 'renameAppsObject' },
  { method: 'get', path: '/apps/removeobject/:appname?/:component?/:object?', guards: ['requireBootSettled'], auth: app('files', true), module: fileSystemManager, fn: 'removeAppsObject' },
  // Every endpoint that answers 202 points here: one status resource, one
  // status enum, one error shape, so a client polls the same way whatever it
  // started.
  { method: 'get', path: '/apps/operations/:jobId', auth: NO_APPROVAL, module: operationsController, fn: 'getOperation' },
  { method: 'delete', path: '/apps/operations/:jobId', auth: NO_APPROVAL, module: operationsController, fn: 'cancelOperation' },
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
  { method: 'get', path: '/explorer/issynced', cache: '30 seconds', auth: NO_APPROVAL, module: explorerService, fn: 'isExplorerSynced' },
  { method: 'get', path: '/flux/eventstream', auth: NO_APPROVAL, module: fluxEventBus, fn: 'sseHandler' },
  // Cadence, read rather than streamed - see the rule at the top of
  // fluxEventBus.js. 404s in production, like the stream above.
  { method: 'get', path: '/flux/testcounters', auth: NO_APPROVAL, module: fluxEventBus, fn: 'countersHandler' },
  // Pauses a named code path while a test holds a window open - see
  // checkpoint() in fluxEventBus.js. 404s in production, like the counters.
  { method: 'post', path: '/flux/testcheckpoints', auth: NO_APPROVAL, module: fluxEventBus, fn: 'checkpointsHandler' },
  // State, read at the moment of asking - see the rule at the top of
  // fluxEventBus.js. Uncached by design. 404s in production, like the routes above.
  { method: 'get', path: '/flux/teststate/:name', auth: NO_APPROVAL, module: fluxEventBus, fn: 'snapshotHandler' },
];
