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
// from one that died (both can exit 137). All restart decisions (restart policy,
// exit code, backoff, operator-stop, in-progress operations) live in
// appReconciler. On stream reconnect every component is swept, to catch
// containers orphaned while the stream was down (e.g. a dockerd restart
// underneath a running FluxOS); a stop missed meanwhile is judged as a death.

let eventStream = null;
let stopped = false;
let subscribing = false; // a subscribe is mid-await (its stream not yet assigned)
let resubscribeTimer = null; // exactly one pending resubscribe, however many signals fired
let lineBuf = '';
// Set when the stream is lost, cleared by the subscribe that restores it.
let streamLost = false;

// Docker announces nothing when it comes back, so the subscribe is retried, at
// a delay doubling from the first to the last of these and reset by a subscribe
// that succeeds.
const RESUBSCRIBE_FIRST_DELAY_MS = 1000;
const RESUBSCRIBE_MAX_DELAY_MS = 5000;
let resubscribeDelayMs = RESUBSCRIBE_FIRST_DELAY_MS;

// Every way a stream can die ('error', 'end', a raw 'close', or a failed
// subscribe) funnels here, and the timer guard collapses them: one outage
// produces exactly one new stream. Unguarded, error+end firing together
// doubled the stream - and every die event was then handled twice.
function scheduleResubscribe(reason) {
  if (stopped || resubscribeTimer || eventStream) return;
  streamLost = true;
  appReconciler.dockerUnwatched();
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

function handleContainerEvent(event) {
  return event.Action === 'stop' ? handleContainerStop(event) : handleContainerDie(event);
}

async function subscribe() {
  if (eventStream || subscribing) return;
  subscribing = true;
  lineBuf = '';

  try {
    const stream = await dockerService.dockerGetEvents({
      filters: { type: ['container'], event: ['die', 'stop'] },
    });
    eventStream = stream;

    // handlers are scoped to THIS stream: a late signal from an already
    // replaced stream must not retire its healthy successor
    const onGone = (reason) => {
      if (eventStream === stream) eventStream = null;
      scheduleResubscribe(reason);
    };

    stream.on('data', (buf) => {
      if (stopped || eventStream !== stream) return;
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

    log.info('containerEventsConsumer - listening for container die and stop events');
    resubscribeDelayMs = RESUBSCRIBE_FIRST_DELAY_MS;

    if (streamLost) {
      streamLost = false;
      // The Docker behind a restored stream has restarted, which is the only point
      // at which it takes up a user namespace setting. A Docker that now remaps
      // puts the node out of service, and the reconciler stays held.
      const info = await dockerService.dockerInfo().catch(() => null);
      if (fluxNetworkHelper.checkDockerUserNamespace(info?.SecurityOptions ?? null)) {
        appReconciler.dockerWatchedAgain();
        // the stream missed every die event while it was down
        if (globalState.bootContainerStateSettled) {
          log.info('containerEventsConsumer - stream reconnected, reconciling all components');
          appReconciler.enqueueAll('reconnect').catch((err) => {
            log.error(`containerEventsConsumer - reconnect reconcile failed: ${err.message}`);
          });
        }
      }
    }
  } catch (err) {
    log.error(`containerEventsConsumer - failed to subscribe to docker events: ${err.message}`);
    scheduleResubscribe('subscribe failed');
  } finally {
    subscribing = false;
  }
}

async function start() {
  stopped = false;
  streamLost = false;
  resubscribeDelayMs = RESUBSCRIBE_FIRST_DELAY_MS;
  await subscribe();
}

function stop() {
  stopped = true;
  if (resubscribeTimer) {
    clearTimeout(resubscribeTimer);
    resubscribeTimer = null;
  }
  if (eventStream) {
    eventStream.destroy();
    eventStream = null;
  }
}

module.exports = {
  start,
  stop,
  // exposed for tests
  handleContainerDie,
  handleContainerStop,
  handleContainerEvent,
};
