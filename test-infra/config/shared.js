module.exports = {
  testEventStream: true,
  logConsole: true,
  fluxTeamFluxID: '19J4Ef396goaQhrqgNLTFvtCXYqjFAx2Js',
  // The session log starts a few blocks after the harness chain's first block
  // (framework/chain-start.cjs), so the fleet is running when it starts and holds it
  // from then on, as a network does when its release sets the height ahead.
  sessionRevocationsFromHeight: 2952005,
  daemon: { host: '25.192.0.3' },
  benchmark: { host: '25.192.0.3' },
  // upnpService builds its client at module load, and with no gateway URL the client
  // discovers one by SSDP - every node multicasting to 239.255.255.250:1900 for the life of
  // the run. Naming a gateway replaces discovery with a fixed device, which is the point of
  // the hook. The stub serves a device description with no WAN connection service, so
  // support verification fails exactly as it does today and no node believes it has UPnP -
  // the behaviour is unchanged, only the searching stops.
  // nodeIp stays empty as in production: it is the node's own address for a port mapping,
  // it cannot be a shared constant, and no mapping is ever made because verification fails.
  // A removal the router refuses is asked again after 2s, the wait doubling to 8s, so a
  // suite sees several asks in seconds rather than the half hour production allows.
  // The stale-mapping cleanup comes round within 60s of a start rather than 10 min. Its slot is
  // also its budget (7.5s): half for the listing, the rest for removals that each take a 500ms
  // pause, which does not compress - 3001's four left-over test mappings take 2s of it.
  upnp: {
    gatewayUrl: 'http://25.192.0.6:3000/upnp/device.xml', nodeIp: '', removalRetryFirstMs: 2000, removalRetryMaxMs: 8000, cleanupCycleMs: 60000, verifyRetryFirstMs: 2000, verifyRetryMaxMs: 8000,
  },
  // Empty disables analytics. The app default is the live cloudaudit endpoint, which
  // the fleet must never report suite activity to.
  analytics: { url: '' },
  // compressed decider cadence: the syncthing readiness/stall loop runs every 3s
  // and a stall is declared after 4 no-progress cycles (~12s) instead of ~5min.
  syncthing: {
    ip: '25.192.0.4',
    port: 8384,
    monitorIntervalMs: 3000,
    // stall ladder compressed for suite time: first nudge ~6s after flat-idle,
    // removal after 2 failed nudges over >=30s with a CONNECTED synced peer
    stallNudgeAfterMs: 6000,
    stallNudgeMaxIntervalMs: 12000,
    stallRemoveMinWindowMs: 30000,
    stallRemoveMinNudges: 2,
    // The repository a legacy node installs syncthing from, served by the external
    // stub out of the node image rather than by apt.syncthing.net.
    aptSourceUrl: 'http://25.192.0.6:3000/apt/',
    releaseKeyUrl: 'http://25.192.0.6:3000/apt/keyring.gpg',
  },
  system: {
    bootIdPath: '/tmp/flux-boot-config/boot-id',
    heartbeatIntervalMs: 10000,
    bootSyncTimeoutMs: 30000,
    bootDaemonTimeoutMs: 30000,
  },
  peers: {
    wsPingIntervalMs: 2000,
    wsMaxMissedPongs: 2,
  },
  confirmation: {
    pollIntervalMs: 5000,
    // The stale/expired verdicts remove every local app, so the fleet default
    // must ride out multi-second process stalls under parallel-gate load
    // (production is minutes-scale). Suites that exercise the stale/expiry
    // removal flows override these per-env to fast values.
    daemonStaleMs: 300000,
    daemonExpiredMs: 600000,
  },
  // Under the stub's 5 s block, as production's 25 s is under its 30 s block, so the
  // list refreshes on every block (coupled-knobs.js assertListRefreshesEveryBlock).
  networkState: {
    minFetchIntervalMs: 4000,
  },
  // Production's lengths by one factor (24x), so their proportions stand: a node
  // the fleet sends out of service takes no new apps for 5 blocks rather than 120.
  dosRecurrence: {
    windowBlocks: 120,
    quarantineBlocks: 5,
    heldQuarantineBlocks: 30,
    shortHoldBlocks: 30,
    longHoldBlocks: 120,
  },
  github: {
    apiBaseUrl: 'http://25.192.0.6:3000',
  },
  geolocation: {
    ipApiBaseUrl: 'http://25.192.0.6:3000',
  },
  stats: { baseUrl: 'http://25.192.0.6:3000' },
  pricing: {
    fluxRatesBaseUrl: 'http://25.192.0.6:3000',
    coingeckoBaseUrl: 'http://25.192.0.6:3000',
  },
  mongodb: { signingKeyBaseUrl: 'http://25.192.0.6:3000' },
  // the stub serves iplocation.bin.gz, so harness nodes exercise the real
  // table reader rather than skipping it. Its default artifact puts the whole
  // harness range in ONE organisation, which is the single-fault-domain
  // posture the tableless fallback produced - suites written against that keep
  // their meaning. POST /iplocation {domains:n} to the stub's control port
  // splits the fleet n ways. Nothing here ever calls out to github.
  policy: {
    baseUrl: 'http://25.192.0.6:3000',
    // The signed bundle. Present here as well as in test-env's per-run override for one
    // reason: what it falls back to is the real published URL, so a node that somehow
    // missed the override would fetch the LIVE network policy from github rather than
    // failing. The pinned keys are not restated here - test-env imports them from the
    // stub's own signing module, so there is one place they are written down.
    signedBaseUrl: 'http://25.192.0.6:3000',
    // Left at production's 24 hours ON PURPOSE, though it is compressible.
    //
    // Compressing it fleet-wide would have every node in every suite re-fetching from
    // the stub on a short period, and the policy suites assert on the stub's fetch
    // COUNTERS to prove a bundle travelled peer-to-peer rather than being downloaded.
    // A background poll would make "the source served nothing" false everywhere and the
    // proof would quietly stop being one.
    //
    // The suite that tests the backstop tick sets its own through configOverrides, which
    // merges over this and wins.
    refreshIntervalMs: 24 * 60 * 60 * 1000,
    // Absolute latency bounds: these do not compress with the clocks.
    peerWindowMs: 3 * 1000,
    fetchTimeoutMs: 10 * 1000,
    // Compressed hard, because a suite fleet is a handful of nodes and production's quorum
    // would send every suite to the stub source instead - the rung most of them exist to
    // prove is NOT taken.
    //
    // ONE, NOT TWO, because a stub peer advertises the policy capability and answers only
    // when a suite tells it to. Every fleet carrying one therefore has a peer that is asked
    // and says nothing, and any bar above one would be unreachable for a node whose set is
    // one real peer and one stub - leaving it unconfirmed, and its spawner shut, in suites
    // that have nothing to do with policy.
    //
    // The bar itself is the subject of exactly one scenario, which sets its own above what
    // its fleet can field.
    minConfirmingPeers: 1,
  },
  fluxapps: {
    storageHost: 'storage.runonflux.io',
    minOutgoing: 4,
    minIncoming: 2,
    minUniqueIpsOutgoing: 3,
    minUniqueIpsIncoming: 2,
    minHashSyncPeers: 1,
    minUpTime: 10,
    availabilityCheckIntervalMs: 60000,
    availabilityRecheckMs: 20000,
    peerShortfallDosPerMinute: 0.13,
    publicIpAskIntervalMs: 15000,
    publicIpAsksBeforeDos: 8,
    maxAppsPerNode: 200,
    blocksLasting: 22000,
    newMinBlocksAllowance: 100,
    daemonPONFork: 2020000,
    hddFileSystemMinimum: 2,
    defaultSwap: 0,
    appSyncPeerThreshold: 2,
    appSyncDegradedThreshold: 1,
    appSyncMinCompletions: 1,
    appSyncMinPeerUptime: 0,
    syncTimeoutMs: 30000,
    // 10 blocks at the stub's 5s tick, so 50s, for every stream, against
    // production's 250 blocks and more. A fleet where every node boots at once
    // has nobody who can answer a state sync yet, so listening is the road every
    // node takes and 250 blocks is 21 minutes of it.
    //
    // Not lower. Suites that stop the ticker drive a handful of blocks in their
    // own setup and several of them require a node to STAY in SYNCING - at 2
    // blocks suite 13's peer-drop case cleared its premise by a single block,
    // which is a window rather than a margin. 10 leaves room for a setup to
    // drive blocks without deciding the test.
    //
    // A suite that wants a peer able to answer from the start asks for
    // syncedNodes; a suite measuring this budget itself declares the production
    // value, as suite 19 does.
    appSyncListenMinutes: {
      apptemp: 5,
      apprunning: 5,
      appinstalling: 5,
      apperrors: 5,
    },
    hashSyncMaxRetries: 2,
    hashSyncRetryMs: 10000,
    hashSyncSettleMs: 2000,
    hashSyncResponseTimePerHashMs: 150,
    hashSyncBufferMs: 5000,
    hashSyncMaxRounds: 4,
    hashSyncPeersPerRound: 3,
    hashSyncEphemeralPeers: 3,
    hashSyncFallbackRecheckBlocks: 10,
    // A peer that sends nothing for this long during a bulk fetch is abandoned. Production waits
    // 120 s, which covers the first byte of the whole-log route; a harness peer builds that answer
    // from a few thousand messages, and a suite waiting out a silent peer waits this long.
    hashSyncBulkIdleMs: 20000,
    syncResponseThrottleMs: 10000,
    wsHandshakeTimeoutMs: 5000,
    discoveryConnectionDelayMs: 100,
    nodeMonitorRemovalDelayMs: 1000,
    nodeMonitorDosRecoveryDelayMs: 10000,
    nodeMonitorConfirmationLossDelayMs: 10000,
    nodeMonitorErrorRecoveryDelayMs: 5000,
    bootDelayMultiplier: 0.01,
    spawnDelayMs: 10000,
    removalSpacingMs: 1000,
    // Per-document expiry for the ephemeral app collections, in seconds. These
    // three also serve as GOSSIP ACCEPTANCE WINDOWS - messageStore drops an
    // incoming broadcast whose broadcastedAt is older than the window - so a
    // value below what the fleet takes to produce and deliver a message does
    // not make a suite faster, it makes peers refuse each other.
    //
    // They read as 300/60/300 from the day the harness was first stood up until
    // 2026-08-20 and none of them ever took effect: the config keys were wired
    // to collection-level TTL indexes that were dropped when expiry moved
    // per-document, so every suite ran on the production durations while this
    // file claimed otherwise. The numbers below are derived; the old ones were
    // round guesses that nothing could contradict.
    //
    // A running-app location record, and with it the announce interval:
    // appConstants derives that from this number, so compressing this one
    // compresses both and the ratio between them - how many announcements a
    // node may miss before its apps look gone - is structural rather than a
    // pairing this file has to hold. 63s gives a 30s announce, the value this
    // file used to carry by hand.
    locationTtlS: 63,
    // NOT the announce ratio, deliberately. What locationTtlS is coupled to is
    // a compressed clock; what this is measured across is a NODE BOOT, and the
    // harness does not compress boots. Measured on cindy under a MAXN=6 gate: a
    // fixture pinning 300s of downtime was read by the node as 316s, so a boot
    // costs 16s of drift. At production's 120x this key would be 3.5s - smaller
    // than the drift - and the within-the-window test could never pass.
    //
    // So it is bounded by what it must outlive, like installingTtlS below:
    // comfortably above the 16s drift, comfortably below locationTtlS's 63s so
    // the ordering holds and a clean shutdown still gets a grace the running
    // expiry does not pre-empt. coupled-knobs.js asserts both ends.
    sigtermExpiryS: 30,
    // NOT compressed, and not compressible by a ratio. What this must outlive is
    // an install, and the harness does not compress installs - they are real
    // image pulls and real container starts. The suites' own budgets say so:
    // waitForAppInstalled is given 120s routinely and 300s at the top end. At
    // the old 60s the marker expired mid-install and peers rejected any
    // installing claim older than a minute; suite 78 reads exactly that claim.
    installingTtlS: 900,
    // NOT compressed, for the same reason: the errors it accumulates come from
    // real failed installs, and suite 27 waits for five of them to reach the
    // network-wide threshold. No knob paces that, so there is no ratio to hold.
    installErrorTtlS: 86400,
    tempMsgTtlS: 300,
    hashSyncIntervalMs: 30000,
    cpuCheckIntervalMs: 30000,
    statsSampleIntervalMs: 2000,
    portRestoreIntervalMs: 30000,
    complianceSweepStaggerMs: 1000,
    complianceRemovalSpacingMs: 2000,
    complianceRetryBaseMs: 2000,
    complianceRetryMaxMs: 20000,
    forceRemovalIntervalMs: 120000,
    installCollisionWaitMs: 5000,
    portTestBindDelayMs: 100,
    portTestPropagationDelayMs: 100,
    // A peer answers only once its UDP probe of a silent port has reached its deadline
    // (UDP_PROBE_DEADLINE_MS, 3 s, fluxNetworkHelper.js), so the wait for that peer has to
    // outlast it, or every UDP refusal reads as a peer that never answered.
    portTestPeerTimeoutMs: 8000,
    portTestMaxAttempts: 2,
    spawnReconfirmDelayMs: 30000,
    globalCmdDelayMs: 100,
    discoveryAutostart: false,
    discoveryRetryMs: 5000,
    discoveryFailRetryMs: 5000,
    connectionBackoffMs: [2000, 5000, 10000, 15000],
    nodeMonitorIntervalMs: 10000,
    spawnDeferrals: {
      staticIpMs: { enterprise: 200, standard: 400 },
      datacenterMs: { enterprise: 250, standard: 500 },
      capacityGap: {
        largeMs: { enterprise: 350, standard: 700 },
        mediumMs: { enterprise: 400, standard: 800 },
        smallMs: { enterprise: 450, standard: 900 },
      },
      // Not scaled like the rest, and longer than any suite waits: the placement-split
      // suite (77) asserts three distinct domains, and a deferred node returning inside
      // its window would be allowed to co-locate and turn that assertion flaky. The
      // suite that watches the placement after the window (223) sets its own.
      domainShareMs: { enterprise: 600000, standard: 600000 },
    },
    spawnDelayMultiplier: 0.002,
    daemonInfoIntervalMs: 5000,
    // The poll is NOT how often the chain is asked - pollForNewBlocks reads a
    // height cached by daemonServiceMiscRpcs and refreshed on its own
    // daemonInfoIntervalMs timer. It is the rate at which the node works
    // through blocks once it knows it is behind, and its share of the
    // tip-refresh window is what decides whether a block is still the tip when
    // it is processed - which is what gates every maintenance pass hung off
    // block processing.
    //
    // Both clocks are already 1:1 with block time at either scale - 30s/30s in
    // production, 5s/5s here - so one block arrives per window either way. What
    // has to hold is the poll's share of that window:
    //
    //   production   5000 / 30000  =  16.7%
    //   here          833 /  5000  =  16.7%
    //
    // 250ms was three times MORE forgiving than production, which is the wrong
    // direction: a node too slow to clear a window's block, so blocks bunch and
    // maintenance is skipped, is a production failure the harness would never
    // show. Suite 55 hit that failure twice and it was read as a harness
    // artefact; making the harness faster until it stops happening is the same
    // move one layer down. Measured at 4.8s a block at the old hardcoded 5000,
    // which was poll-dominated - a block sat unnoticed for a whole window.
    // How many blocks between runs of the give-up pass, which is what suites
    // waiting on a surplus trim, an expiry or a reinstall actually wait for.
    // Production's 11 costs 44 blocks a firing once speedMultiplier is applied,
    // and a suite needing two firings pays for 88 blocks of chain before it can
    // assert anything. 4 is the lowest value this fleet has held: at 1 a
    // departure was not announced before the next holder decided and two
    // holders handed the same app back. The handback turn follows through
    // derivedTurnMs, and assertCoupledRatios refuses a fleet where the ratio no
    // longer holds.
    removeFluxAppsPeriod: 4,
    explorerPollIntervalMs: 833,
    explorerSyncRetryMs: 5000,
    explorerDeepRestoreBlocks: 0,
    imageUpdateCheckIntervalMs: 5000,
    imageUpdateInitialDelayMinMs: 1000,
    imageUpdateInitialDelayMaxMs: 2000,
    imageUpdateDelayBetweenAppsMs: 100,
    imageUpdateDelayAfterRedeployMs: 1000,
    imageUpdateDelayBetweenComponentsMs: 100,
    masterSlaveIntervalMs: 3000, // compressed g: FDM election cycle (prod 30s)
    // The per-place wait before a standby may take a primary FDM names nobody
    // for (prod 180s). A candidate reads the one ahead as holding the component
    // from the moment it commits, so a place need only span the election passes
    // the one ahead takes to commit: production's six, at this fleet's cycle.
    // Suites wait on election decisions, never on this.
    masterSlaveStaggerMs: 18000,
    installation: { probability: 100, delay: 5 },
    removal: { probability: 25, delay: 5 },
    // 1 = every pass. `Math.floor(Math.random() * probability) === 0` gates the
    // reinstall of an app whose on-chain spec has changed; production spreads
    // that over the fleet at 50% so a spec change does not restart every
    // instance at once. A suite has one app and a bounded wait, and nothing here
    // has an obsolete spec unless a suite deliberately made one.
    redeploy: { probability: 1, composedDelay: 1 },
  },
};
