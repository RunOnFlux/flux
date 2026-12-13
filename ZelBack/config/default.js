// eslint-disable-next-line prefer-const
let userconfig = require(require('../runtimePaths').userconfigPath());
const volumeToolsImage = require('./volumeToolsImage.json');
const networks = require('./networks');

// The Flux network this node runs on. Every network-dependent value below comes
// from its profile; a network with no usable profile stops FluxOS here, at load.
const network = userconfig.initial.network ?? 'mainnet';
const net = networks.profileFor(network);

const dbPrefix = '';

module.exports = {
  network,
  loglevel: 'debug', // severity ordering specified by RFC5424
  testEventStream: false,
  system: {
    bootIdPath: '/proc/sys/kernel/random/boot_id',
    heartbeatIntervalMs: 30000,
    // Boot's one deadline from FluxOS's start (services/utils/bootDeadline.js): the
    // absence grace (fluxapps.absenceGraceS) less the time a machine takes to come back.
    bootDeadlineMs: 300000,
  },
  peers: {
    wsPingIntervalMs: 15000,
    wsMaxMissedPongs: 3,
  },
  confirmation: {
    pollIntervalMs: 30000,
    daemonStaleMs: 7500000,
  },
  server: {
    allowedPorts: [16127, 16137, 16147, 16157, 16167, 16177, 16187, 16197],
    apiport: 16127, // homeport is -1, ssl port is +1
    fluxNodeServiceAddress: '169.254.43.43',
  },
  fluxadm: {
    // ed25519 public keys granted maintenance SSH access on legacy nodes via a
    // dedicated hardened sshd instance on apiport - 5. Nodes reconcile
    // authorized_keys to exactly this list, so rolling a key is a normal
    // FluxOS release. An empty list disables the feature and revokes any
    // previously installed access.
    sshAuthorizedKeys: [
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIfVQ1HBlOYD61OEzV19gSWPG6yVWvz+TyHXflXIHsPg fluxadm-legacy',
    ],
  },
  // A thread of a process FluxOS depends on that stays in the kernel without
  // running for one interval holds the node back from new placements, and for
  // stuckIntervals intervals takes it out of service until it reboots. Its apps
  // are then asked to stop all at once, and whatever of them can still run after
  // stopWindowMs is killed: longer than the slowest removal of a component seen on
  // the fleet (39 s), which stops it first.
  hostStall: {
    readIntervalMs: 5 * 60 * 1000,
    stuckIntervals: 6,
    stopWindowMs: 60 * 1000,
  },
  // The check that this node's CPUs compute correctly (services/cpuVerifyService.js), run
  // while no app does: every goodIntervalMs, and every badIntervalMs on a node whose CPU
  // was found bad, until passesToReturn passes in a row and for watchMs after them.
  cpuVerify: {
    program: '/usr/libexec/flux/flux-cpuverifyd',
    seconds: 2,
    killAfterMs: 15 * 1000,
    passesToReturn: 3,
    goodIntervalMs: 6 * 60 * 60 * 1000,
    badIntervalMs: 10 * 60 * 1000,
    watchMs: 60 * 60 * 1000,
  },
  // The least time between two fetches of the node list: under the 30 s block
  // time, so the list refreshes on every block.
  networkState: {
    minFetchIntervalMs: 25000,
  },
  // A node that keeps going out of service is held out longer each time. Its
  // episodes are counted over the last windowBlocks; a 1st or 2nd keeps it from
  // new apps for quarantineBlocks once back in service, the 3rd holds it out for
  // shortHoldBlocks and then from new apps for heldQuarantineBlocks, and the 4th
  // and later hold it out for longHoldBlocks. 120 blocks is one hour of 30 s blocks.
  dosRecurrence: {
    windowBlocks: 2880,
    quarantineBlocks: 120,
    heldQuarantineBlocks: 720,
    shortHoldBlocks: 720,
    longHoldBlocks: 2880,
  },
  database: {
    url: '127.0.0.1',
    port: 27017,
    // How long one round trip, or the wait for a pooled connection, may take
    // before the call fails. callTimeoutMs bounds every call on the main client:
    // over four times the slowest healthy round trip seen on the fleet.
    // maintenanceCallTimeoutMs bounds the client for the named long operations:
    // index builds, the explorer restore's deletes and the registry rebuild.
    // quickCallTimeoutMs bounds every step of a call on the client for callers
    // that cannot wait long (dbHelper.onQuickClient), finding the server
    // included. A local write takes milliseconds.
    callTimeoutMs: 60 * 1000,
    maintenanceCallTimeoutMs: 15 * 60 * 1000,
    quickCallTimeoutMs: 5 * 1000,
    // The database is suspect, and the node takes on no new apps, once
    // suspectRoundTrips round trips have run out within suspectWindowMs. It stops
    // being suspect suspectWindowMs after the last one.
    suspectRoundTrips: 4,
    suspectWindowMs: 30 * 60 * 1000,
    local: {
      database: `${dbPrefix}zelfluxlocal`,
      collections: {
        loggedUsers: 'loggedusers',
        activeLoginPhrases: 'activeloginphrases',
        activeSignatures: 'activesignatures',
        // a login's signature, read by the login websocket for the first minute
        // after the login; a login row never holds it
        loginSignatures: 'loginsignatures',
        // session grants: request nonces and team approval ids a node has accepted,
        // each held until it can no longer be presented
        sessionReplay: 'sessionreplay',
        geolocation: 'geolocation',
        benchmark: 'benchmark',
        appTamperingEvents: 'apptamperingevents',
        nodeStartupTracker: 'nodestartuptracker',
        policyDocuments: 'policydocuments', // last-known-good network policy documents, so an unreachable source does not drop enforcement
        ipRanges: 'ipranges', // the IP location baseline, one document per allocated range, rebuilt and swapped in whole
        nodeLocations: 'nodelocations', // per-node view derived from the baseline, invalidated when a new baseline lands
        ownAddress: 'ownaddress', // the address this node last adopted as its own, and the one it moved from
        dosRecurrence: 'dosrecurrence', // the heights of this node's recent DOS episodes, and the holds they put on it
        upnpMappings: 'upnpmappings', // every UPnP mapping this node asked its router for and has not seen removed
        syncthingDroppedDevices: 'syncthingdroppeddevices', // each device this node took out of an app folder and has not added back
        unannouncedRemovals: 'unannouncedremovals', // removals this node could not announce when it made them, until their location row would have expired
      },
    },
    daemon: {
      database: `${dbPrefix}zelcashdata`,
      collections: {
        scannedHeight: 'scannedheight',
        fluxnodeAddresses: 'fluxnodeaddresses',
        appsHashes: 'zelappshashes',
      },
    },
    appslocal: {
      database: `${dbPrefix}localzelapps`,
      collections: {
        appsInformation: 'zelappsinformation',
        appsRuntimeState: 'zelappsruntimestate', // node-local runtime state, one document per installed app: placement, leaving mark, and each component's controller state
        appsInstructionsApplied: 'zelappsinstructionsapplied', // the app instructions this node has carried out, kept through reinstalls
      },
    },
    appsglobal: {
      database: `${dbPrefix}globalzelapps`,
      collections: {
        appsMessages: 'zelappsmessages', // storage for all flux apps messages done on flux network
        appsInformation: 'zelappsinformation', // stores actual state of flux app configuration info - initial state and its overwrites with update messages
        appsTemporaryMessages: 'zelappstemporarymessages', // storages for all flux apps messages that are not yet confirmed on the flux network
        appsHeldMessages: 'zelappsheldmessages', // temp app messages received and not yet checked
        appsMessagesStaging: 'zelappsmessagesstaging', // messages fetched from peers in bulk, held until this node has verified them
        appsLocations: 'zelappslocation', // stores location of flux apps as documents containing name, hash, ip, obtainedAt
        appsInstallingLocations: 'appsinstallinglocations', // stores install location of flux apps as documents containing name, ip, obtainedAt
        appsInstallingErrorsLocations: 'appsInstallingErrorsLocations', // stores install errors location of flux apps as documents containing name, hash, ip, obtainedAt
        appStateEvents: 'appstateevents', // event log for running app state (apprunning, sigterm, appremoved, evicted)
        nodeOperators: 'nodeoperators', // the latest fluxnodeoperator announcement of each listed node, by collateral
        appsInstallingBroadcasts: 'fluxappinstallingbroadcasts', // stores signed appinstalling broadcasts for sync
        appsInstallingErrorsBroadcasts: 'fluxappinstallingerrorsbroadcasts', // stores signed appinstalling error broadcasts for sync
        // session revocations, each held as the signed line it was verified from until
        // what it refuses could no longer be presented (sessionGrants/sessionStores.js)
        sessionRevocations: 'sessionrevocations',
        // each app's instructions: what its owner, the flux team or a delegate has set for it on
        // every node holding it, as the signed lines they were verified from (appInstructions)
        appInstructions: 'appinstructions',
      },
    },
    chainparams: {
      database: `${dbPrefix}chainparams`,
      collections: {
        chainMessages: 'chainmessages', // soft fork messages occuring on chain, Messages have immediate activation from its occurance blockheight (next blockheight mined are already new specs enforced)
        // height, txid, message, version (version X_ determines the value of adjustment p_ specifies new price structure as per fluxapps.price array values)
      },
    },
  },
  logConsole: false,
  upnp: {
    gatewayUrl: '',
    nodeIp: '',
    // The stale-mapping cleanup's wall-clock cycle, eight slots long: a node runs
    // its cleanup once per start, in the slot its api port's tens digit names, and
    // the slot is the pass's whole budget (upnpService.removeStaleMappings).
    cleanupCycleMs: 10 * 60 * 1000,
    // a removal of this node's own mapping the router refuses is asked again
    // after this long, the wait doubling up to removalRetryMaxMs
    removalRetryFirstMs: 30 * 1000,
    removalRetryMaxMs: 60 * 1000,
    // A UPnP node whose router does not answer its verification, or does not take
    // its own ports, asks again after this long, the wait doubling up to
    // verifyRetryMaxMs, until the router does (upnpService.startMapping).
    verifyRetryFirstMs: 10 * 1000,
    verifyRetryMaxMs: 120 * 1000,
    // The lease a test mapping is made with on a router that keeps one, so a
    // mapping the router took after this node stopped waiting for its answer
    // goes when the lease ends. Longer than a test holds its mapping: two
    // protocols, each up to three router requests of the client's 10 s
    // (upnpRouter.mapProtocol), then the port test's 10 s question to a peer
    // (availabilityChecker.checkMyAppsAvailability) - under 100 s.
    testMappingLeaseS: 3 * 60,
    // The lease long-lived mappings (the node's own ports, each app's) are made
    // with on a router that renews a lease when the mapping is added again
    // (upnpService.learnLeaseRenewal), so the mappings of a node that stops go
    // when it last refreshed them plus this. A refresh
    // (fluxapps.portRestoreIntervalMs) leaves a mapping made since the last one
    // (portReconciler.wantedMaps), so a renewed mapping has three refreshes
    // inside its lease and a new one two.
    longLivedLeaseS: 35 * 60,
    // The lease learnLeaseRenewal tests with: renewed halfway through, looked up
    // 10 s after it would have ended - before the renewed lease ends only while
    // half of this is longer than those 10 s.
    renewalTestLeaseS: 60,
    // How long one turn on the router may run (portReconciler.onRouter): a turn
    // is a few requests, each answered in milliseconds by nearly every router.
    turnLimitMs: 60 * 1000,
    // Where flux-upnpd maps the node's ports: an app whose port it has reported
    // failing to map for this long is removed (portManager.removeAppsWithFailingPorts).
    failingAppRemovalMs: 30 * 60 * 1000,
  },
  benchmark: {
    host: '127.0.0.1',
    port: net.benchmark.port,
    rpcport: net.benchmark.rpcport,
  },
  daemon: {
    host: '127.0.0.1',
    chainValidHeight: net.daemon.chainValidHeight,
    port: net.daemon.port,
    rpcport: net.daemon.rpcport,
    initialHeaderFloor: net.daemon.initialHeaderFloor,
    chainSubdir: net.daemon.chainSubdir,
    zmqport: 16123,
    subscriptions: {
      // Shallow on purpose: falling behind becomes a sequence gap, and a gap is
      // answered by reading fluxd again over RPC.
      receiveHighWaterMark: 400,
      // fluxd answers ZMTP heartbeats but never sends them, so this side decides how
      // soon an open but dead socket is noticed: at worst the interval plus the
      // timeout, inside one block.
      heartbeatIntervalMs: 5000,
      heartbeatTimeoutMs: 20000,
      reconnectIntervalMs: 500,
      reconnectMaxIntervalMs: 15000,
      connectTimeoutMs: 3000,
      // Four blocks with none announced: fluxd is asked for its height. Under half of
      // the time a height is taken as current for (isDaemonSynced), so a slow stretch
      // of the chain never reads as a fluxd that is not synced.
      silenceThresholdMs: 120000,
    },
  },
  minimumFluxBenchAllowedVersion: '6.2.0',
  minimumFluxOSAllowedVersion: net.minimumFluxOSAllowedVersion,
  // The first release that reads a message signed by a runtime key (version 2:
  // the sender's collateral and fluxd's certificate in place of a public key).
  // Once minimumFluxOSAllowedVersion is at least this, a node whose fluxd
  // certifies its runtime key signs in that form (services/utils/nodeSigner.js).
  // Raise a network's floor to this release before fluxd's node identity
  // activates on it: each node reads the floor from its own release, so raising
  // it while the identity is active splits the network between nodes that sign
  // only version 2 and nodes that drop it.
  runtimeKeySignsFrom: '8.26.0',
  // The first release that accepts session grants. A node accepts them, and the
  // revocation messages, once minimumFluxOSAllowedVersion is at least this, so every
  // node a revocation must reach relays it (sessionGrants/sessionAuth.js).
  sessionGrantsFrom: '8.28.0',
  // The first release whose nodes pass app holders' entries over app neighbours. An app's
  // holders take turns from them once minimumFluxOSAllowedVersion is at least this, so every
  // neighbour a holder sends to answers (appNeighbours/appTurns.js). Never above
  // sessionGrantsFrom: a redeploy or reinstall instruction has no other turns to take.
  appNeighboursFrom: '8.28.0',
  sessionRevocationsFromHeight: net.sessionRevocationsFromHeight,
  // The NodeJS this process runs on. Below the floor a node fails whichever
  // paths need what the runtime lacks, one at a time and silently, instead of
  // reporting itself unfit. Unset allows: the check runs bare in
  // startFluxFunctions, whose catch re-enters it.
  minimumNodeJsAllowedVersion: '24.14.1',
  minimumSyncthingAllowedVersion: '2.0.10',
  // The Docker a node runs: the oldest release FluxOS supports. 28.0 rewrote
  // Docker's networking rules and its patch releases fixed them; 28.1.1 is the
  // oldest release the fleet runs in numbers.
  minimumDockerAllowedVersion: '28.1.1',
  // The MongoDB a node runs: the oldest release FluxOS supports. From 6.0 a
  // $group or $sort past the memory limit spills to disk rather than failing,
  // which the registry rebuild and the duplicate merges at boot rely on; the
  // patch level is the oldest 6.0 release the fleet runs in numbers.
  minimumMongoDbAllowedVersion: '8.0.20',
  fluxTeamFluxID: net.fluxTeamFluxID,
  fluxSupportTeamFluxID: net.fluxSupportTeamFluxID,
  deterministicNodesStart: 558000,
  fluxapps: {
    latestSupportedSpecVersion: 8, // version changes on app updates must target this version
    // reconciler crash-recovery backoff: ladder of waits between restart attempts,
    // and the run length that counts as stable (resets the ladder)
    crashBackoffDelaysMs: [0, 30000, 300000, 900000, 1800000],
    crashBackoffStableRunMs: 600000,
    // how long a container must stay up to count as having run on this node
    firstRunProofMs: 60000,
    // Backstop for images whose entrypoint discards the payload's exit status.
    // A clean exit proves nothing, so for those images restart RATE is the only
    // fault evidence left and this is the only thing that ever paces them.
    // This many automatic restarts inside the window is treated as a crash and
    // enters the ladder above, which reaches anything restarting closer together
    // than window/count - 60s apart at these values. Slower is deliberately left
    // alone: Palworld's segfault-restart cycle is ~77s at its worst, and coming
    // straight back is better for the customer than being paced.
    // Keep the window wider than the reconciler's retry interval times this
    // count. A container that fails to START never ran, so it is never a fault
    // and never walks the ladder directly - it reaches it only by filling this
    // window, and a window narrower than that retries forever.
    // Counted as restarts ALREADY RECORDED, so at 5 the sixth restart is the one
    // that earns a rung and the seventh is the first one held back.
    restartBurstCount: 5,
    restartBurstWindowMs: 300000,
    // How long a finished operation stays readable at /apps/operations/:jobId,
    // and how long a client is told to wait between polls while one runs. A
    // RUNNING job never expires - only terminal ones are retained on a clock.
    operationRetentionMs: 60 * 60 * 1000,
    operationRetryAfterSeconds: 2,
    // File operations on an app's volume, each run in a throwaway container.
    volumeOperations: {
      // The tag is the NAME and the id is the PROOF, and they rotate together.
      //
      // In their own file because the harness reads them too, and reads them
      // from here rather than repeating them: a rebuilt image must not leave
      // the harness testing something the fleet does not run.
      //
      // A tag alone decides nothing: it is mutable at the registry, and one
      // inside an image a peer hands over is whatever that peer wrote in it. So
      // what a node runs is decided by the image id - the digest of the image's
      // own config - which is checked on every path, whether the image arrived
      // from the registry, from a peer, or was already here. An id is per
      // architecture, hence one for each.
      //
      // ROTATING THIS MEANS CHANGING BOTH, which is why they sit together. An
      // id belongs to a specific build: the same commit rebuilt under a new tag
      // carries different labels and therefore a different id. Read them from
      // the release that published the tag, never from a previous one. A tag
      // moved without its ids is refused by every node, loudly, which is the
      // right direction to fail in but is not something to discover during a
      // rollout.
      //
      // It also means rotating the image needs a FluxOS release, which is
      // deliberate rather than a limitation to work around. What the image does
      // is coupled to the code that drives it - the staging names it creates are the
      // ones swept here, so a change to one is a change to both - and the
      // alternative,
      // publishing the pin where the fleet reads policy, would let a merge
      // choose the program every node runs as root over an app's volume, with
      // no staged rollout. The urgency that would buy is small: the container
      // has no network, a read-only rootfs, every capability dropped but three,
      // and one volume mounted, so a CVE in what it packages is not reachable
      // the way one in a network-facing service is.
      //
      // What the image DOES is proven in its own repository, not here: the
      // ceiling, the link refusal, discarding staging, the atomic exchange the
      // publish is made of, and the signal handling all have tests there
      // that run in a container configured exactly as this one configures it,
      // on both architectures. Nothing in this repository can exercise them,
      // and a reviewer looking only here should not conclude they are
      // unexercised.
      ...volumeToolsImage,
      // One per app stops a single owner monopolising a node; the node-wide cap
      // stops the disk being saturated by several at once. A reached limit is
      // refused rather than queued - a queued request waits silently behind
      // someone else's long copy until an intermediate proxy kills it.
      // How widely the fleet's registry fetch is spread. Only the registry is
      // spread: it is the one place every node reaches at once, where asking
      // peers costs the fleet nothing it does not already have. Configurable so
      // a test fleet can watch a window it would otherwise sit inside of.
      prefetchWindowMs: 6 * 60 * 60 * 1000,
      maxConcurrentPerApp: 1,
      maxConcurrentPerNode: 4,
      // How long an operation may make NO progress before it is stopped. Not a
      // limit on how long it may run: moving a hundred gigabytes legitimately
      // outruns any wall clock short enough to be useful, and a fixed ceiling
      // cannot tell that from a wedged container. The volume's own usage is
      // read every tick anyway, so "has this written or deleted anything at
      // all recently" is free and is the question actually worth asking.
      // Generous, because a slow disk under load is not a stuck one.
      stallTimeoutMs: 10 * 60 * 1000,
      // The floor an upload has to keep to count as still sending. Bytes from
      // the caller are the only evidence a slow upload is alive - it moves no
      // whole filesystem block for minutes, so the volume reads as idle - but
      // the evidence has to be a RATE. Treating any byte at all as progress
      // lets one byte per window hold a slot until the request itself times
      // out two hours later, and four of those block every file operation on
      // the node for every app on it.
      //
      // Set where a caller below it could not finish anyway: 64 kbit/s carries
      // ~58MB in the two hours server.requestTimeout allows, so this mostly
      // writes down a limit that already exists. It clears the worst usable
      // mobile link by a wide margin and sits thousands of times above the
      // trickle it is here to stop.
      minUploadBitsPerSecond: 64 * 1000,
      // Bounds a runaway archive. How much can be WRITTEN is already capped by
      // the size of the volume itself.
      memoryBytes: 512 * 1024 * 1024,
      pidsLimit: 256,
      // One core per operation. tar and zip are single-threaded, so this mostly
      // writes down what they already use - what it bounds is the tool that is
      // not: anything in the image that spawns workers has pidsLimit's worth of
      // processes to do it with, and without a quota one operation takes every
      // core the node has. The worst case across the pool is
      // maxConcurrentPerNode cores, and contention inside it is settled by
      // CpuShares in the executor's HostConfig: file operations yield to the
      // applications, which are the tenants the node is for.
      cpuCores: 1,
      // How long a cancelled operation is given to stop of its own accord. The
      // container is sent SIGTERM, which flux-op traps to stop the command and
      // reclaim its staging directory; only after this does docker escalate to
      // SIGKILL, which reaches neither - the executor's own deferred reclaim
      // then removes what was staged. Long enough to remove a large staging
      // tree, short enough that a cancel still feels like one.
      cancelGraceSeconds: 15,
      // How often a running operation is looked at: one tick reports that it is
      // alive, notices a cancellation, and reads how far it has got. Nothing is
      // holding a request open to receive any of it - the endpoints answered 202
      // before the work began - so this is the resolution of a poll, not a
      // keepalive.
      progressIntervalMs: 2000,
      // The free space an operation writing into staging leaves the
      // application. Below it the operation is stopped and its staging
      // reclaimed. It is read every progressIntervalMs, so it has to cover what
      // the operation and the application can write between two reads: 64 MiB
      // is 32 MB/s from each over one 2 s tick.
      minFreeBytes: 64 * 1024 * 1024,
    },
    price: net.fluxapps.price,
    fluxUSDRate: 0.6,
    usdprice: {
      height: -1, // height from which price spec is valid
      cpu: 0.15, // per 0.1 cpu core,
      ram: 0.05, // per 100mb,
      hdd: 0.02, // per 1gb,
      minPrice: 0.01, // minimum price that has to be paid for registration or update. Flux listens only to message above or equal this price
      port: 2, // additional price per enterprise port
      scope: 4, // additional price for application targetting specific nodes, private images
      staticip: 2, // additional price per application for targetting nodes that have static ip address
      fluxmultiplier: 0.95, // discount given if payed with flux 1 would be 0%
      multiplier: 1, // multiplier in case we want to increase prices globaly
      minUSDPrice: 0.99, // min. usd price that can be paid with stripe/paypal.
    },
    teamSupportAddress: net.fluxapps.teamSupportAddress,
    usersToExtend: net.fluxapps.usersToExtend,
    // restartAlwaysOwners removed — all containers use restart policy 'no', FluxOS manages startup
    appSpecsEnforcementHeights: net.fluxapps.appSpecsEnforcementHeights,
    storageHost: net.fluxapps.storageHost,
    address: net.fluxapps.address,
    addressMultisig: net.fluxapps.addressMultisig,
    addressMultisigB: net.fluxapps.addressMultisigB,
    multisigAddressChange: net.fluxapps.multisigAddressChange,
    epochstart: net.fluxapps.epochstart,
    publicepochstart: net.fluxapps.publicepochstart,
    explorerInsightSkipRanges: net.fluxapps.explorerInsightSkipRanges,
    portMinLegacy: 31000, // ports 30000 - 30999 are reserved for local applications
    portMaxLegacy: 39999,
    portBlockheightChange: net.fluxapps.portBlockheightChange,
    portMin: 1,
    portMax: 65535,
    bannedPorts: ['16100-16299', '26100-26299', '30000-30099', 8384, 27017, 22, 23, 25, 3389, 5900, 5800, 161, 512, 513, 5901, 3388, 4444, 123, 53],
    enterprisePorts: ['0-1023', 8080, 8081, 8443, 6667],
    upnpBannedPorts: [],
    maxImageSize: 5000000000, // 5000mb
    minimumInstances: net.fluxapps.minimumInstances,
    minimumInstancesV8: 1,
    minimumInstancesV8Block: net.fluxapps.minimumInstancesV8Block,
    maximumInstances: 100,
    maxAppsPerNode: 200,
    minOutgoing: net.fluxapps.minOutgoing,
    minUniqueIpsOutgoing: net.fluxapps.minUniqueIpsOutgoing,
    minIncoming: net.fluxapps.minIncoming,
    incomingCapFloor: net.fluxapps.incomingCapFloor,
    minUniqueIpsIncoming: net.fluxapps.minUniqueIpsIncoming,
    minHashSyncPeers: net.fluxapps.minHashSyncPeers,
    minUpTime: net.fluxapps.minUpTime,
    // How often this node asks a peer whether it can reach it: every
    // availabilityCheckIntervalMs while it can, availabilityRecheckMs after it
    // could not, so a verdict from one bad moment clears.
    availabilityCheckIntervalMs: 5 * 60 * 1000,
    availabilityRecheckMs: 60 * 1000,
    // What each minute with too few peer connections adds to a reachable node's
    // DOS state: out of service once it passes 10, about 77 minutes at 0.13.
    peerShortfallDosPerMinute: 0.13,
    // While this node knows no address of its own it asks benchmark to detect its
    // public IP this often.
    // Benchmark caches an address it found for 69 s and none it failed to find, so
    // each ask while none is known is a fresh lookup against public IP services.
    publicIpAskIntervalMs: 15 * 1000,
    // The apps port check. timeoutsMs: how long it waits before testing again
    // after a pass, an error, a failed port, once its count reaches the DOS
    // threshold, and after an app error. thresholds: once portsHighEdge ports
    // have failed, each further failure counts four toward dos, where the node is
    // held out of service; a pass while more than portsLowEdge ports stand failed
    // retests another of them.
    appsPortCheck: {
      timeoutsMs: {
        default: 3600000,
        error: 60000,
        failure: 15000,
        dos: 300000,
        appError: 240000,
      },
      thresholds: {
        dos: 100,
        portsHighEdge: 100,
        portsLowEdge: 80,
      },
    },
    appSyncPeerThreshold: net.fluxapps.appSyncPeerThreshold,
    appSyncDegradedThreshold: net.fluxapps.appSyncDegradedThreshold,
    appSyncMinCompletions: net.fluxapps.appSyncMinCompletions,
    appSyncMinPeerUptime: net.fluxapps.appSyncMinPeerUptime,
    appSyncListenMinutes: net.fluxapps.appSyncListenMinutes,
    // A NODE WHOSE PEER SET KEEPS COLLAPSING SHOULD BE TAKEN OUT OF SERVICE.
    //
    // A "dip" is the fall edge of the same hysteretic pair the rest of this
    // block uses: the peer count crossing below appSyncDegradedThreshold having
    // been above appSyncPeerThreshold. That is not a wobble. Measured over a
    // random sample of 228 fleet nodes and ~20,700 node-hours (2026-09-12), a
    // node carries 26 peers at the tenth percentile and 36 at the median, and
    // the lowest count seen at any of 890 connectivity diagnoses was 7 - not one
    // observation at or below 4. Reaching the floor means losing roughly ninety
    // per cent of the peer set, so one dip is already an outage rather than a
    // bad minute, and the tally is a count of outages.
    //
    // Five, not the three that "keeps dipping in and out" would justify on its
    // own, because a regional network outage can take the whole set and a node
    // must not lose its customers' apps over one of those. Deliberately loose
    // to begin with: the rule is inert on the healthy fleet at any of these
    // values, and it is easier to tighten a threshold that never fires than to
    // give an operator their volumes back.
    //
    // NOT the 5-in-2-hours of UNSTABLE_DISCONNECT_THRESHOLD in FluxPeerManager,
    // which they happen to match. That one counts disconnects of INDIVIDUAL
    // peers, where there are three dozen candidates and five events is cheap.
    // This counts the node's own set, which is one thing. Same numbers, and
    // they are not the same number.
    peerSetDipDosThreshold: 5,
    peerSetDipWindowMinutes: 120,
    // Only the RELEASE needs a clock. A dip is judged as it arrives; a node that
    // has stabilised produces no events at all, so without a tick it would hold
    // the DOS until something unrelated happened to it.
    //
    // Coupled to the window, not chosen: it is the granularity of a two-hour
    // decision, so the pair compresses together. 120:1 is the ratio a harness
    // has to keep when it shortens the window, or the suite is measuring the
    // tick instead of the rule.
    peerSetDipEvaluateMs: 60 * 1000,
    // Which Flux node answers when this node dials an address (peerIdentityService).
    // A verified identity is reused for longest, since it changes only when an
    // address changes hands; a misroute is rechecked soon, since the fault is on
    // this node's side and its operator is expected to fix it.
    peerIdentityTimeoutMs: 5 * 1000,
    peerIdentityVerifiedTtlMs: 30 * 60 * 1000,
    peerIdentityMisroutedTtlMs: 2 * 60 * 1000,
    peerIdentityUnverifiableTtlMs: 10 * 60 * 1000,
    peerIdentityUnreachableTtlMs: 60 * 1000,
    // How long a partner's introduction - its identity, signed when it calls in -
    // is relied on. Twice the verified TTL, since a partner introduces itself each
    // time it verifies this node.
    peerIdentityIntroductionTtlMs: 60 * 60 * 1000,
    // How often this node checks that its calls to other nodes reach them
    // (outboundPathService).
    outboundPathCheckIntervalMs: 10 * 60 * 1000,
    installation: {
      delay: 120, // in seconds
    },
    // How an app's holders take turns going down (appNeighbours/appTurns.js). The same on every
    // node of a network: every holder computes the same groups and turns from them.
    appTurns: {
      // A group is this share of the app's instances, at least one holder; one holder when a
      // component syncs its data.
      sharePercent: 10,
      // How many holders of other groups may be down when a holder goes.
      budget: 1,
      // How many holders stuck down on an operation stop it.
      stopAt: 2,
      // A turn: a slot per component of the app, then the quiet part.
      slotMsPerComponent: 30 * 1000,
      // How long a switch is down per component: a turn's late-start point.
      switchMsPerComponent: 20 * 1000,
      quietMs: 60 * 1000,
      // How long a holder shrinking a volume in place counts as down.
      inPlaceShrinkMs: 60 * 60 * 1000,
    },
    blocksLasting: 22000, // by default registered app will live for 22000 of blocks 44000 minutes ~= 1 month
    minBlocksAllowance: 5000, // app can be registered for a minimum of this blocks ~ 1 week
    newMinBlocksAllowance: 100, // app can be registered for a minimum of this blocks ~ 3 hours - to allow users to cancel application subscription
    newMinBlocksAllowanceBlock: net.fluxapps.newMinBlocksAllowanceBlock,
    cancel1BlockMinBlocksAllowance: 1, // app can be registered for a minimum of 1 block for cancellation purposes
    cancel1BlockMinBlocksAllowanceBlock: net.fluxapps.cancel1BlockMinBlocksAllowanceBlock,
    maxBlocksAllowance: 264000, // app can be registered up for a maximum of this blocks ~ 1 year
    postPonMaxBlocksAllowance: 1056000, // after PON fork, chain works 4x faster, so max blocks is 4x higher ~ 1 year
    daemonPONFork: net.fluxapps.daemonPONFork,
    blocksAllowanceInterval: 1000, // ap differences can be in 1000s - more than 1 day
    removeBlocksAllowanceIntervalBlock: net.fluxapps.removeBlocksAllowanceIntervalBlock,
    expireFluxAppsPeriod: 100, // every 100 blocks we run a check that deletes apps specifications and stops/removes the application from existence if it has been lastly updated more than 22k blocks ago
    updateFluxAppsPeriod: 9, // every 9 blocks we check for reinstalling of old application versions
    removeFluxAppsPeriod: 11, // every 11 blocks we check for more than maximum number of instances of an application
    benchUpnpPeriod: 6480, // every 9 days execute upnp bench
    imageReapPeriod: 720, // every day remove the images nothing wants
    hddFileSystemMinimum: 10, // right now 10, to be decreased to a minimum of 5GB of free space on hdd for docker with v8 specs activation
    defaultSwap: 2, // 2gb swap memory minimum, this is in gb
    swapPoolMaxAreas: 24, // swap areas the kernel switches on at once (MAX_SWAPFILES of the Arcane kernels)
    applyMinimumPriceOn3Instances: net.fluxapps.applyMinimumPriceOn3Instances,
    applyMinimumForExtraInstances: net.fluxapps.applyMinimumForExtraInstances,
    latestAppSpecification: 8,
    bootDelayMultiplier: 1,
    spawnDelayMs: 0,
    removalSpacingMs: 60000,
    // How long one app's removal may take, when every app is removed, before the
    // next app's starts. A removal past it keeps running.
    appRemovalDeadlineMs: 5 * 60 * 1000,
    // Per-document expiry for the ephemeral app collections, in seconds, read by
    // appConstants.js. Each record carries its own deadline and the collection
    // index is expireAt/expireAfterSeconds:0, so changing one of these takes
    // effect on records written after it, not on the ones already stored.
    // A running-app location record: 125 minutes. With lapseMarginS it SETS how
    // often a node announces: appConstants derives the interval from the two, so
    // there is no separate announce interval to keep in step with them.
    locationTtlS: 7500,
    // How long an announcement takes to reach every node. A node gives up an app
    // this long before its own location record of it lapses, so none of its
    // announcements arrives after the record has lapsed elsewhere.
    lapseMarginS: 15,
    // The app messages a node holds to write again while its database does not write
    // them, before it drops them and syncs its app database again. A node takes about 120
    // app messages a minute at most, about 0.8 MB over the absence grace: this is forty
    // times that, and four times it for a network ten times the size.
    heldAppMessagesMaxBytes: 32 * 1024 * 1024,
    // How long a node may be absent - shut down, cut off from the network, or
    // without its local database - before it and the network treat its apps as
    // gone. It bounds an announced shutdown's location records, how long a g:
    // standby waits on a primary that announced its shutdown, and every loss
    // grace (the peers gate, the local database). MUST stay below locationTtlS.
    absenceGraceS: 420,
    installingTtlS: 900, // an in-progress install: 15 minutes
    // 24 hours. This was 3600 while a collection-level TTL index on `cachedAt`
    // drove it; that index was dropped when expiry moved per-document, and the
    // key kept the old mechanism's number for three months while nothing read
    // it. The 24h the code has actually run since is the value.
    installErrorTtlS: 86400,
    tempMsgTtlS: 3600, // from the time a temp message was signed, or was received by a node holding it for checking
    tempCheckConcurrency: 4,
    // How many unpaid app messages a node holds, within tempMsgTtlS, from one
    // client (by its client tag) and from one admitting operator (by the key that
    // signed the frame admitting them). A message without a client tag is not
    // counted. The network policy's `unpaidallowances` document sets both, and
    // grants submitter ranges caps of their own (utils/unpaidAllowances.js);
    // these apply while a node holds no readable copy of it.
    clientTagCap: 20,
    originKeyCap: 100,
    // Authenticated Arcane links (services/arcaneLink.js). Each handshake costs one
    // node-auth fluxbench call, so: at most linkHandshakesPerIp per peer IP in
    // linkHandshakeWindowMs, none from an IP for linkHandshakeBackoffMs after one
    // of its links failed to prove the secret, at most nodeAuthCallsConcurrent
    // calls at once with nodeAuthCallsQueued waiting, and the rest dropped (the
    // link stays unauthenticated).
    linkHandshakesPerIp: 6,
    linkHandshakeWindowMs: 600000,
    linkHandshakeBackoffMs: 600000,
    nodeAuthCallsConcurrent: 2,
    nodeAuthCallsQueued: 32,
    // Fetching an announced message (services/utils/announcementFetch.js). A peer
    // asked has hashFetchRttMultiplier round trips plus hashFetchBaseMs to deliver,
    // or hashFetchDefaultMs before its latency is measured, doubled for each peer
    // asked before it up to 2^hashFetchMaxBackoff. A timer more than hashFetchLateMs
    // late means this node is behind. hashFetchesMax is how many messages are
    // fetched at once. A peer's connection ends at hashFetchMissesToDisconnect
    // misses within hashFetchMissWindowMs, while it has missed more than
    // hashFetchMissesPerServed for each message it served there.
    hashFetchRttMultiplier: 3,
    hashFetchBaseMs: 100,
    hashFetchDefaultMs: 500,
    hashFetchLateMs: 50,
    hashFetchMaxBackoff: 4,
    hashFetchesMax: 5000,
    hashFetchMissesToDisconnect: 20,
    hashFetchMissesPerServed: 10,
    hashFetchMissWindowMs: 600000,
    // A connection between two Arcane nodes joins the peer set when its link
    // handshake settles, or unauthenticated at this deadline.
    linkHandshakeDeadlineMs: 10000,
    // Admitting an unpaid app message (services/appMessaging/admissionQuorum.js).
    // Only an ArcaneOS node admits one, only while it holds admissionQuorum
    // authenticated links on distinct IPs, and answers success only once peers on
    // admissionQuorum distinct IPs hold it, within admissionTimeoutMs; nothing is
    // committed after that. A peer holds a proposed message for admissionHoldMs
    // awaiting the commit, and at most admissionHoldMax at once.
    admissionQuorum: 3,
    // The authenticated links on distinct IPs a node keeps: the quorum and a margin of
    // two, so a peer or two can be away and the node still admits.
    admissionLinkTarget: 5,
    admissionTimeoutMs: 10000,
    admissionHoldMs: 25000,
    admissionHoldMax: 500,
    hashSyncIntervalMs: 1800000,
    cpuCheckIntervalMs: 900000,
    statsSampleIntervalMs: 60000,
    portRestoreIntervalMs: 600000,
    // How long a node waits, at most, before acting on a blocklist change. Adoption
    // reaches the fleet within seconds of itself, so a pass taken on arrival would put
    // every node's removals - and the broadcast of each one - into the same moment.
    // Each node picks a point in this window instead.
    complianceSweepStaggerMs: 120000,
    // Between one removal and the next on a node. The stagger above spreads the fleet;
    // this spreads one node's own.
    complianceRemovalSpacingMs: 180000,
    // An application the sweep could not finish with is asked again on this, doubling
    // to the ceiling. It covers what has no event to wait on: an enterprise
    // specification that did not decrypt, and a removal that threw.
    complianceRetryBaseMs: 60000,
    complianceRetryMaxMs: 3600000,
    forceRemovalIntervalMs: 7200000,
    installCollisionWaitMs: 90000,
    portTestBindDelayMs: 5000,
    portTestPropagationDelayMs: 10000,
    portTestPeerTimeoutMs: 30000,
    portTestMaxAttempts: 5,
    // Asking the other Flux nodes at our own public address which ports they
    // hold. Short: they are one hop away, and a sibling that does not answer
    // promptly is left unasked rather than delaying an install - the port test
    // that follows is what decides.
    siblingPortsTimeoutMs: 5000,
    // How long a signed sibling ask stays good for. The exchange itself is
    // bounded by siblingPortsTimeoutMs; the rest is allowance for two nodes
    // that were never required to agree on the time.
    siblingAskValidityMs: 60000,
    spawnReconfirmDelayMs: 7500000,
    globalCmdDelayMs: 500,
    // How many times a global command retries a node that answers 503 while it
    // is still reconciling its apps after boot. The refusal carries a 15s
    // Retry-After, so this is ~2 minutes of coverage - long enough for a
    // booting node to settle, bounded so a genuinely wedged one is not hammered.
    globalCmdBootRetries: 8,
    discoveryAutostart: true,
    discoveryRetryMs: 60000,
    discoveryFailRetryMs: 120000,
    discoveryConnectionDelayMs: 500,
    // The random peers discovery keeps beyond the deterministic ring: it dials
    // until a node holds discoveryMaxOutbound outbound (discoveryMinUniqueOutboundIps
    // of them on distinct IPs) and asks to be dialled until it holds
    // discoveryMaxInbound inbound (discoveryMinUniqueInboundIps distinct), drawing at
    // most discoveryMaxIterations candidates for each.
    discoveryMaxOutbound: 14,
    discoveryMinUniqueOutboundIps: 9,
    discoveryMaxInbound: 12,
    discoveryMinUniqueInboundIps: 5,
    discoveryMaxIterations: 100,
    connectionBackoffMs: [120000, 300000, 600000, 900000],
    nodeMonitorIntervalMs: 1200000,
    // how long rows at an address the chain has not listed wait on a signed move to it
    addressMoveWaitMs: 1200000,
    // how long an image pull's progress may stay silent before the pull fails and its transfer is aborted
    pullStallMs: 90000,
    // A docker read that cannot answer in seconds is a wedged daemon.
    dockerProbeTimeoutMs: 20000,
    // `docker stop` answers nothing until its container exits, so a stop's deadline is
    // its own SIGKILL wait plus this, and is never used alone.
    dockerStopSlackMs: 30000,
    // The most an app's owner can give a container to end in (`stopTimeout` in a description).
    // A legacy node's shutdown has to fit it: pm2 kills FluxOS 60 s after it signals, and the
    // folders go to the peers once the containers have ended.
    maxStopTimeoutSeconds: 45,
    // Any other short docker request: create, start, kill, remove, update, a network or
    // image change, a log read. Past it the request is cancelled and fails; docker may
    // still complete it.
    dockerRequestTimeoutMs: 120000,
    // events per message of an answer to a peer's state sync
    syncAnswerBatchSize: 2000,
    // bytes of events per message of an answer to a peer's state sync. At least
    // gossipMessageMaxBytes, so any event a node takes fits in one.
    syncAnswerBatchBytes: 8 * 1024 * 1024,
    // the largest event a node takes from a peer, as a broadcast or inside a sync
    // answer. The largest app message the validator allows is under 3 MB
    // (tests/unit/gossipMessageSize.test.js).
    gossipMessageMaxBytes: 8 * 1024 * 1024,
    // how long a set sync (services/setSync.js) waits for a peer's next answer
    // before it moves on to the next peer
    setSyncAnswerTimeoutMs: 30000,
    // the largest websocket message a node takes, from a peer or a browser: a
    // sync answer of syncAnswerBatchBytes of events, a separator per event and
    // its envelope. ws closes the connection on one over it before it is parsed.
    peerFrameMaxBytes: (8 * 1024 * 1024) + (64 * 1024),
    // Residential-node staging. The placement hold is immediate and is not
    // tunable; these pace only the part that moves customer data.
    residentialCheckIntervalMs: 6 * 60 * 60 * 1000, // re-evaluate the verdict
    residentialSettleMs: 24 * 60 * 60 * 1000, // verdict must hold before any app moves
    residentialEvacuationIntervalMs: 6 * 60 * 60 * 1000, // minimum gap between departures
    // One turn to hand an app back. It MUST hold two give-up passes, because a
    // holder acts only on the second pass of a turn it owns: the pass runs every
    // removeFluxAppsPeriod (11) x speedMultiplier (4 post-PON) = 44 blocks = 22
    // minutes at 30s blocks, and 60 minutes holds two of them until blocks slow
    // to ~41s. A turn holding one is lost to its owner, who acts in a later one.
    // It must also stay shorter than the time a holder's announcement still has
    // to run when it is renewed (locationTtlS less the announce interval, 65
    // minutes), or no holder's announcement outlasts the turn it would act in.
    // Asserted against production's own config in the unit tests.
    handbackTurnMs: 60 * 60 * 1000,
    nodeMonitorDosRecoveryDelayMs: 600000,
    nodeMonitorConfirmationLossDelayMs: 1200000,
    nodeMonitorErrorRecoveryDelayMs: 120000,
    spawnDeferrals: {
      staticIpMs: { enterprise: 1620000, standard: 3420000 },
      datacenterMs: { enterprise: 1620000, standard: 3420000 },
      // A loose app's gap is offered to its region this long before a node outside
      // it takes the copy.
      outsideRegionMs: { enterprise: 1620000, standard: 3420000 },
      capacityGap: {
        largeMs: { enterprise: 1800000, standard: 7020000 },
        mediumMs: { enterprise: 1260000, standard: 5220000 },
        smallMs: { enterprise: 720000, standard: 3420000 },
      },
      // A synced app's node steps aside for a better-placed fault domain this long
      // before it places the copy in its own; another domain is preferred if it takes
      // the copy within the window. The enterprise window is kept above every
      // enterprise deferral above, so a node in another domain that picked the app
      // up at the same moment is not beaten by sitting one of them out. The standard
      // window is the same 32m: a standard node elsewhere that is sitting out a
      // longer deferral above can be beaten by the copy in this domain, which is
      // accepted to get a short synced app back to its count sooner. Each node
      // picks apps on its own schedule, so the window says nothing about a node
      // that picks the app up later.
      domainShareMs: { enterprise: 1920000, standard: 1920000 },
    },
    spawnDelayMultiplier: 1,
    // How often fluxd's height is read while fluxd announces no block.
    daemonInfoIntervalMs: 30000,
    // How long the explorer waits before it goes on after a step that failed.
    explorerPollIntervalMs: 5000,
    // How long after a recovery that failed the explorer runs it again.
    explorerRecoveryRetryMs: 900000,
    // How long after a bootstrap that failed an explorer that has scanned blocks tries it
    // again, reading block by block meanwhile: doubled at each failure, up to the limit.
    explorerBootstrapRetryMs: 30000,
    explorerBootstrapRetryMaxMs: 1800000,
    explorerDeepRestoreBlocks: 100,
    syncTimeoutMs: 120000,
    hashSyncMaxRetries: 3,
    hashSyncRetryMs: 300000,
    hashSyncSettleMs: 4000,
    hashSyncResponseTimePerHashMs: 150,
    hashSyncBufferMs: 5000,
    hashSyncMaxRounds: 4,
    hashSyncPeersPerRound: 3,
    hashSyncEphemeralPeers: 5,
    // nodes a missing message is asked of, none sending it, before its next ask waits longer each time
    hashSyncReachedBeforeBackoff: 5,
    // temporary connections other nodes may hold open to this one at once to ask for messages
    hashSyncEphemeralInboundMax: 16,
    // a peer that sends nothing for this long during a bulk fetch is abandoned; it covers the wait for
    // the first byte, which the whole-log route spends building its answer
    hashSyncBulkIdleMs: 120000,
    // apps whose messages a bulk hash sync verifies at once
    hashSyncVerifyConcurrency: 4,
    // a reader of this node's permanent messages that takes nothing of the answer for this long has
    // its connection closed; a healthy reader pauses only to store each 1000 messages it receives
    messageReaderIdleMs: 30000,
    syncResponseThrottleMs: 300000,
    wsHandshakeTimeoutMs: 10000,
    imageUpdateCheckIntervalMs: 21600000,
    imageUpdateInitialDelayMinMs: 600000,
    imageUpdateInitialDelayMaxMs: 1800000,
    imageUpdateDelayBetweenAppsMs: 5000,
    imageUpdateDelayAfterRedeployMs: 120000,
    imageUpdateDelayBetweenComponentsMs: 1000,
    masterSlaveIntervalMs: 30000, // masterSlave (g:) FDM election cycle
    masterSlaveStaggerMs: 180000, // per-place wait before an instance may take an empty g: primary
  },
  lockedSystemResources: {
    cpu: 10, // 1 cpu core
    ram: 2000, // 2000mb
    hdd: 60, // 60gb // this value is likely to raise
    extrahdd: 20, // extra 20gb to be left on a node // this value is likely to raise
  },
  fluxSpecifics: { // tbd during forks
    cpu: {
      cumulus: 40, // 30 available for apps
      nimbus: 80, // 70 available for apps
      stratus: 160, // 150 available for apps
    },
    ram: {
      cumulus: 7000, // 5000 available for apps
      nimbus: 30000, // 28000 available for apps
      stratus: 61000, // available 59000 for apps
    },
    hdd: {
      cumulus: 220, // 180 for apps
      nimbus: 440, // 400 for apps
      stratus: 880, // 840 for apps
    },
    collateral: { // tbd during forks
      cumulusold: 10000,
      nimbusold: 25000,
      stratusold: 100000,
      cumulus: 1000,
      nimbus: 12500,
      stratus: 40000,
    },
  },
  syncthing: { // operates on apiPort + 2
    ip: '127.0.0.1',
    port: 8384,
    monitorIntervalMs: 30000, // syncthingApps reconfiguration/sync-readiness cycle
    // How long a copy stopped to be handed back waits for a peer to hold it before it
    // serves again, its scan included.
    leavingCopyWaitMs: 300000,
    // How long a node goes without a successful health probe before it reports
    // syncthing down. Four missed passes of the 60s sentinel loop: wide enough
    // that a slow adjustSyncthing or a couple of blips cannot mark the node
    // down, short enough that a real outage is reported within minutes. It is
    // also the grace the sentinel gets to land its FIRST probe, after which
    // silence is a fault rather than an absence.
    healthWindowMs: 300000,
    // The sentinel's own cadence. The window above is four missed passes of
    // this, so a suite that shortens one must shorten the other - shorten the
    // window alone and a healthy node goes stale between two good probes.
    sentinelIntervalMs: 60000,
    // stall ladder (receive-only convergence): wait -> device pause/resume nudge with
    // doubling backoff -> removal only with a connected synced peer, repeated nudges
    // and zero progress over the minimum window
    stallNudgeAfterMs: 180000, // 3min idle with no byte progress before the first nudge
    stallNudgeMaxIntervalMs: 900000, // nudge backoff cap (15min)
    stallRemoveMinWindowMs: 1200000, // 20min minimum evidence window before removal
    stallRemoveMinNudges: 3, // nudges that must have failed before removal
    // Where a legacy node installs syncthing from. Arcane nodes ship it in the image and
    // never reach either of these.
    aptSourceUrl: 'https://apt.syncthing.net/',
    releaseKeyUrl: 'https://syncthing.net/release-key.gpg',
  },
  enterprisePublicKeys: net.enterprisePublicKeys,
  cpuBurst: {
    // Enables CFS CPU burst for enterprise app owners on cgroups-v2 + kernel >= 5.14 hosts.
    // The kernel rule (cgroup-v2: 0 <= cpu.max.burst <= cpu.max quota) lets a container
    // temporarily peak at up to 2x its base allocation in any single CFS period, drawing from
    // a bank that fills with unused idle quota from prior periods.
    //
    // reservedCores caps each container's peak so it cannot consume the entire host during a
    // burst window: peak <= (hostCpus - reservedCores) * period. This is a per-container cap,
    // not a host-aggregate budget — multiple burstable apps on the same host can collectively
    // oversubscribe during simultaneous spikes, which CFS handles by sharing fairly.
    enabled: true,
    periodUs: 100000, // CFS period in microseconds (100ms, Linux default)
    reservedCores: 1, // cores reserved for system services; bounds any single container's burst peak
  },
  registryAuth: {
    // Token refresh buffer in milliseconds
    // Tokens will be refreshed when they expire within this time window
    // Default: 15 minutes (15 * 60 * 1000 = 900000ms)
    tokenRefreshBufferMs: 15 * 60 * 1000,
  },
  // The load balancers whose X-Forwarded-For this node will believe; empty trusts none.
  fdmAddresses: net.fdmAddresses,
  github: {
    // The REST API only. Nothing here reads files from github: the policy documents are
    // served from config.policy.baseUrl.
    apiBaseUrl: 'https://api.github.com',
  },
  policy: {
    // The directory holding the network's enforcement documents. A repo of its own, so a
    // merge to the application cannot change fleet policy as a side effect and a policy
    // change is not a commit to the application's default branch.
    //
    // `main` is what people edit. `signed` is what nodes read: the same documents, bundled
    // under one signature with a sequence number. baseUrl stays for the releases that fetch
    // the plain documents directly and for the artifact they name.
    baseUrl: 'https://raw.githubusercontent.com/RunOnFlux/fluxos-network-policy/main',
    signedBaseUrl: net.policy.signedBaseUrl,
    publicKeys: net.policy.publicKeys,
    // The backstop poll. Long, because it is not how a change reaches a node: adoption
    // is announced to peers and spreads outwards in seconds. This covers the node that
    // missed the announcement -- offline at the time, or with no peers holding it yet --
    // and the cold start where there is nothing to miss.
    //
    // CONFIG, not a constant, so the harness can compress it. A 24-hour tick is
    // unobservable in a test, and a suite that cannot watch the backstop fire has to
    // restart a node to approximate it - which tests the boot path instead, and leaves
    // the periodic one with no coverage at all.
    refreshIntervalMs: 24 * 60 * 60 * 1000,
    // How long a refresh waits for a peer to answer before falling through to the
    // source. Peers are on the local network and answer in milliseconds; this bounds how
    // long a refresh is prepared to sit doing nothing, so it is an ABSOLUTE latency
    // bound and does not compress with the clocks.
    peerWindowMs: 3 * 1000,
    // Bound on a single backstop fetch, so a boot is never stuck on one source. Absolute,
    // for the same reason as above.
    fetchTimeoutMs: 10 * 1000,
    // How long a FAILED backstop fetch stands as the answer before the source is asked
    // again. The decision to ask is derived from the peer picture and re-evaluated
    // whenever it changes, which is right - but a peer connecting says nothing about
    // whether the source is reachable, so without this every connect and disconnect
    // re-asks a source that just refused. Worst in the first rollout wave: peers that
    // predate the protocol are never asked, so nothing is ever outstanding and every peer
    // event reaches the source, across the whole fleet, against one rate-limited host.
    //
    // A floor, not a backoff: it does not grow, it caps no number of attempts, and the
    // next peer event after it passes tries again. A minute costs an inert node a minute.
    //
    // CONFIG, not a constant, for the reason refreshIntervalMs is: a suite that cannot
    // compress it cannot watch the second attempt be refused.
    backstopRetryIntervalMs: 60 * 1000,
    minConfirmingPeers: net.policy.minConfirmingPeers,
  },
  geolocation: {
    ipApiBaseUrl: net.geolocation.ipApiBaseUrl,
  },
  // The network's statistics service. One host, several paths: node location,
  // marketplace listings, app USD pricing, and the minimum module versions a node
  // checks its syncthing against at boot.
  stats: {
    baseUrl: net.stats.baseUrl,
  },
  pricing: {
    fluxRatesBaseUrl: net.pricing.fluxRatesBaseUrl,
    coingeckoBaseUrl: net.pricing.coingeckoBaseUrl,
  },
  mongodb: {
    // Where a replacement server signing key is fetched from when the installed one
    // has expired. The version is appended: /server-<major.minor>.asc
    signingKeyBaseUrl: 'https://pgp.mongodb.com',
  },
  analytics: {
    url: net.analytics.url, // analytics server URL. Empty = disabled.
  },
};
