// So you can set host.docker.internal (mac) or container name
const database = process.env.FLUX_DATABASE || '127.0.0.1';

module.exports = {
  network: 'mainnet',
  testEventStream: false,
  system: {
    bootIdPath: '/proc/sys/kernel/random/boot_id',
    heartbeatIntervalMs: 30000,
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
    allowedPorts: [11, 13, 16127, 16137, 16147, 16157, 16167, 16177, 16187, 16197],
    apiport: 16127, // homeport is -1, ssl port is +1
    fluxNodeServiceAddress: '169.254.43.43',
  },
  fluxadm: {
    sshAuthorizedKeys: [],
  },
  // A thread of a process FluxOS depends on that stays in the kernel without
  // running for one interval holds the node back from new placements, and for
  // stuckIntervals intervals takes it out of service until it reboots.
  hostStall: {
    readIntervalMs: 5 * 60 * 1000,
    stuckIntervals: 6,
    stopWindowMs: 60 * 1000,
  },
  cpuVerify: {
    program: '/usr/libexec/flux/flux-cpuverifyd',
    seconds: 2,
    killAfterMs: 15000,
    passesToReturn: 3,
    goodIntervalMs: 21600000,
    badIntervalMs: 600000,
    watchMs: 3600000,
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
    url: database,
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
      database: 'zelfluxlocaltest',
      collections: {
        loggedUsers: 'loggedusers',
        activeLoginPhrases: 'activeloginphrases',
        activeSignatures: 'activesignatures',
        loginSignatures: 'loginsignatures',
        sessionReplay: 'sessionreplay',
        geolocation: 'geolocation',
        policyDocuments: 'policydocuments', // last-known-good network policy documents, so an unreachable source does not drop enforcement
        benchmark: 'benchmark',
        nodeStartupTracker: 'nodestartuptracker',
        ownAddress: 'ownaddress', // the address this node last adopted as its own, and the one it moved from
        dosRecurrence: 'dosrecurrence', // the heights of this node's recent DOS episodes, and the holds they put on it
        upnpMappings: 'upnpmappings', // every UPnP mapping this node asked its router for and has not seen removed
        syncthingDroppedDevices: 'syncthingdroppeddevices', // each device this node took out of an app folder and has not added back
        unannouncedRemovals: 'unannouncedremovals', // removals this node could not announce when it made them, until their location row would have expired
      },
    },
    daemon: {
      database: 'zelcashdatatest',
      collections: {
        // addreesIndex contains a) balance, b) list of all transacitons, c) list of utxos
        scannedHeight: 'scannedheight',
        fluxnodeAddresses: 'fluxnodeaddresses',
        appsHashes: 'zelappshashes',
      },
    },
    appslocal: {
      database: 'localzelappstest',
      collections: {
        appsInformation: 'zelappsinformation',
        appsRuntimeState: 'zelappsruntimestate',
        appsInstructionsApplied: 'zelappsinstructionsapplied',
      },
    },
    appsglobal: {
      database: 'globalzelappstest',
      collections: {
        appsMessages: 'zelappsmessages', // storage for all flux apps messages done on flux network
        appsInformation: 'zelappsinformation', // stores actual state of flux app configuration info - initial state and its overwrites with update messages
        appsTemporaryMessages: 'zelappstemporarymessages', // storages for all flux apps messages that are not yet confirmed on the flux network
        appsHeldMessages: 'zelappsheldmessages', // temp app messages received and not yet checked
        appsMessagesStaging: 'zelappsmessagesstaging', // messages fetched from peers in bulk, held until this node has verified them
        appsLocations: 'zelappslocation', // stores location of flux apps as documents containing name, hash, ip, obtainedAt
        appsInstallingLocations: 'appsInstallingLocations',
        appsInstallingErrorsLocations: 'appsInstallingErrorsLocations', // stores install errors location of flux apps as documents containing name, hash, ip, obtainedAt
        appStateEvents: 'appstateevents',
        nodeOperators: 'nodeoperators',
        appsInstallingBroadcasts: 'fluxappinstallingbroadcasts',
        appsInstallingErrorsBroadcasts: 'fluxappinstallingerrorsbroadcasts',
        sessionRevocations: 'sessionrevocations',
        appInstructions: 'appinstructions',
      },
    },
    chainparams: {
      database: 'chainparamstest',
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
    cleanupCycleMs: 10 * 60 * 1000,
    removalRetryFirstMs: 30 * 1000,
    removalRetryMaxMs: 60 * 1000,
    failingAppRemovalMs: 30 * 60 * 1000,
    verifyRetryFirstMs: 10 * 1000,
    verifyRetryMaxMs: 120 * 1000,
    testMappingLeaseS: 3 * 60,
    longLivedLeaseS: 35 * 60,
    renewalTestLeaseS: 60,
    turnLimitMs: 60 * 1000,
  },
  benchmark: {
    host: '127.0.0.1',
    port: 16225,
    rpcport: 16224,
  },
  daemon: {
    host: '127.0.0.1',
    chainValidHeight: 1062000,
    port: 16125,
    rpcport: 16124,
    initialHeaderFloor: 1136836,
    chainSubdir: '',
    zmqport: 16123,
    subscriptions: {
      receiveHighWaterMark: 400,
      heartbeatIntervalMs: 5000,
      heartbeatTimeoutMs: 20000,
      reconnectIntervalMs: 500,
      reconnectMaxIntervalMs: 15000,
      connectTimeoutMs: 3000,
      silenceThresholdMs: 120000,
    },
  },
  minimumFluxBenchAllowedVersion: '6.2.0',
  minimumFluxOSAllowedVersion: '8.0.0',
  sessionGrantsFrom: '8.28.0',
  appNeighboursFrom: '8.28.0',
  sessionRevocationsFromHeight: 2000000,
  minimumNodeJsAllowedVersion: '24.14.1',
  minimumSyncthingAllowedVersion: '1.27.6',
  minimumDockerAllowedVersion: '28.1.1',
  minimumMongoDbAllowedVersion: '8.0.20',
  fluxTeamFluxID: '1NH9BP155Rp3HSf5ef6NpUbE8JcyLRruAM',
  fluxSupportTeamFluxID: ['16iJqiVbHptCx87q6XQwNpKdgEZnFtKcyP'],
  deterministicNodesStart: 558000,
  fluxapps: {
    storageHost: 'storage.runonflux.io',
    crashBackoffDelaysMs: [0, 30000, 300000, 900000, 1800000],
    crashBackoffStableRunMs: 600000,
    firstRunProofMs: 60000,
    restartBurstCount: 5,
    restartBurstWindowMs: 300000,
    // in flux main chain per month (blocksLasting)
    price: [
      { // any price fork can be done by adjusting object similarily.
        height: -1, // height from which price spec is valid
        cpu: 3, // per 0.1 cpu core,
        ram: 1, // per 100mb,
        hdd: 0.5, // per 1gb,
        minPrice: 1, // minimum price that has to be paid for registration or update. Flux listens only to message above or equal this price
        port: 2, // additional price per enterprise port
        scope: 6, // additional price for application targetting specific nodes, private images
        staticip: 3, // additional price per application for targetting nodes that have static ip address
      },
      {
        height: 983000, // height from which price spec is valid. Counts from when app was registerd on blockchain!
        cpu: 0.3, // per 0.1 cpu core,
        ram: 0.1, // per 100mb,
        hdd: 0.05, // per 1gb,
        minPrice: 0.1, // minimum price that has to be paid for registration or update. Flux listens only to message above or equal this price
        port: 2, // additional price per enterprise port
        scope: 6, // additional price for application targetting specific nodes, private images
        staticip: 3, // additional price per application for targetting nodes that have static ip address
      },
      {
        height: 1004000, // height from which price spec is valid. Counts from when app was registerd on blockchain! 1004000
        cpu: 0.06, // per 0.1 cpu core,
        ram: 0.02, // per 100mb,
        hdd: 0.01, // per 1gb,
        minPrice: 0.01, // minimum price that has to be paid for registration or update. Flux listens only to message above or equal this price
        port: 2, // additional price per enterprise port
        scope: 6, // additional price for application targetting specific nodes, private images
        staticip: 3, // additional price per application for targetting nodes that have static ip address
      },
      {
        height: 1288000, // height from which price spec is valid. Counts from when app was registerd on blockchain! 1004000
        cpu: 0.15, // per 0.1 cpu core,
        ram: 0.05, // per 100mb,
        hdd: 0.02, // per 1gb,
        minPrice: 0.01, // minimum price that has to be paid for registration or update. Flux listens only to message above or equal this price
        port: 2, // additional price per enterprise port
        scope: 6, // additional price for application targetting specific nodes, private images
        staticip: 3, // additional price per application for targetting nodes that have static ip address
      },
      // soft fork 1
      {
        height: 1594832, // height from which price spec is valid. Counts from when app was registerd on blockchain! 1004000
        cpu: 0.15, // per 0.1 cpu core,
        ram: 0.05, // per 100mb,
        hdd: 0.02, // per 1gb,
        minPrice: 0.01, // minimum price that has to be paid for registration or update. Flux listens only to message above or equal this price
        port: 1.5, // additional price per enterprise port
        scope: 6, // additional price for application targetting specific nodes, private images
        staticip: 3, // additional price per application for targetting nodes that have static ip address
      },
      // soft fork 2
      {
        height: 1597156, // height from which price spec is valid. Counts from when app was registerd on blockchain! 1004000
        cpu: 0.03, // per 0.1 cpu core,
        ram: 0.01, // per 100mb,
        hdd: 0.004, // per 1gb,
        minPrice: 0.01, // minimum price that has to be paid for registration or update. Flux listens only to message above or equal this price
        port: 0.4, // additional price per enterprise port
        scope: 0.8, // additional price for application targetting specific nodes, private images
        staticip: 0.4, // additional price per application for targetting nodes that have static ip address
      },
    ],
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
    teamSupportAddress: [{
      height: 1851659, // height from which address is valid
      address: '16iJqiVbHptCx87q6XQwNpKdgEZnFtKcyP',
    }],
    usersToExtend: ['1MCBJn6qsy3YRY2YasdYMYdJcdhy1ev8Rd'], // addresses that can extend applications on behalf of app owners (expire-only updates) addresses cannot be deleted over time, just adding new ones
    restartAlwaysOwners: ['16mzUh6byiQr7rnYQxKraDbeBPsEHYpSTW'], // app owners whose containers should have restart policy 'always' instead of 'unless-stopped'
    appSpecsEnforcementHeights: {
      1: 0, // blockheight v1 is deprecated. Not possible to use api to update to its specs
      2: 0, // blockheight
      3: 983000, // blockheight. Since this blockheight specification of type 3 is active. User can still submit v1 or v2. UI allows only v2, v3
      4: 1004000, // v4 available, composition
      5: 1142000, // v5 available adding contacts, geolocation
      6: 1300000, // v6, expiration, app price, t3
      7: 1420000, // v7, nodes selection, secrets, private images (nodes selection allows secrets, private image - scope), staticip
      8: 1932380, // v8, brings enterprise apps using arcaneOS features to run these apps. // Around June 23th
    },
    address: 't1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6',
    addressMultisig: 't3aGJvdtd8NR6GrnqnRuVEzH6MbrXuJFLUX',
    addressMultisigB: 't3NryfAQLGeFs9jEoeqsxmBN2QLRaRKFLUX',
    multisigAddressChange: 1670000,
    epochstart: 694000,
    publicepochstart: 705000,
    explorerInsightSkipRanges: [{ from: 699420, to: 862002 }],
    portMinLegacy: 31000, // ports 30000 - 30999 are reserved for local applications
    portMaxLegacy: 39999,
    portBlockheightChange: 1420000,
    portMin: 1,
    portMax: 65535,
    bannedPorts: ['16100-16299', '26100-26299', '30000-30099', 8384, 27017, 22, 23, 25, 3389, 5900, 5800, 161, 512, 513, 5901, 3388, 4444, 123, 53],
    upnpBannedPorts: ['81-442', 2189],
    enterprisePorts: ['0-1023', 8080, 8081, 8443, 6667],
    maxImageSize: 5000000000, // 5000mb
    minimumInstances: 3,
    minimumInstancesV8: 1,
    minimumInstancesV8Block: 2176519, // block height where v8+ apps can have 1 instance - expected around December 19th 2025
    maximumInstances: 100,
    maxAppsPerNode: 200,
    minOutgoing: 8,
    minUniqueIpsOutgoing: 7,
    minIncoming: 4,
    incomingCapFloor: 0,
    minUniqueIpsIncoming: 3,
    minUpTime: 1800, // 30 mins
    availabilityCheckIntervalMs: 300000,
    availabilityRecheckMs: 60000,
    peerShortfallDosPerMinute: 0.13,
    publicIpAskIntervalMs: 15000,
    appsPortCheck: {
      timeoutsMs: {
        default: 3600000, error: 60000, failure: 15000, dos: 300000, appError: 240000,
      },
      thresholds: { dos: 100, portsHighEdge: 100, portsLowEdge: 80 },
    },
    appSyncPeerThreshold: 12,
    appSyncDegradedThreshold: 4,
    appSyncMinCompletions: 3,
    appSyncMinPeerUptime: 7500,
    appSyncListenMinutes: {
      apptemp: 60,
      apprunning: 125,
      appinstalling: 15,
      apperrors: 1440,
    },
    installation: {
      delay: 120, // in seconds
    },
    appTurns: {
      sharePercent: 10,
      budget: 1,
      stopAt: 2,
      slotMsPerComponent: 30 * 1000,
      switchMsPerComponent: 20 * 1000,
      quietMs: 60 * 1000,
      inPlaceShrinkMs: 60 * 60 * 1000,
    },
    blocksLasting: 22000, // by default registered app will live for 22000 of blocks 44000 minutes ~= 1 month
    minBlocksAllowance: 5000, // app can be registered for a minimum of this blocks ~ 1 week
    newMinBlocksAllowance: 100, // app can be registered for a minimum of this blocks ~ 3 hours - to allow users to cancel application subscription
    newMinBlocksAllowanceBlock: 1630040, // block where we will start looking at new min blocks allowance. block expected on 26th of April 2024
    cancel1BlockMinBlocksAllowance: 1, // app can be registered for a minimum of 1 block for cancellation purposes
    cancel1BlockMinBlocksAllowanceBlock: 1964447, // block where we will start allowing 1 block lifetime updates - Expected August 6th 2025
    maxBlocksAllowance: 264000, // app can be registered up for a maximum of this blocks ~ 1 year
    postPonMaxBlocksAllowance: 1056000, // after PON fork, chain works 4x faster, so max blocks is 4x higher ~ 1 year
    daemonPONFork: 2020000, // block height where PON (Proof of Node) fork activates - chain works 4x faster after this block
    blocksAllowanceInterval: 1000, // ap differences can be in 1000s - more than 1 day
    removeBlocksAllowanceIntervalBlock: 1625000, // after this block we can start having app updates without extending subscription - block expected in April 19th 2024
    expireFluxAppsPeriod: 100, // every 100 blocks we run a check that deletes apps specifications and stops/removes the application from existence if it has been lastly updated more than 22k blocks ago
    updateFluxAppsPeriod: 9, // every 9 blocks we check for reinstalling of old application versions
    removeFluxAppsPeriod: 11, // every 11 blocks we check for more than maximum number of instances of an application
    benchUpnpPeriod: 6480, // every 9 days execute upnp bench
    imageReapPeriod: 720, // every day remove the images nothing wants
    hddFileSystemMinimum: 10, // right now 10, to be decreased to a minimum of 5GB of free space on hdd for docker with v8 specs activation
    defaultSwap: 2, // 2gb swap memory minimum, this is in gb
    swapPoolMaxAreas: 24, // swap areas the kernel switches on at once (MAX_SWAPFILES of the Arcane kernels)
    applyMinimumPriceOn3Instances: 1691000, // after this block we use the min. usd price on prices per 3 instances.
    applyMinimumForExtraInstances: 1890000,
    minHashSyncPeers: 12,
    bootDelayMultiplier: 1,
    spawnDelayMs: 0,
    removalSpacingMs: 60000,
    // How long one app's removal may take, when every app is removed, before the
    // next app's starts. A removal past it keeps running.
    appRemovalDeadlineMs: 5 * 60 * 1000,
    locationTtlS: 7500,
    lapseMarginS: 15,
    heldAppMessagesMaxBytes: 32 * 1024 * 1024,
    installingTtlS: 900,
    installErrorTtlS: 86400,
    tempMsgTtlS: 3600,
    clientTagCap: 20,
    originKeyCap: 100,
    linkHandshakesPerIp: 6,
    linkHandshakeWindowMs: 600000,
    linkHandshakeBackoffMs: 600000,
    nodeAuthCallsConcurrent: 2,
    nodeAuthCallsQueued: 32,
    linkHandshakeDeadlineMs: 10000,
    hashFetchRttMultiplier: 3,
    hashFetchBaseMs: 100,
    hashFetchDefaultMs: 500,
    hashFetchLateMs: 50,
    hashFetchMaxBackoff: 4,
    hashFetchesMax: 5000,
    hashFetchMissesToDisconnect: 20,
    hashFetchMissesPerServed: 10,
    hashFetchMissWindowMs: 600000,
    admissionQuorum: 3,
    admissionLinkTarget: 5,
    admissionTimeoutMs: 10000,
    admissionHoldMs: 25000,
    admissionHoldMax: 500,
    hashSyncIntervalMs: 1800000,
    cpuCheckIntervalMs: 900000,
    statsSampleIntervalMs: 60000,
    portRestoreIntervalMs: 600000,
    complianceSweepStaggerMs: 120000,
    complianceRemovalSpacingMs: 180000,
    complianceRetryBaseMs: 60000,
    complianceRetryMaxMs: 3600000,
    forceRemovalIntervalMs: 7200000,
    installCollisionWaitMs: 90000,
    portTestBindDelayMs: 5000,
    portTestPropagationDelayMs: 10000,
    portTestPeerTimeoutMs: 30000,
    portTestMaxAttempts: 5,
    siblingPortsTimeoutMs: 5000,
    // How long a signed sibling ask stays good for. The exchange itself is
    // bounded by siblingPortsTimeoutMs; the rest is allowance for two nodes
    // that were never required to agree on the time.
    siblingAskValidityMs: 60000,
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
    spawnReconfirmDelayMs: 7500000,
    globalCmdDelayMs: 500,
    discoveryAutostart: true,
    discoveryRetryMs: 60000,
    discoveryFailRetryMs: 120000,
    connectionBackoffMs: [120000, 300000, 600000, 900000],
    nodeMonitorIntervalMs: 1200000,
    addressMoveWaitMs: 1200000,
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
      domainShareMs: { enterprise: 1920000, standard: 1920000 },
    },
    spawnDelayMultiplier: 1,
    daemonInfoIntervalMs: 30000,
    explorerPollIntervalMs: 5000,
    explorerRecoveryRetryMs: 900000,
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
    hashSyncReachedBeforeBackoff: 5,
    hashSyncEphemeralInboundMax: 16,
    messageReaderIdleMs: 30000,
    syncResponseThrottleMs: 300000,
    wsHandshakeTimeoutMs: 10000,
    discoveryConnectionDelayMs: 500,
    discoveryMaxOutbound: 14,
    discoveryMinUniqueOutboundIps: 9,
    discoveryMaxInbound: 12,
    discoveryMinUniqueInboundIps: 5,
    discoveryMaxIterations: 100,
    pullStallMs: 90000,
    dockerProbeTimeoutMs: 20000,
    dockerStopSlackMs: 30000,
    maxStopTimeoutSeconds: 45,
    dockerRequestTimeoutMs: 120000,
    // events per message of an answer to a peer's state sync
    syncAnswerBatchSize: 2000,
    syncAnswerBatchBytes: 8 * 1024 * 1024,
    gossipMessageMaxBytes: 8 * 1024 * 1024,
    setSyncAnswerTimeoutMs: 30000,
    peerFrameMaxBytes: (8 * 1024 * 1024) + (64 * 1024),
    residentialCheckIntervalMs: 21600000,
    residentialSettleMs: 86400000,
    residentialEvacuationIntervalMs: 21600000,
    handbackTurnMs: 3600000, // 60m - must hold two 22m give-up passes, see ZelBack/config/default.js
    nodeMonitorDosRecoveryDelayMs: 600000,
    nodeMonitorConfirmationLossDelayMs: 1200000,
    nodeMonitorErrorRecoveryDelayMs: 120000,
    imageUpdateCheckIntervalMs: 21600000,
    imageUpdateInitialDelayMinMs: 600000,
    imageUpdateInitialDelayMaxMs: 1800000,
    imageUpdateDelayBetweenAppsMs: 5000,
    imageUpdateDelayAfterRedeployMs: 120000,
    imageUpdateDelayBetweenComponentsMs: 1000,
    masterSlaveIntervalMs: 30000,
    // Deliberately NOT the production 180000. The code falls back to 3 minutes
    // when the key is missing, so a config value equal to the fallback cannot
    // tell "read from config" from "key misspelled and silently defaulted" -
    // which is exactly how statsSampleIntervalMs came to read undefined.
    masterSlaveStaggerMs: 30000,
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
    ip: '127.0.0.1', // local
    port: 8384, // local
    monitorIntervalMs: 30000,
    healthWindowMs: 300000,
    sentinelIntervalMs: 60000,
    stallNudgeAfterMs: 180000,
    stallNudgeMaxIntervalMs: 900000,
    stallRemoveMinWindowMs: 1200000,
    stallRemoveMinNudges: 3,
    aptSourceUrl: 'https://apt.syncthing.net/',
    releaseKeyUrl: 'https://syncthing.net/release-key.gpg',
  },
  cpuBurst: {
    enabled: true,
    periodUs: 100000,
    reservedCores: 1,
  },
  enterprisePublicKeys: [ // list of whitelisted nodes indentity public keys. Most trusted node operators that are publicly known, kyc. Eg Flux team members, Titan.
    '042ebcb3a94fe66b9ded6e456871346d6984502bbadf14ed07644e0eb91f8cc0b1f07632c428e1e6793f372d9c303d680de80ae0499d51095676cabf68599e9591',
  ],
  // The load balancers whose X-Forwarded-For this node will believe. A stand-in:
  // the tests need one address the code trusts, not the fleet's real ones, so
  // adding a balancer in production does not mean editing this file too.
  fdmAddresses: ['1.2.3.4'],
  github: {
    apiBaseUrl: 'https://api.github.com',
  },
  policy: {
    baseUrl: 'https://raw.githubusercontent.com/RunOnFlux/fluxos-network-policy/main',
    signedBaseUrl: 'https://raw.githubusercontent.com/RunOnFlux/fluxos-network-policy/signed',
    publicKeys: [
      'c31930ec386a49f31321851766d93bcb90bf269cd15bec7a329155a4d79ea380',
      '739ca41408f66c75d6cb4bc1d5c044ca5a118de190081da68e5a7d6839fb69f8',
    ],
    refreshIntervalMs: 24 * 60 * 60 * 1000,
    peerWindowMs: 3 * 1000,
    fetchTimeoutMs: 10 * 1000,
    minConfirmingPeers: 4,
    backstopRetryIntervalMs: 60 * 1000,
  },
  geolocation: {
    ipApiBaseUrl: 'http://ip-api.com',
  },
  stats: {
    baseUrl: 'https://stats.runonflux.io',
  },
  pricing: {
    fluxRatesBaseUrl: 'https://viprates.runonflux.io',
    coingeckoBaseUrl: 'https://api.coingecko.com',
  },
  mongodb: {
    signingKeyBaseUrl: 'https://pgp.mongodb.com',
  },
};
