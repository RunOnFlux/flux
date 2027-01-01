/* eslint max-classes-per-file: ["error", 2] */

const config = require('config');
const TTLCache = require('@isaacs/ttlcache');
const log = require('../../lib/log');
const { FluxController } = require('./fluxController');

class FluxTTLCache extends TTLCache {
  #history = new Map([['get', 0], ['has', 0], ['set', 0]]);

  /**
   * Until we get onto NodeJS > 17.0.0 - we need this. I.e. we have no
   * structured clone
   */
  static deepClone(target) {
    function replacer(_key, value) {
      if (value instanceof Map) {
        return {
          dataType: 'Map',
          payload: Array.from(value.entries()),
        };
      }
      return value;
    }
    function reviver(_key, value) {
      if (typeof value === 'object' && value !== null) {
        if (value.dataType === 'Map') {
          return new Map(value.payload);
        }
      }
      return value;
    }

    const asString = JSON.stringify(target, replacer);
    const clone = JSON.parse(asString, reviver);

    return clone;
  }

  get(key, options) {
    const value = super.get(key, options);

    const counter = this.#history.get('get');
    this.#history.set('get', counter + 1);

    return value;
  }

  has(key) {
    const value = super.has(key);

    const counter = this.#history.get('has');
    this.#history.set('has', counter + 1);

    return value;
  }

  set(key, value, options) {
    super.set(key, value, options);

    const counter = this.#history.get('set');
    this.#history.set('set', counter + 1);
  }

  clearHistory() {
    this.#history = new Map([['get', 0], ['has', 0], ['set', 0]]);
  }

  getHistory() {
    return {
      get: this.#history.get('get'),
      has: this.#history.get('has'),
      set: this.#history.get('set'),
    };
  }
}

class FluxCacheManager {
  #controller = new FluxController();

  static oneSecond = 1_000;

  static oneMinute = 60_000;

  static oneHour = 3_600_000;

  static oneDay = 86_400_000;

  /**
   * A lot of these caches don't make sense. They are for api calls.
   * We should centralize the api calls, then put an LRU cache on that
   */
  static cacheConfigs = {
    // appsService
    appSpawnErrorCache: {
      max: 250,
      ttl: 7 * FluxCacheManager.oneDay,
    },
    appSpawnCache: {
      max: 250,
      ttl: 12 * FluxCacheManager.oneHour,
    },
    syncthingDevicesCache: {
      max: 50,
      ttl: FluxCacheManager.oneDay,
    },
    syncthingAppsCache: {
      max: 50,
      ttl: 3 * FluxCacheManager.oneHour,
    },
    // portManager, availabilityChecker - the nodes, by socket address, that did not
    // answer a request to reach this one. A check that fails asks another every
    // 15 seconds, 60 of them in the time one is left out.
    testPortsCache: {
      max: 60,
      ttl: config.fluxapps.appsPortCheck.failedPeerMs,
    },
    // One answer per node - this asks what ports THIS node holds, so there is
    // nothing to key on and exactly one entry. It changes only when this node
    // installs or removes an app, and it is read by every sibling asking before
    // it installs.
    portsInUseCache: {
      max: 1,
      ttl: 30 * FluxCacheManager.oneSecond,
    },
    appPriceBlockedRepoCache: {
      max: 50,
      ttl: 3 * FluxCacheManager.oneHour,
    },
    fluxRatesCache: {
      max: 50,
      ttl: 5 * FluxCacheManager.oneMinute,
    },
    dockerHubVerificationCache: {
      max: 200,
      ttl: FluxCacheManager.oneHour,
    },
    registryProviderCache: {
      max: 500,
      ttl: 12 * FluxCacheManager.oneHour,
    },
    // fluxCommunicationMessageSender
    tempMessageCache: {
      max: 250,
      ttl: 20 * FluxCacheManager.oneMinute,
    },
    // rateLimit
    rateLimitCache: {
      max: 150,
      ttl: 15 * FluxCacheManager.oneSecond,
      updateAgeOnGet: true,
    },
    // fluxCommunication. Two stores, because remembering a fact and being able to
    // hand it over are different jobs with different keys, contents and membership:
    //
    //   store              | key -> value          | holds              | why its own
    //   -------------------|-----------------------|--------------------|---------------------
    //   announcementSeen   | hash(data) -> true    | every announcement | runs before signature
    //                      |                       |                    | verification, so it is
    //                      |                       |                    | what bounds that cost
    //   announcementStore  | hash(data) -> message | announcements this | serves a peer that
    //                      |                       | node announced or  | asks for the hash
    //                      |                       | created            |
    //
    // A node receives around 2.4k messages a minute from 26 peers, of which about 135
    // are distinct - so the filter collapses roughly eighteen copies into one, and it
    // sits in front of verification because that is the work being saved.
    //
    // The store holds only what this node announced or created, which is exactly the
    // set a peer can legitimately request. Policy bundles,
    // asks and answers never enter it, so its entries no longer carry the payload of
    // messages nobody will ever fetch by hash.
    //
    // A copy can arrive as long after the first as the network takes to carry it,
    // and one the filter has forgotten is handled again, so the filter holds its
    // whole ttl at 100 announcements a second.
    announcementSeen: {
      max: 30_000,
      ttl: 5 * FluxCacheManager.oneMinute,
    },
    announcementStore: {
      max: 5_000,
      ttl: 5 * FluxCacheManager.oneMinute,
    },
    // The peers that announced a message to this node: it does not announce it back.
    announcementPeers: {
      max: 6_000,
      ttl: FluxCacheManager.oneMinute,
    },
    // daemonServiceUtils
    daemonGenericCache: {
      max: 50,
      ttl: 20 * FluxCacheManager.oneSecond,
    },
    daemonTxCache: {
      max: 300,
      ttl: FluxCacheManager.oneHour,
    },
    daemonBlockCache: {
      max: 150,
      ttl: FluxCacheManager.oneHour,
    },
    // appQueryService
    enterpriseAppDecryptionCache: {
      max: 100,
      ttl: 7 * FluxCacheManager.oneDay,
    },
    // Pending app updates queue - stores update messages that arrived before registration.
    // An update leaving it other than by being handed to its replay (expired, evicted,
    // cleared) gives back the place it holds in its sender's allowance. An app's list is
    // extended in place, so adding to it disposes nothing.
    pendingAppUpdatesCache: {
      max: 200,
      ttl: 30 * FluxCacheManager.oneMinute,
      dispose: (updates) => {
        updates.forEach((queued) => { if (!queued.handedOver) queued.release?.(); });
      },
    },
    // appUtilities - disk usage moves slowly, while the monitoring UI polls app stats
    // every few seconds. Sample it once a minute however many callers ask.
    containerStorageCache: {
      max: 100,
      ttl: FluxCacheManager.oneMinute,
    },
    // paymentRelayService - one entry per browser waiting on a wallet, holding
    // the transaction id that wallet leaves. An hour is how long a wallet has
    // to answer. A node brokers a handful of these at once for the sites that
    // use it, so the bound is small; the cache evicts oldest-first, so what
    // keeps a flood from evicting live entries is the per-IP occupancy cap in
    // paymentRelayService, not this size and not the rate limit alone.
    paymentRelayCache: {
      max: 500,
      ttl: FluxCacheManager.oneHour,
    },
  };

  constructor() {
    const entries = Object.entries(FluxCacheManager.cacheConfigs);
    // eslint-disable-next-line no-restricted-syntax
    for (const [cacheName, cacheConfig] of entries) {
      this[cacheName] = new FluxTTLCache(cacheConfig);
    }
  }

  logCacheSizes() {
    Object.keys(FluxCacheManager.cacheConfigs).forEach(
      (cacheName) => {
        const { get, has, set } = this[cacheName].getHistory();
        this[cacheName].clearHistory();
        log.info(`Cache: ${cacheName}, Size: ${this[cacheName].size}, `
          + `getCount: ${get}, hasCount: ${has}, setCount: ${set}`);
      },
    );
  }

  async logCacheSizesEvery(intervalMs) {
    while (!this.#controller.aborted) {
      // eslint-disable-next-line no-await-in-loop
      await this.#controller.sleep(intervalMs);

      this.logCacheSizes();
    }
  }

  resetCaches() {
    Object.keys(FluxCacheManager.cacheConfigs).forEach(
      (cacheName) => {
        this[cacheName].clear();
      },
    );
  }
}

const fluxCaching = new FluxCacheManager();

module.exports = { default: fluxCaching, FluxTTLCache, FluxCacheManager };
