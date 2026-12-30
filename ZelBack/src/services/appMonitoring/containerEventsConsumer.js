const log = require('../../lib/log');
const dockerService = require('../dockerService');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const globalState = require('../utils/globalState');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const appReconciler = require('./appReconciler');
const fluxEventBus = require('../utils/fluxEventBus');

// Consumes Docker's container events for the reconciler. A 'die' becomes "this
// component needs reconciling"; a 'stop' records that something asked Docker to
// stop the container, which is how the reconciler tells a run that was stopped
// from one that died (both can exit 137). A network 'disconnect' of a container
// that is still running is one that has lost a network while it runs, which the
// reconciler connects again. All restart decisions (restart policy,
// exit code, backoff, operator-stop, in-progress operations) live in
// appReconciler. Once a new stream's Docker is checked every component is swept, to
// catch containers orphaned while there was no stream (e.g. a dockerd restart
// underneath a running FluxOS); a stop missed meanwhile is judged as a death.

// The connection to Docker: { stream, checked }, or null while there is none. The stream
// is a local socket that drops only when Docker stops, so a live one is one Docker
// process, and `checked` is what is known of that process: an answer that arrives after
// its connection is lost is written to a connection nothing reads.
let connection = null;
let stopped = false;
let subscribing = false; // a subscribe is mid-await (its stream not yet assigned)
let resubscribeTimer = null; // exactly one pending resubscribe, however many signals fired
let lineBuf = '';

// Docker announces nothing when it comes back, so the subscribe is retried, at
// a delay doubling from the first to the last of these and reset once a Docker
// has been checked.
const RESUBSCRIBE_FIRST_DELAY_MS = 1000;
const RESUBSCRIBE_MAX_DELAY_MS = 5000;
let resubscribeDelayMs = RESUBSCRIBE_FIRST_DELAY_MS;

// The reconciler acts only under the Docker connected now, and only once it is checked.
function updateDockerChecked(reason) {
  if (connection?.checked) globalState.dockerChecked.open(reason);
  else globalState.dockerChecked.close(reason);
}

// Every way a connection can end (its stream's 'error', 'end' or raw 'close', a failed
// subscribe, a check Docker did not answer) funnels here: one ending produces exactly
// one resubscribe, however many signals tell of it.
function scheduleResubscribe(reason) {
  if (stopped || resubscribeTimer || connection) return;
  const delayMs = resubscribeDelayMs;
  resubscribeDelayMs = Math.min(delayMs * 2, RESUBSCRIBE_MAX_DELAY_MS);
  log.warn(`containerEventsConsumer - event stream ${reason}; resubscribing in ${delayMs / 1000}s`);
  resubscribeTimer = setTimeout(async () => {
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.DOCKER_EVENTS_BEFORE_RESUBSCRIBE, 'docker');
    resubscribeTimer = null;
    // eslint-disable-next-line no-use-before-define
    subscribe();
  }, delayMs);
}

function isFluxContainer(name) {
  return name.startsWith('flux') || name.startsWith('zel');
}

async function handleContainerDie(event) {
  const containerName = event.Actor?.Attributes?.name;
  if (!containerName || !isFluxContainer(containerName)) return;

  // A deliberate FluxOS stop (appDockerStop/Kill/Restart) marks the container in
  // stoppingContainers for the duration of the operation; its die needs no
  // reconcile - the operation already recorded the desired state before acting.
  // Skip to avoid churn. Best-effort only: the flag is cleared by the operation
  // itself when it settles (never by this event), so a die that arrives after
  // the operation resolved simply falls through to a desired-state no-op.
  if (globalState.stoppingContainers.has(containerName)) {
    fluxEventBus.count('containerEvents:die', containerName, 'skippedStopping');
    return;
  }

  const exitCode = parseInt(event.Actor?.Attributes?.exitCode, 10);

  // Pass the raw docker name; recordExit and enqueue both canonicalise to the bare
  // component id (single strip, one place), exactly like every other enqueue caller.
  // best-effort diagnostics; the reconciler reads the authoritative exit code
  // from Docker, so a failure here (e.g. DB not ready during boot) is harmless
  await appsRuntimeState.recordExit(containerName, Number.isNaN(exitCode) ? null : exitCode);
  appReconciler.enqueue(containerName);
}

// Docker's own time for the request, so the reconciler compares it with the
// container's StartedAt on one clock.
async function handleContainerStop(event) {
  const containerName = event.Actor?.Attributes?.name;
  if (!containerName || !isFluxContainer(containerName)) return;
  const atMs = event.timeNano ? Math.floor(Number(event.timeNano) / 1e6) : Number(event.time) * 1000;
  if (!Number.isFinite(atMs) || atMs <= 0) return;
  await appsRuntimeState.recordStopRequested(containerName, atMs);
}

// A disconnect names the container by docker's id. A stop or a removal
// disconnects too, and its container is no longer running by then.
async function handleNetworkDisconnect(event) {
  const containerId = event.Actor?.Attributes?.container;
  if (!containerId) return;
  let info;
  try {
    info = await dockerService.dockerContainerInspect(containerId);
  } catch (error) {
    return;
  }
  const containerName = (info.Name ?? '').replace(/^\//, '');
  if (!isFluxContainer(containerName) || !info.State?.Running) return;
  appReconciler.enqueue(containerName);
}

function handleContainerEvent(event) {
  if (event.Type === 'network') return handleNetworkDisconnect(event);
  return event.Action === 'stop' ? handleContainerStop(event) : handleContainerDie(event);
}

// Ends a connection. A signal from one already ended ends nothing else.
function lose(own, reason) {
  if (connection !== own) return;
  connection = null;
  updateDockerChecked(reason);
  scheduleResubscribe(reason);
}

/**
 * Checks the Docker behind a new connection for what the node's apps need of it, then
 * has every component passed: the reconciler acted on none while there was no checked
 * Docker, and no die event was heard while there was no stream. Docker takes up its
 * user namespace setting only when it starts, so once per connection is enough. A
 * Docker that does not answer ends the connection, and the next is checked in turn.
 * @param {{stream: object, checked: boolean}} own
 * @returns {Promise<void>}
 */
async function checkDocker(own) {
  const info = await dockerService.dockerInfo().catch((err) => {
    log.error(`containerEventsConsumer - Docker did not answer its check: ${err.message}`);
    return null;
  });
  if (!info) {
    lose(own, 'not checked');
    own.stream.destroy();
    return;
  }
  own.checked = true;
  if (stopped || connection !== own) return;
  // Holds the node out of service under a Docker that remaps, before a pass may act.
  fluxNetworkHelper.checkDockerUserNamespace(info.SecurityOptions ?? []);
  resubscribeDelayMs = RESUBSCRIBE_FIRST_DELAY_MS;
  updateDockerChecked('checked');
  if (!globalState.bootContainerStateSettled) return;
  log.info('containerEventsConsumer - Docker connected and checked, reconciling all components');
  appReconciler.enqueueAll('reconnect').catch((err) => {
    log.error(`containerEventsConsumer - reconnect reconcile failed: ${err.message}`);
  });
}

async function subscribe() {
  if (connection || subscribing) return;
  subscribing = true;
  lineBuf = '';
  let own = null;

  try {
    const stream = await dockerService.dockerGetEvents({
      filters: { type: ['container', 'network'], event: ['die', 'stop', 'disconnect'] },
    });
    own = { stream, checked: false };
    connection = own;

    const onGone = (reason) => lose(own, reason);

    stream.on('data', (buf) => {
      if (stopped || connection !== own) return;
      lineBuf += buf.toString();
      const lines = lineBuf.split('\n');
      lineBuf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const event = JSON.parse(line);
          handleContainerEvent(event).catch((err) => {
            log.error(`containerEventsConsumer - event handler error: ${err.message}`);
          });
        } catch (parseErr) {
          log.error(`containerEventsConsumer - failed to parse docker event: ${parseErr.message}`);
        }
      }
    });

    stream.on('error', (err) => {
      log.error(`containerEventsConsumer - event stream error: ${err.message}`);
      onGone('errored');
    });
    stream.on('end', () => onGone('ended'));
    // a raw socket teardown can emit 'close' without 'error' or 'end'
    stream.on('close', () => onGone('closed'));

    log.info('containerEventsConsumer - listening for container die and stop events and network disconnects');
  } catch (err) {
    log.error(`containerEventsConsumer - failed to subscribe to docker events: ${err.message}`);
    scheduleResubscribe('subscribe failed');
  } finally {
    subscribing = false;
  }
  // After the subscribe has ended: a connection lost while it is checked is
  // subscribed again without waiting for the check.
  if (own) await checkDocker(own);
}

async function start() {
  stopped = false;
  resubscribeDelayMs = RESUBSCRIBE_FIRST_DELAY_MS;
  await subscribe();
}

function stop() {
  stopped = true;
  if (resubscribeTimer) {
    clearTimeout(resubscribeTimer);
    resubscribeTimer = null;
  }
  if (connection) {
    const { stream } = connection;
    connection = null;
    updateDockerChecked('stopped');
    stream.destroy();
  }
}

module.exports = {
  start,
  stop,
  // exposed for tests
  handleContainerDie,
  handleContainerStop,
  handleNetworkDisconnect,
  handleContainerEvent,
};
