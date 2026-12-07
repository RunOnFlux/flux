const config = require('config');
const serviceHelper = require('../serviceHelper');
const verificationHelper = require('../verificationHelper');
const messageHelper = require('../messageHelper');
const dockerService = require('../dockerService');
const logCursor = require('../utils/logCursor');
const logFeed = require('../utils/logFeed');
const { decryptEnterpriseApps } = require('../appQuery/appQueryService');
const globalState = require('../utils/globalState');
const cpuBurstHelper = require('../utils/cpuBurstHelper');
const cpuThrottleExemption = require('../utils/cpuThrottleExemption');
const log = require('../../lib/log');
const { getContainerStorage } = require('../utils/appUtilities');
const { Privilege, authOf } = require('../utils/privileges');
const bodyLimit = require('../utils/bodyLimit');

const dosState = 0;
const dosMessage = null;


/**
 * Get top processes running in an application container
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @returns {object} Response message
 */
async function appTop(req, res) {
  try {
    let { appname } = req.params;
    appname = appname || req.query.appname;

    if (!appname) {
      throw new Error('No Flux App specified');
    }

    const mainAppName = appname.split('_')[1] || appname;

    // Every endpoint in this module asks for appownerorfluxteam, which refuses
    // the node operator. Hosting a container is a reason to know what it costs
    // you, and /apps/appsresources answers that without authentication; it is
    // not a reason to read what is inside it. What these return is the
    // customer's: a process list carries argv, appInspect returns dockerode's
    // object whole - Config.Env and all - and the log endpoints are whatever
    // the application prints.
    const authorized = await verificationHelper.verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: mainAppName });
    if (!authorized) {
      const errMessage = messageHelper.errUnauthorizedMessage();
      return res.json(errMessage);
    }

    const appRes = await dockerService.appDockerTop(appname);
    const appResponse = messageHelper.createDataMessage(appRes);
    return res.json(appResponse);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    return res.json(errorResponse);
  }
}

/**
 * Get application logs
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @returns {object} Response message
 */
async function appLog(req, res) {
  try {
    let { appname } = req.params;
    appname = appname || req.query.appname;

    let { lines } = req.params;
    lines = lines || req.query.lines || 'all';

    if (!appname) {
      throw new Error('No Flux App specified');
    }

    const mainAppName = appname.split('_')[1] || appname;

    const authorized = await verificationHelper.verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: mainAppName });
    if (authorized === true) {
      let logs = await dockerService.dockerContainerLogs(appname, lines);
      logs = serviceHelper.dockerBufferToString(logs);
      const dataMessage = messageHelper.createDataMessage(logs);
      res.json(dataMessage);
    } else {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
    }
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * Poll application logs with filtering
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @returns {object} Response message
 */
async function appLogPolling(req, res) {
  try {
    let { appname } = req.params;
    appname = appname || req.query.appname;
    let { lines } = req.params;
    lines = lines || req.query.lineCount || 'all';
    let { since } = req.params;
    since = since || req.query.since || '';
    // A query parameter, not a path segment: the route has three optional
    // segments and a fourth would not match, so a reader sending its position to
    // a node that predates this would be answered with a 404 rather than logs.
    const { cursor } = req.query;

    if (!appname) {
      throw new Error('No Flux App specified');
    }

    const mainAppName = appname.split('_')[1] || appname;

    const authorized = await verificationHelper.verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: mainAppName });
    if (authorized === true) {
      let parsedLineCount;
      if (lines === 'all') {
        parsedLineCount = 'all';
      } else {
        parsedLineCount = parseInt(lines, 10) || 100;
      }

      // A reader that sends a position gets everything after it, from the
      // container's feed (utils/logFeed). One that asks for the last N lines gets
      // them from the feed too, and a position with them. One that asks for every
      // line, or from a date it typed, is read once and given no position: what
      // it asked for is not where the feed starts.
      const position = logCursor.decode(cursor);
      const sinceMs = Date.parse(since);
      const fromFeed = Boolean(position) || (!Number.isFinite(sinceMs) && parsedLineCount !== 'all');
      let result;
      if (fromFeed) {
        const container = await dockerService.getDockerContainerByIdOrName(appname);
        const read = await logFeed.read(container.id, container, {
          position,
          lineCount: parsedLineCount === 'all' ? logFeed.KEPT_LINES : parsedLineCount,
          maxLines: logFeed.KEPT_LINES,
        });
        result = { ...read, cursor: logCursor.encode(read.position) };
      } else {
        const read = await dockerService.dockerContainerLogsPolling(appname, {
          since: Number.isFinite(sinceMs) ? sinceMs : null,
          lineCount: parsedLineCount,
        });
        result = { ...read, skipped: false, cursor: null };
      }

      res.json({
        logs: result.lines,
        lineCount: parsedLineCount,
        logCount: result.lines.length,
        sinceTimestamp: since,
        // The position reached. A reader hands it back and is answered with what
        // it has not seen; it never has to read it.
        cursor: result.cursor,
        // Lines are never lost between two reads of one feed, so this is false.
        rolledOver: false,
        // The reader was moved on without the lines between its position and what
        // it was handed: it was further behind than the feed keeps, the container
        // wrote more across a restart than the feed reads back, or its position
        // names a feed that has gone (unused for five minutes, its stream failed,
        // or FluxOS restarted).
        skipped: result.skipped,
        // The log holds more than the line limit asked for. A positioned reader is
        // never told it: nothing walks backwards, so the only thing it could do
        // about it is a poll returning nothing.
        truncated: result.truncated,
        status: 'success',
      });
    } else {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
    }
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * Inspect application container
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @returns {Promise<void>}
 */
async function appInspect(req, res) {
  try {
    let { appname } = req.params;
    appname = appname || req.query.appname;

    if (!appname) {
      throw new Error('No Flux App specified');
    }

    const mainAppName = appname.split('_')[1] || appname;

    const authorized = await verificationHelper.verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: mainAppName });
    if (authorized === true) {
      const response = await dockerService.dockerContainerInspect(appname);
      const appResponse = messageHelper.createDataMessage(response);
      res.json(appResponse);
    } else {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
    }
  } catch (error) {
    log.error(error);
    const errMessage = messageHelper.createErrorMessage(
      error.message,
      error.name,
      error.code,
    );
    res.json(errMessage);
  }
}

/**
 * Get application statistics
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @returns {Promise<void>}
 */
async function appStats(req, res) {
  try {
    let { appname } = req.params;
    appname = appname || req.query.appname;

    if (!appname) {
      throw new Error('No Flux App specified');
    }

    const mainAppName = appname.split('_')[1] || appname;

    const authorized = await verificationHelper.verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: mainAppName });
    if (authorized === true) {
      const appResponse = messageHelper.createDataMessage(await latestStats(appname));
      res.json(appResponse);
    } else {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
    }
  } catch (error) {
    log.error(error);
    const errMessage = messageHelper.createErrorMessage(
      error.message,
      error.name,
      error.code,
    );
    res.json(errMessage);
  }
}

/**
 * Milliseconds on the monotonic clock. Every elapsed-time decision here — how long
 * a sample is kept, which samples a CPU decision may count — reads this rather than
 * the wall clock, so an NTP step cannot expire the store early or hand a decision
 * samples it already counted. Samples carry the wall-clock time too: that is what
 * the charts plot and what a requested range means.
 * @returns {number} Milliseconds since an arbitrary fixed origin
 */
function monotonicMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

/**
 * Reduce a docker stats reading to the values the monitoring consumers read.
 *
 * Docker returns several kilobytes a sample — per-core usage arrays repeated for
 * the previous reading, the whole kernel memory counter set, one blkio entry per
 * device in the stack — and between them the charts and the CPU throttler read
 * the fourteen values below. Keeping the extract is what makes a week of samples
 * affordable to hold: measured over ten components at a week of samples each,
 * 469MB of full readings against 36MB of these.
 *
 * A value belongs here if a consumer cannot do its job without it, not if it is
 * cheap to carry. memoryCache is the case that proves it — one number that costs
 * 0.9% of what dropping the other twenty-seven saved, and without which nobody
 * can report container memory the way docker does.
 * @param {object} stats - A docker stats reading, with disk_stats and nanoCpus attached
 * @returns {object} The values worth keeping
 */
function extractSample(stats) {
  const blkio = stats.blkio_stats?.io_service_bytes_recursive;
  // a container's traffic passes through its loop device, device-mapper and the
  // physical disk, so every entry is a partial view; docker stats sums them
  const sumBlkio = (op) => (blkio
    ? blkio
      .filter((entry) => entry.op?.toLowerCase() === op)
      .reduce((total, entry) => total + (entry.value || 0), 0)
    : null);

  return {
    cpuTotal: stats.cpu_stats?.cpu_usage?.total_usage ?? 0,
    cpuTotalBefore: stats.precpu_stats?.cpu_usage?.total_usage ?? 0,
    cpuSystem: stats.cpu_stats?.system_cpu_usage ?? 0,
    cpuSystemBefore: stats.precpu_stats?.system_cpu_usage ?? 0,
    onlineCpus: stats.cpu_stats?.online_cpus ?? 0,
    nanoCpus: stats.nanoCpus ?? null,
    memoryUsage: stats.memory_stats?.usage ?? null,
    memoryLimit: stats.memory_stats?.limit ?? null,
    // Docker's `usage` counts page cache - file data the kernel is holding only
    // because something read it, and drops the moment anything else wants the
    // space. `docker stats` subtracts it, so every consumer that reports a
    // container's memory subtracts it too, and without this figure none of them
    // can: they subtract zero and report a number that climbs with disk reads.
    // cgroup v2 names it inactive_file. Null where it is absent, which leaves
    // the consumer exactly where it was.
    memoryCache: stats.memory_stats?.stats?.inactive_file ?? null,
    ioRead: sumBlkio('read'),
    ioWrite: sumBlkio('write'),
    // EVERY interface, not just eth0. appNetworkLinker connects a container to
    // additional networks when a spec declares networkWith, and reading eth0
    // alone made that traffic vanish from a reading the base returned in full.
    // Still a narrowing - the per-interface packet, error and dropped counters
    // are dropped, as everywhere else here - and `networks.eth0` remains a key,
    // so a consumer reading it is untouched.
    networks: Object.fromEntries(
      Object.entries(stats.networks ?? {}).map(([iface, counters]) => [iface, {
        rx_bytes: counters?.rx_bytes ?? null,
        tx_bytes: counters?.tx_bytes ?? null,
      }]),
    ),
    disk: stats.disk_stats ?? null,
  };
}

/**
 * Put an extracted sample back into the shape callers parse.
 * @param {object} sample - An extracted sample
 * @returns {object} The docker stats shape the monitoring endpoints return
 */
function expandSample(sample) {
  const io = sample.ioRead === null && sample.ioWrite === null
    ? null
    : [{ op: 'read', value: sample.ioRead }, { op: 'write', value: sample.ioWrite }];

  return {
    cpu_stats: {
      cpu_usage: { total_usage: sample.cpuTotal },
      system_cpu_usage: sample.cpuSystem,
      online_cpus: sample.onlineCpus,
    },
    precpu_stats: {
      cpu_usage: { total_usage: sample.cpuTotalBefore },
      system_cpu_usage: sample.cpuSystemBefore,
    },
    memory_stats: {
      usage: sample.memoryUsage,
      limit: sample.memoryLimit,
      stats: { inactive_file: sample.memoryCache },
    },
    blkio_stats: { io_service_bytes_recursive: io },
    networks: sample.networks ?? {},
    nanoCpus: sample.nanoCpus,
    disk_stats: sample.disk,
  };
}

/**
 * How long a reading stands in for the present. The chart polls every five seconds
 * per viewer, and every viewer of the same app wants the same reading, so this
 * bounds collection by time rather than by request count: one viewer costs what it
 * costs today, ten cost the same.
 */
const statsFreshnessMs = 5 * 1000;

// Readings in flight, keyed by app name. The freshness window above only helps a
// caller who arrives AFTER one has landed; callers who arrive together all find
// nothing fresh and all go and take their own. That is not a spare API call - a
// reading walks the app's whole volume with du to size it, so ten viewers opening
// the same server at once meant ten simultaneous walks of one disk, in precisely
// the situation where a server is popular enough for several people to be looking.
//
// Same shape as the enterprise-spec decryption single-flight in appQueryService:
// the first caller records its promise, everyone arriving mid-flight awaits that
// one, and the entry is dropped once it settles - including on failure, so a
// rejected reading is never handed to the next caller.
const statsInFlight = new Map();

/**
 * The most recent reading for an app, taking one only if what is held has aged out.
 *
 * The node already samples every running container a minute; without this the live
 * view collected the same three docker readings again on every poll and threw them
 * away, so the copy that was kept was the one nothing read.
 * @param {string} appname - Application name, optionally component-qualified
 * @returns {Promise<object>} The reading, in the docker stats shape callers parse
 */
async function latestStats(appname) {
  const monitored = globalState.appsMonitored[appname];
  const stored = monitored && monitored.statsStore
    ? monitored.statsStore[monitored.statsStore.length - 1]
    : null;
  const held = [monitored && monitored.latest, stored]
    .filter(Boolean)
    .sort((a, b) => b.elapsed - a.elapsed)[0];

  if (held && monotonicMs() - held.elapsed < statsFreshnessMs) {
    return expandSample(held);
  }

  const inFlight = statsInFlight.get(appname);
  if (inFlight) return expandSample(await inFlight);

  const reading = (async () => {
    const stats = await dockerService.dockerContainerStats(appname);
    stats.disk_stats = await getContainerStorage(appname);
    const inspect = await dockerService.dockerContainerInspect(appname);
    stats.nanoCpus = inspect.HostConfig.NanoCpus;

    const sample = { timestamp: Date.now(), elapsed: monotonicMs(), ...extractSample(stats) };
    if (monitored) {
      monitored.latest = sample;
    }
    return sample;
  })();

  statsInFlight.set(appname, reading);
  try {
    return expandSample(await reading);
  } finally {
    statsInFlight.delete(appname);
  }
}

/**
 * Get the collected monitoring statistics for an application
 * @param {string} appname - Application name, optionally component-qualified
 * @param {number|string} [range] - Window in milliseconds to report on, or null for everything
 * @returns {Array<object>} Collected statistics
 */
function appMonitor(appname, range = null) {
  if (!appname) {
    throw new Error('No Flux App specified');
  }

  let window = range;
  if (window !== null) {
    window = parseInt(window, 10);
    if (!Number.isInteger(window) || window <= 0) {
      throw new Error('Invalid range value. It must be a positive integer or null.');
    }
  }

  const monitored = globalState.appsMonitored[appname];
  if (!monitored) {
    throw new Error('No data available');
  }

  let appStatsMonitoring = monitored.statsStore;
  if (window) {
    const cutoffTimestamp = Date.now() - window;
    const dayInMs = 24 * 60 * 60 * 1000;
    appStatsMonitoring = appStatsMonitoring.filter((stats) => stats.timestamp >= cutoffTimestamp);
    if (window > dayInMs) {
      // Past a day the series is thinned to one sample an hour: a week of
      // minute-resolution samples is neither sendable nor plottable. Thinning by
      // timestamp rather than by position keeps the spacing an hour whatever the
      // sampler's cadence is.
      const hourInMs = 60 * 60 * 1000;
      const thinned = [];
      let lastKept = null;
      appStatsMonitoring.forEach((stats) => {
        if (lastKept === null || stats.timestamp - lastKept >= hourInMs) {
          thinned.push(stats);
          lastKept = stats.timestamp;
        }
      });
      const newest = appStatsMonitoring[appStatsMonitoring.length - 1];
      if (newest && thinned[thinned.length - 1] !== newest) {
        thinned.push(newest);
      }
      appStatsMonitoring = thinned;
    }
  }
  return appStatsMonitoring.map((stats) => ({
    timestamp: stats.timestamp,
    data: expandSample(stats),
  }));
}

/**
 * Get application monitoring data
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @returns {Promise<void>}
 */
async function appMonitorAPI(req, res) {
  try {
    const appname = req.params.appname || req.query.appname;
    const range = req.params.range || req.query.range || null;

    if (!appname) {
      throw new Error('No Flux App specified');
    }

    const mainAppName = appname.split('_')[1] || appname;

    const authorized = await verificationHelper.verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: mainAppName });
    if (authorized === true) {
      const appResponse = messageHelper.createDataMessage(appMonitor(appname, range));
      res.json(appResponse);
    } else {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
    }
  } catch (error) {
    log.error(error);
    const errMessage = messageHelper.createErrorMessage(
      error.message,
      error.name,
      error.code,
    );
    res.json(errMessage);
  }
}

/**
 * Start monitoring an application
 * @param {string} appName - Application name
 * @returns {void}
 */
function startAppMonitoring(appName) {
  if (!appName) {
    throw new Error('No App specified');
  }

  const { appsMonitored } = globalState;

  log.info('Initialize Monitoring...');
  // A monitor started over a running one replaces it: its next sample is
  // cancelled, and one in progress schedules no other.
  if (appsMonitored[appName] && appsMonitored[appName].oneMinuteInterval) {
    clearTimeout(appsMonitored[appName].oneMinuteInterval);
  }
  const session = {
    statsStore: [],
    // the throttler reads everything past this, then moves it forward; a
    // watermark rather than a wipe, so the series stays whole for the charts
    lastCpuDecisionAt: 0,
    // the container's CPU limit, which each sample carries as the chart's scale:
    // read from the container until known, then kept by recordCpuLimit
    nanoCpus: null,
    // the timer of the next sample; null once monitoring is stopped
    oneMinuteInterval: null,
  };
  appsMonitored[appName] = session;
  // Validated, because setTimeout does not. A missing key coerces to NaN and
  // anything below 1 is treated as ONE MILLISECOND - so the sampler would ask
  // docker for stats on every monitored component about a thousand times a
  // second instead of once a minute. That has happened to this exact key
  // before; the test config's own comment still names the incident. ?? alone
  // covers only the missing key, so a value that is present but wrong - zero,
  // negative, a string - is refused here too, loudly.
  const configuredInterval = config.fluxapps.statsSampleIntervalMs;
  const sampleIntervalMs = Number.isFinite(configuredInterval) && configuredInterval >= 1000
    ? configuredInterval
    : 60 * 1000;
  if (sampleIntervalMs !== configuredInterval) {
    log.warn(`statsSampleIntervalMs is ${JSON.stringify(configuredInterval)}, not a number of at least 1000; sampling every 60s instead`);
  }
  // Samples fall due at fixed multiples of the interval from the start, and one
  // sample is scheduled only once the one before it has ended: a sample that
  // overruns a due time gives that slot up rather than running beside it.
  const startedAt = monotonicMs();
  let sample;
  const scheduleNext = () => {
    if (appsMonitored[appName] !== session || session.oneMinuteInterval === null) return;
    const now = monotonicMs();
    const due = startedAt + (Math.floor((now - startedAt) / sampleIntervalMs) + 1) * sampleIntervalMs;
    session.oneMinuteInterval = setTimeout(sample, due - now);
  };
  sample = async () => {
    try {
      if (appsMonitored[appName] !== session) {
        log.error(`Monitoring of ${appName} already stopped`);
        return;
      }
      const dockerContainer = await dockerService.getDockerContainerOnly(appName);
      if (!dockerContainer) {
        log.error(`Monitoring of ${appName} not possible. App does not exist. Forcing stopping of monitoring`);
        // eslint-disable-next-line no-use-before-define
        stopAppMonitoring(appName, true);
        return;
      }
      // a container that is created, exited or dead reports no usage; sampling it
      // fills the store with empty readings and gives the throttler nothing to
      // read. The listing above already carries the state, so this costs nothing.
      if (dockerContainer.State !== 'running') {
        return;
      }
      const statsNow = await dockerService.dockerContainerStats(appName);
      statsNow.disk_stats = await getContainerStorage(appName);
      if (session.nanoCpus === null) {
        const inspect = await dockerService.dockerContainerInspect(appName);
        session.nanoCpus = inspect?.HostConfig?.NanoCpus ?? null;
      }
      statsNow.nanoCpus = session.nanoCpus;

      // A PARTIAL disk reading is a floor, not a total: some mount could not be
      // sized, so the figure is lower than the truth by an unknown amount.
      // getContainerStorage already refuses to CACHE one for even sixty seconds -
      // "a short one is recomputed next tick, which is where it gets the chance to
      // come good" - and this store keeps a sample for SEVEN DAYS and serves it to
      // every chart request. The same reading cannot be too untrustworthy to hold
      // for a minute and trustworthy enough to hold for a week.
      //
      // Carried forward rather than dropped. Storing null would be worse than the
      // dip it fixes: the dashboards read `disk_stats.used || 0`, so an absent
      // figure charts as ZERO - a drop to the floor instead of a partial one. The
      // last measured value is at most one sample interval stale, which is inside
      // the noise of a disk chart.
      //
      // The live path is unaffected and stays honest: /apps/appstats takes a fresh
      // reading rather than serving this store, so a caller asking what the usage
      // is RIGHT NOW still gets status 'partial' and can act on it.
      const lastKnownDisk = session.statsStore.length
        ? session.statsStore[session.statsStore.length - 1].disk
        : null;
      // Any reading the sizing step did not stand behind, not just a partial one.
      // Its catch returns { used: 0, status: 'error' } - a dockerd blip mid-tick
      // is enough - and storing that charts a drop to the FLOOR, which is worse
      // than the partial dip this guard was written for.
      if (statsNow.disk_stats?.status && statsNow.disk_stats.status !== 'success' && lastKnownDisk) {
        // Relabelled, because the carried copy arrives saying 'success'. Under a
        // PERMANENT failure - a volume unmounted, du refused for good - the
        // chart would otherwise show a flat line labelled success indefinitely,
        // with nothing in the sample saying it was carried. The number is kept
        // (the dashboards only blank their figures on 'error'), the label stops
        // claiming the reading is fresh.
        statsNow.disk_stats = { ...lastKnownDisk, status: 'stale' };
      }

      const elapsed = monotonicMs();
      session.statsStore.push({
        timestamp: Date.now(),
        elapsed,
        ...extractSample(statsNow),
      });
      session.statsStore = session.statsStore.filter(
        (stat) => elapsed - stat.elapsed <= 7 * 24 * 60 * 60 * 1000,
      );
    } catch (error) {
      log.error(error);
    } finally {
      scheduleNext();
    }
  };
  session.oneMinuteInterval = setTimeout(sample, sampleIntervalMs);
}

/**
 * Stop monitoring an application
 * @param {string} appName - Application name
 * @param {boolean} deleteData - Whether to delete monitoring data
 * @returns {void}
 */
function stopAppMonitoring(appName, deleteData) {
  const { appsMonitored } = globalState;

  if (appsMonitored[appName]) {
    clearTimeout(appsMonitored[appName].oneMinuteInterval);
    // Dropped, not just cleared: a stale handle is indistinguishable from a live
    // one, and ensureAppMonitoring has to be able to tell them apart.
    appsMonitored[appName].oneMinuteInterval = null;
    if (deleteData) {
      delete appsMonitored[appName];
    }
  }
}

/**
 * Starts monitoring only if it is not already running.
 *
 * startAppMonitoring resets statsStore, so calling it for a container that is
 * already monitored discards the series the charts read. The reconciler reaches
 * a running container on every pass, so it needs the question asked rather than
 * the reset repeated.
 *
 * @param {string} appName - Application name
 * @returns {void}
 */
function ensureAppMonitoring(appName) {
  const { appsMonitored } = globalState;
  if (appsMonitored[appName] && appsMonitored[appName].oneMinuteInterval) return;
  startAppMonitoring(appName);
}

/**
 * Execute command in application container
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @returns {Promise<void>}
 */
async function appExec(req, res) {
  let body = '';
  req.on('data', (data) => {
    body += data;
    bodyLimit.refuseIfTooLarge(req, res, body);
  });
  req.on('end', async () => {
    try {
      const processedBody = serviceHelper.ensureObject(body);

      if (!processedBody.appname) {
        throw new Error('No Flux App specified');
      }

      if (!processedBody.cmd) {
        throw new Error('No command specified');
      }

      const mainAppName = processedBody.appname.split('_')[1] || processedBody.appname;

      // The container terminal's privilege: it reaches this component with more -
      // an interactive session on a caller-named user - so a narrower gate here
      // refuses nothing.
      const authorized = await verificationHelper.verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: mainAppName });
      if (authorized === true) {
        let cmd = processedBody.cmd || [];
        let env = processedBody.env || [];

        cmd = serviceHelper.ensureObject(cmd);
        env = serviceHelper.ensureObject(env);

        const containers = await dockerService.dockerListContainers(true);
        const myContainer = containers.find((container) => (container.Names[0] === dockerService.getAppDockerNameIdentifier(processedBody.appname) || container.Id === processedBody.appname));

        // An owner may ask any node about their app, and most nodes do not run
        // it. That is an ordinary answer, not a crash: without this the find
        // returns undefined and the caller is told it cannot read Id.
        if (!myContainer) {
          throw new Error(`Application ${processedBody.appname} is not installed on this node`);
        }

        const dockerContainer = dockerService.getDockerContainer(myContainer.Id);

        res.setHeader('Content-Type', 'application/json');

        dockerService.dockerContainerExec(dockerContainer, cmd, env, res, (error) => {
          if (error) {
            log.error(error);
            const errorResponse = messageHelper.createErrorMessage(
              error.message || error,
              error.name,
              error.code,
            );
            // createErrorMessage returns an OBJECT and res.write takes only a
            // string or a buffer, so the path that exists to report the failure
            // threw while reporting it - from inside the same callback, which is
            // an exit rather than a 500.
            res.write(serviceHelper.ensureString(errorResponse));
            res.end();
          } else {
            res.end();
          }
        });
      } else {
        const errMessage = messageHelper.errUnauthorizedMessage();
        res.json(errMessage);
      }
    } catch (error) {
      log.error(error);
      const errorResponse = messageHelper.createErrorMessage(
        error.message || error,
        error.name,
        error.code,
      );
      res.json(errorResponse);
    }
  });
}

/**
 * Get application changes/diff
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @returns {Promise<void>}
 */
async function appChanges(req, res) {
  try {
    let { appname } = req.params;
    appname = appname || req.query.appname;

    if (!appname) {
      throw new Error('No Flux App specified');
    }

    const mainAppName = appname.split('_')[1] || appname;

    const authorized = await verificationHelper.verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: mainAppName });
    if (authorized === true) {
      const response = await dockerService.dockerContainerChanges(appname);
      const appResponse = messageHelper.createDataMessage(response);
      res.json(appResponse);
    } else {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
    }
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * Every docker image on this node.
 * @returns {Promise<object>} Message carrying the image list
 */
async function listAppsImages() {
  try {
    const apps = await dockerService.dockerListImages();
    return messageHelper.createDataMessage(apps);
  } catch (error) {
    log.error(error);
    return messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
  }
}

/**
 * GET /apps/listappsimages - the image list, for the flux team.
 *
 * An image entry cannot be attributed to the application that uses it: nothing
 * in a row names one, and the field that would - Containers - reads -1, because
 * docker does not compute it for a plain list. So the row is the smallest thing
 * this can answer with, and the whole list is either given or it is not.
 *
 * The route carries no cache. apicache answers from its store before the
 * handler runs and keys on the request URL alone, so a privilege checked here
 * would be checked for the first caller and no one after them.
 *
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @returns {Promise<void>}
 */
async function listAppsImagesApi(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.FLUX_TEAM, authOf(req));
    if (!authorized) {
      res.json(messageHelper.errUnauthorizedMessage());
      return;
    }
    res.json(await listAppsImages());
  } catch (error) {
    log.error(error);
    res.json(messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    ));
  }
}

/**
 * Get Apps DOS (Denial of Service) State
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @returns {object} DOS state information
 */
function getAppsDOSState(req, res) {
  const data = {
    dosState,
    dosMessage,
  };
  const response = messageHelper.createDataMessage(data);
  return res ? res.json(response) : response;
}

/**
 * The samples a CPU decision is entitled to: everything recorded since the last
 * decision, so no sample is counted twice.
 *
 * The hour bound matters. A decision is skipped whenever docker cannot inspect the
 * container or too few samples have arrived, and the watermark does not move on a
 * skip — so without it, a long run of skips would eventually hand a decision days
 * of samples and the 80% rule would be measured against a different population
 * than it was designed for.
 * @param {object} monitored - The monitoring entry for one app or component
 * @returns {Array<object>} Samples this decision may count
 */
function cpuDecisionWindow(monitored) {
  if (!monitored || !monitored.statsStore) return [];
  const floor = Math.max(monitored.lastCpuDecisionAt || 0, monotonicMs() - 60 * 60 * 1000);
  return monitored.statsStore.filter((stat) => stat.elapsed > floor);
}

/**
 * One sample's CPU use as a percentage of what the spec asked for.
 * @param {object} sample - An extracted sample
 * @param {number} specifiedCpu - The cpu the app or component specified
 * @returns {number} Percentage of the specified cpu in use
 */
function sampleCpuLoad(sample, specifiedCpu) {
  const cpuUsage = sample.cpuTotal - sample.cpuTotalBefore;
  const systemCpuUsage = sample.cpuSystem - sample.cpuSystemBefore;
  return ((cpuUsage / systemCpuUsage) * sample.onlineCpus * 100) / specifiedCpu || 0;
}

/**
 * Records a container's CPU limit as the allocation its monitoring samples carry.
 * @param {object} appsMonitored - Applications monitoring data
 * @param {string} containerName - The app or component container name
 * @param {number|undefined} nanoCpus - The limit; a missing or zero one records nothing
 */
function recordCpuLimit(appsMonitored, containerName, nanoCpus) {
  const monitored = appsMonitored[containerName];
  // eslint-disable-next-line no-param-reassign
  if (monitored && nanoCpus) monitored.nanoCpus = nanoCpus;
}

/**
 * Sets a container's CPU limit, and records it for the container's samples.
 * @param {object} appsMonitored - Applications monitoring data
 * @param {string} containerName - The app or component container name
 * @param {number} nanoCpus - The limit
 * @returns {Promise<void>}
 */
async function setCpuLimit(appsMonitored, containerName, nanoCpus) {
  await dockerService.appDockerUpdateCpu(containerName, nanoCpus);
  recordCpuLimit(appsMonitored, containerName, nanoCpus);
}

/**
 * Hold a throttle-exempt container at its full specified cpu instead of deciding on it.
 *
 * Restoring is not optional. A game server lowered before it became exempt (or before this
 * node read the policy) would otherwise stay at 80% forever: the decision below measures load
 * against the reduced allocation, so a saturated server never looks idle enough to be raised.
 * @param {string} containerName - The app or component container name
 * @param {number} specifiedCpu - The cpu the app or component specified
 * @param {object} inspect - The container's docker inspect
 * @param {object} appsMonitored - Applications monitoring data
 * @param {number} decisionAt - The watermark to stamp
 * @returns {Promise<void>}
 */
async function holdExemptAtSpecifiedCpu(containerName, specifiedCpu, inspect, appsMonitored, decisionAt) {
  const nanoCpus = inspect.HostConfig?.NanoCpus;
  const specifiedNanoCpus = Math.round(specifiedCpu * 1e9);
  if (nanoCpus && nanoCpus < specifiedNanoCpus) {
    await setCpuLimit(appsMonitored, containerName, specifiedNanoCpus);
    log.info(`checkApplicationsCpuUSage ${containerName} throttle-exempt, restoring cpu 100.`);
  } else {
    log.info(`checkApplicationsCpuUSage ${containerName} throttle-exempt, skipping CPU throttling`);
  }
  // Guarded for the same reason as the watermark writes in the caller.
  const monitored = appsMonitored[containerName];
  if (monitored) {
    // eslint-disable-next-line no-param-reassign
    monitored.lastCpuDecisionAt = decisionAt;
  }
}

/**
 * Check if applications are throttling CPU and adjust CPU limits
 * @param {object} appsMonitored - Applications monitoring data
 * @param {Function} installedApps - Async function to get installed apps
 * @returns {Promise<void>}
 */
async function checkApplicationsCpuUSage(appsMonitored, installedApps) {
  try {
    // get list of locally installed apps.
    const installedAppsRes = await installedApps();
    if (installedAppsRes.status !== 'success') {
      throw new Error('Failed to get installed Apps');
    }
    // Decrypt enterprise apps (version 8 with encrypted content)
    ({ inPlace: installedAppsRes.data } = await decryptEnterpriseApps(installedAppsRes.data));
    const appsInstalled = installedAppsRes.data;
    let stats;
    // eslint-disable-next-line no-restricted-syntax
    for (const app of appsInstalled) {
      if (app.version <= 3) {
        // Stamped from BEFORE the window was taken, not from after the awaits
        // below. The watermark marks where this decision stopped looking; a
        // sample arriving during the inspect is not in the snapshot, so dating
        // the watermark later would put it behind the next window too and no
        // decision would ever count it.
        const decisionAt = monotonicMs();
        stats = cpuDecisionWindow(appsMonitored[app.name]);
        // eslint-disable-next-line no-await-in-loop
        const inspect = await dockerService.dockerContainerInspect(app.name);
        recordCpuLimit(appsMonitored, app.name, inspect?.HostConfig?.NanoCpus);
        // Skip CPU throttling for containers with CFS burst actively applied.
        // Ground truth comes from the kernel (cpu.max.burst > 0), not from the
        // owner whitelist — so a misconfigured/unsupported node where setCpuBurst
        // failed still gets normal throttling, never "worst of both worlds".
        // eslint-disable-next-line no-await-in-loop
        if (inspect && await cpuBurstHelper.isBurstActive(inspect.State?.Pid)) {
          log.info(`checkApplicationsCpuUSage ${app.name} burst-active, skipping CPU throttling`);
          if (appsMonitored[app.name]) {
            // eslint-disable-next-line no-param-reassign
            appsMonitored[app.name].lastCpuDecisionAt = decisionAt;
          }
          // eslint-disable-next-line no-continue
          continue;
        }
        // Game servers deployed by the games hub are never throttled. See cpuThrottleExemption.
        if (inspect && cpuThrottleExemption.isCpuThrottleExempt(app.name)) {
          // eslint-disable-next-line no-await-in-loop
          await holdExemptAtSpecifiedCpu(app.name, app.cpu, inspect, appsMonitored, decisionAt);
          // eslint-disable-next-line no-continue
          continue;
        }
        if (inspect && stats && stats.length > 4) {
          const nanoCpus = inspect.HostConfig.NanoCpus;
          let cpuThrottlingRuns = 0;
          let cpuThrottling = false;
          const cpuPercentage = nanoCpus / app.cpu / 1e9;
          stats.forEach((stat) => {
            const realCpu = sampleCpuLoad(stat, app.cpu) / cpuPercentage;
            if (realCpu >= 92) {
              cpuThrottlingRuns += 1;
            }
          });
          if (cpuThrottlingRuns >= stats.length * 0.8) {
            // cpu was high on 80% of the checks
            cpuThrottling = true;
          }
          // Guarded like the burst-skip write above it. The entry can be gone by
          // now: the window was snapshotted before two awaits, and an uninstall,
          // a reconciler recreate, or the sampler noticing the container vanish
          // all call stopAppMonitoring in between. Writing to undefined throws to
          // the function-level catch, which abandons the pass - so every app
          // ordered after this one goes un-inspected until the next attempt,
          // fifteen minutes later.
          if (appsMonitored[app.name]) {
            // eslint-disable-next-line no-param-reassign
            appsMonitored[app.name].lastCpuDecisionAt = decisionAt;
          }
          log.info(`checkApplicationsCpuUSage ${app.name} cpu high load: ${cpuThrottling}`);
          log.info(`checkApplicationsCpuUSage ${cpuPercentage}`);
          if (cpuThrottling && app.cpu > 1) {
            if (cpuPercentage === 1) {
              if (app.cpu > 2) {
                // eslint-disable-next-line no-await-in-loop
                await setCpuLimit(appsMonitored, app.name, Math.round(app.cpu * 1e9 * 0.8));
              } else {
                // eslint-disable-next-line no-await-in-loop
                await setCpuLimit(appsMonitored, app.name, Math.round(app.cpu * 1e9 * 0.9));
              }
              log.info(`checkApplicationsCpuUSage ${app.name} lowering cpu.`);
            }
          } else if (cpuPercentage <= 0.8) {
            // eslint-disable-next-line no-await-in-loop
            await setCpuLimit(appsMonitored, app.name, Math.round(app.cpu * 1e9 * 0.85));
            log.info(`checkApplicationsCpuUSage ${app.name} increasing cpu 85.`);
          } else if (cpuPercentage <= 0.85) {
            // eslint-disable-next-line no-await-in-loop
            await setCpuLimit(appsMonitored, app.name, Math.round(app.cpu * 1e9 * 0.9));
            log.info(`checkApplicationsCpuUSage ${app.name} increasing cpu 90.`);
          } else if (cpuPercentage <= 0.9) {
            // eslint-disable-next-line no-await-in-loop
            await setCpuLimit(appsMonitored, app.name, Math.round(app.cpu * 1e9 * 0.95));
            log.info(`checkApplicationsCpuUSage ${app.name} increasing cpu 95.`);
          } else if (cpuPercentage < 1) {
            // eslint-disable-next-line no-await-in-loop
            await setCpuLimit(appsMonitored, app.name, Math.round(app.cpu * 1e9));
            log.info(`checkApplicationsCpuUSage ${app.name} increasing cpu 100.`);
          }
        }
      } else {
        // eslint-disable-next-line no-restricted-syntax
        for (const appComponent of app.compose) {
          const compName = `${appComponent.name}_${app.name}`;
          // As above: the watermark dates the snapshot, not the decision, so a
          // sample landing during the awaits is not lost between the two.
          const decisionAt = monotonicMs();
          stats = cpuDecisionWindow(appsMonitored[compName]);
          // eslint-disable-next-line no-await-in-loop
          const inspect = await dockerService.dockerContainerInspect(compName);
          recordCpuLimit(appsMonitored, compName, inspect?.HostConfig?.NanoCpus);
          // Skip CPU throttling for components with CFS burst actively applied.
          // Per-component check — components of the same app may have different
          // burst state if some failed to apply.
          // eslint-disable-next-line no-await-in-loop
          if (inspect && await cpuBurstHelper.isBurstActive(inspect.State?.Pid)) {
            log.info(`checkApplicationsCpuUSage ${compName} burst-active, skipping CPU throttling`);
            if (appsMonitored[compName]) {
              // eslint-disable-next-line no-param-reassign
              appsMonitored[compName].lastCpuDecisionAt = decisionAt;
            }
            // eslint-disable-next-line no-continue
            continue;
          }
          // Exemption is by APP name: every component of a hub game server is held at spec.
          if (inspect && cpuThrottleExemption.isCpuThrottleExempt(app.name)) {
            // eslint-disable-next-line no-await-in-loop
            await holdExemptAtSpecifiedCpu(compName, appComponent.cpu, inspect, appsMonitored, decisionAt);
            // eslint-disable-next-line no-continue
            continue;
          }
          if (inspect && stats && stats.length > 4) {
            const nanoCpus = inspect.HostConfig.NanoCpus;
            let cpuThrottlingRuns = 0;
            let cpuThrottling = false;
            const cpuPercentage = nanoCpus / appComponent.cpu / 1e9;
            stats.forEach((stat) => {
              const realCpu = sampleCpuLoad(stat, appComponent.cpu) / cpuPercentage;
              if (realCpu >= 92) {
                cpuThrottlingRuns += 1;
              }
            });
            if (cpuThrottlingRuns >= stats.length * 0.8) {
              // cpu was high on 80% of the checks
              cpuThrottling = true;
            }
            // Guarded like the burst-skip write above it - see the v3 path.
            if (appsMonitored[compName]) {
              // eslint-disable-next-line no-param-reassign
              appsMonitored[compName].lastCpuDecisionAt = decisionAt;
            }
            log.info(`checkApplicationsCpuUSage ${appComponent.name}_${app.name} cpu high load: ${cpuThrottling}`);
            log.info(`checkApplicationsCpuUSage ${cpuPercentage}`);
            if (cpuThrottling && appComponent.cpu > 1) {
              if (cpuPercentage === 1) {
                if (appComponent.cpu > 2) {
                  // eslint-disable-next-line no-await-in-loop
                  await setCpuLimit(appsMonitored, compName, Math.round(appComponent.cpu * 1e9 * 0.8));
                } else {
                  // eslint-disable-next-line no-await-in-loop
                  await setCpuLimit(appsMonitored, compName, Math.round(appComponent.cpu * 1e9 * 0.9));
                }
                log.info(`checkApplicationsCpuUSage ${appComponent.name}_${app.name} lowering cpu.`);
              }
            } else if (cpuPercentage <= 0.8) {
              // eslint-disable-next-line no-await-in-loop
              await setCpuLimit(appsMonitored, compName, Math.round(appComponent.cpu * 1e9 * 0.85));
              log.info(`checkApplicationsCpuUSage ${appComponent.name}_${app.name} increasing cpu 85.`);
            } else if (cpuPercentage <= 0.85) {
              // eslint-disable-next-line no-await-in-loop
              await setCpuLimit(appsMonitored, compName, Math.round(appComponent.cpu * 1e9 * 0.9));
              log.info(`checkApplicationsCpuUSage ${appComponent.name}_${app.name} increasing cpu 90.`);
            } else if (cpuPercentage <= 0.9) {
              // eslint-disable-next-line no-await-in-loop
              await setCpuLimit(appsMonitored, compName, Math.round(appComponent.cpu * 1e9 * 0.95));
              log.info(`checkApplicationsCpuUSage ${appComponent.name}_${app.name} increasing cpu 95.`);
            } else if (cpuPercentage < 1) {
              // eslint-disable-next-line no-await-in-loop
              await setCpuLimit(appsMonitored, compName, Math.round(appComponent.cpu * 1e9));
              log.info(`checkApplicationsCpuUSage ${appComponent.name}_${app.name} increasing cpu 100.`);
            }
          }
        }
      }
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * Monitor shared database applications and handle uninstall signals
 * @param {Function} installedApps - Async function to get installed apps
 * @param {Function} removeAppLocally - Async function to remove app locally
 * @returns {Promise<void>}
 */
async function monitorSharedDBApps(installedApps, removeAppLocally) {
  try {
    // get list of all installed apps
    const appsInstalled = await installedApps();
    // Decrypt enterprise apps (version 8 with encrypted content)
    ({ inPlace: appsInstalled.data } = await decryptEnterpriseApps(appsInstalled.data));

    // Each app's removal is sent as the app is found; the pass ends once every
    // removal it sent has.
    const removals = [];
    // eslint-disable-next-line no-restricted-syntax
    for (const installedApp of appsInstalled.data.filter((app) => app.version > 3)) {
      const componentUsingSharedDB = installedApp.compose.find((comp) => comp.repotag.includes('runonflux/shared-db'));
      if (componentUsingSharedDB) {
        log.info(`monitorSharedDBApps: Found app ${installedApp.name} using sharedDB`);
        if (componentUsingSharedDB.ports && componentUsingSharedDB.ports.length > 0) {
          const apiPort = componentUsingSharedDB.ports[componentUsingSharedDB.ports.length - 1]; // it's the last port from the shareddb that is the api port
          // eslint-disable-next-line no-await-in-loop
          const url = `http://localhost:${apiPort}/status`;
          log.info(`monitorSharedDBApps: ${installedApp.name} going to check operator status on url ${url}`);
          // eslint-disable-next-line no-await-in-loop
          const operatorStatus = await serviceHelper.axiosGet(url).catch((error) => log.error(`monitorSharedDBApps: ${installedApp.name} operatorStatus error: ${error}`));
          if (operatorStatus && operatorStatus.data) {
            if (operatorStatus.data.status === 'UNINSTALL') {
              log.info(`monitorSharedDBApps: ${installedApp.name} operatorStatus is UNINSTALL, going to uninstall the app`);
              log.warn(`REMOVAL REASON: Operator uninstall request - ${installedApp.name} operator status set to UNINSTALL (sharedDB monitoring)`);
              removals.push({ name: installedApp.name, removal: removeAppLocally(installedApp.name, null, true, false, true) });
            } else {
              log.info(`monitorSharedDBApps: ${installedApp.name} operatorStatus is ${operatorStatus.data.status}`);
            }
          } else {
            log.info(`monitorSharedDBApps: ${installedApp.name} operatorStatus is not set`);
          }
        }
      }
    }
    const settled = await Promise.allSettled(removals.map(({ removal }) => removal));
    settled.forEach((result, index) => {
      if (result.status === 'rejected') log.error(`monitorSharedDBApps: ${removals[index].name} removal error: ${result.reason}`);
    });
  } catch (error) {
    log.error(`monitorSharedDBApps: ${error}`);
  } finally {
    await serviceHelper.delay(5 * 60 * 1000);
    monitorSharedDBApps(installedApps, removeAppLocally);
  }
}

const STORAGE_CHECK_INTERVAL_MS = 30 * 60 * 1000;
let storageCheckTimer = null;
let storageChecksStopped = false;

/**
 * Check storage space usage of applications and enforce limits, then again every
 * STORAGE_CHECK_INTERVAL_MS until stopStorageSpaceChecks.
 * @param {Function} installedApps - Async function to get installed apps
 * @param {Function} removeAppLocally - Async function to remove app locally
 * @param {Function} softRedeploy - Async function to soft redeploy app (can be null)
 * @param {Array} appsStorageViolations - Array tracking storage violations
 * @returns {Promise<void>}
 */
async function checkStorageSpaceForApps(installedApps, removeAppLocally, softRedeploy, appsStorageViolations) {
  try {
    // get list of locally installed apps.
    const installedAppsRes = await installedApps();
    if (installedAppsRes.status !== 'success') {
      throw new Error('Failed to get installed Apps');
    }
    // Decrypt enterprise apps (version 8 with encrypted content)
    ({ inPlace: installedAppsRes.data } = await decryptEnterpriseApps(installedAppsRes.data));
    const appsInstalled = installedAppsRes.data;
    const dockerSystemDF = await dockerService.dockerGetUsage();
    const allowedMaximum = (config.fluxapps.hddFileSystemMinimum + config.fluxapps.defaultSwap) * 1000 * 1024 * 1024;
    // eslint-disable-next-line no-restricted-syntax
    for (const app of appsInstalled) {
      if (app.version >= 4) {
        let totalSize = 0;
        // eslint-disable-next-line no-restricted-syntax
        for (const component of app.compose) {
          // compose
          const identifier = `${component.name}_${app.name}`;
          const contId = dockerService.getAppDockerNameIdentifier(identifier);
          const contExists = dockerSystemDF.Containers.find((cont) => cont.Names[0] === contId);
          if (contExists) {
            totalSize += contExists.SizeRootFs;
          }
        // eslint-disable-next-line no-param-reassign
        }
        const maxAllowedSize = app.compose.length * allowedMaximum;
        if (totalSize > maxAllowedSize) { // here we allow that one component can take more space than allowed as long as total per entire app is lower than total allowed
          // soft redeploy, todo remove the entire app if multiple violations
          appsStorageViolations.push(app.name);
          const occurancies = appsStorageViolations.filter((appName) => (appName) === app.name).length;
          if (occurancies > 3) { // if more than 3 violations, then remove the app
            log.warn(`Application ${app.name} is using ${totalSize} space which is more than allowed ${maxAllowedSize}. Removing...`);
            log.warn(`REMOVAL REASON: Storage violation - ${app.name} using ${totalSize} bytes (max: ${maxAllowedSize}) - ${occurancies} violations (storage monitoring)`);
            // eslint-disable-next-line no-await-in-loop
            await removeAppLocally(app.name, null, false, true, true).catch((error) => {
              log.error(error);
            });
            const adjArray = appsStorageViolations.filter((appName) => (appName) !== app.name);
            // eslint-disable-next-line no-param-reassign
            appsStorageViolations = adjArray;
          } else {
            log.warn(`Application ${app.name} is using ${totalSize} space which is more than allowed ${maxAllowedSize}. Soft redeploying...`);
            // eslint-disable-next-line no-await-in-loop
            await softRedeploy(app.name, undefined, { wait: false }).catch((error) => {
              log.error(error);
            });
          }
          // eslint-disable-next-line no-await-in-loop
          await serviceHelper.delay(2 * 60 * 1000); // 2 mins
        }
      } else {
        const identifier = app.name;
        // eslint-disable-next-line no-param-reassign
        const contId = dockerService.getAppDockerNameIdentifier(identifier);
        const contExists = dockerSystemDF.Containers.find((cont) => cont.Names[0] === contId);
        if (contExists) {
          if (contExists.SizeRootFs > allowedMaximum) {
            // soft redeploy, todo remove the entire app if multiple violations
            appsStorageViolations.push(app.name);
            const occurancies = appsStorageViolations.filter((appName) => (appName) === app.name).length;
            if (occurancies > 3) { // if more than 3 violations, then remove the app
              log.warn(`Application ${app.name} is using ${contExists.SizeRootFs} space which is more than allowed ${allowedMaximum}. Removing...`);
              log.warn(`REMOVAL REASON: Container storage violation - ${app.name} container using ${contExists.SizeRootFs} bytes (max: ${allowedMaximum}) - ${occurancies} violations (storage monitoring)`);
              // eslint-disable-next-line no-await-in-loop
              await removeAppLocally(app.name, null, false, true, true).catch((error) => {
                log.error(error);
              });
              const adjArray = appsStorageViolations.filter((appName) => (appName) !== app.name);
              // eslint-disable-next-line no-param-reassign
              appsStorageViolations = adjArray;
            } else {
              log.warn(`Application ${app.name} is using ${contExists.SizeRootFs} space which is more than allowed ${allowedMaximum}. Soft redeploying...`);
              // eslint-disable-next-line no-await-in-loop
              await softRedeploy(app.name, undefined, { wait: false }).catch((error) => {
                log.error(error);
              });
            }
            // eslint-disable-next-line no-await-in-loop
            await serviceHelper.delay(2 * 60 * 1000); // 2 mins
          }
        }
      }
    }
  } catch (error) {
    log.error(error);
  }
  if (storageChecksStopped) return;
  storageCheckTimer = setTimeout(() => {
    checkStorageSpaceForApps(installedApps, removeAppLocally, softRedeploy, appsStorageViolations);
  }, STORAGE_CHECK_INTERVAL_MS);
}

/**
 * Stop the storage checks: the next one is cancelled, and a check under way schedules none.
 */
function stopStorageSpaceChecks() {
  storageChecksStopped = true;
  clearTimeout(storageCheckTimer);
  storageCheckTimer = null;
}

module.exports = {
  appTop,
  appLog,
  appLogPolling,
  appInspect,
  appStats,
  appMonitor,
  appMonitorAPI,
  appExec,
  appChanges,
  startAppMonitoring,
  ensureAppMonitoring,
  stopAppMonitoring,
  listAppsImages,
  listAppsImagesApi,
  getAppsDOSState,
  checkApplicationsCpuUSage,
  monitorSharedDBApps,
  checkStorageSpaceForApps,
  stopStorageSpaceChecks,
};
