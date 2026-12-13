import { EventEmitter } from 'node:events';
import { controlFetch } from './control-fetch.js';
import { EventSource } from 'eventsource';
import { getSubnetConfig } from './subnet-config.js';
import { infraDeathError, offInfraDeath, onInfraDeath } from './infra-death.js';
import { dbClient } from './db-client.js';
import { RENAMED_EVENTS, currentName, refuseUnusedRows } from './renamed-events.js';

refuseUnusedRows();

export function nodeClient(nodeNum) {
  // Not constants: a node's address can change, and a client bound to where the
  // node USED to be is a client that cannot see it any more. Every request and the
  // event stream read these, so following a node is a matter of re-pointing them.
  let ip = getSubnetConfig().nodeIp(nodeNum);
  let port = 16127;
  let url = `http://${ip}:${port}`;

  async function get(path) {
    const res = await controlFetch(`${url}${path}`);
    return res.json();
  }

  async function getAuthed(path, zelidauth) {
    const res = await controlFetch(`${url}${path}`, { headers: { zelidauth } });
    return res.json();
  }

  async function post(path, body, headers = {}) {
    const contentType = headers['Content-Type'] ?? 'application/json';
    const res = await controlFetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': contentType, ...headers },
      body: JSON.stringify(body),
    });
    return res.json();
  }

  // The whole response, for endpoints whose answer is not only its body.
  //
  // get/getAuthed/post return parsed JSON because that is what almost every
  // suite wants, but a 202 puts its answer in Location/Operation-Id/Retry-After
  // and a refusal puts its answer in the status code - both invisible through
  // those. The body is parsed when it is JSON and handed back as text when it
  // is not, so a suite asserting on a failure sees what actually came back
  // rather than a parse error standing in for it.
  async function request(method, path, { body = null, headers = {} } = {}) {
    const init = { method, headers: { ...headers } };
    if (body !== null) {
      init.headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await controlFetch(`${url}${path}`, init);
    const text = await res.text();
    let data = text;
    try {
      data = JSON.parse(text);
    } catch {
      // not JSON - keep the text
    }
    return { status: res.status, headers: Object.fromEntries(res.headers), data };
  }

  async function del(path, zelidauth) {
    const res = await controlFetch(`${url}${path}`, {
      method: 'DELETE',
      headers: zelidauth ? { zelidauth } : {},
    });
    return res.json();
  }

  /**
   * Upload files the way a browser does: ONE multipart request carrying all of
   * them, each under its own name.
   *
   * The endpoint takes each file's destination name from its form field name,
   * which is what a browser sends when it appends a File under its own name.
   *
   * The response is not JSON. It is a stream of progress figures with each
   * file's name written into it as that file lands, and a failure envelope
   * written into the same stream - the status line has long gone by the time
   * anything can go wrong. So the body comes back as text and a suite reads
   * what it needs out of it.
   *
   * @param {string} path
   * @param {Record<string, string|Uint8Array>} files - name to contents
   * @param {object} [headers]
   * @returns {Promise<{status: number, body: string}>}
   */
  async function upload(path, files, headers = {}) {
    const form = new FormData();
    for (const [name, contents] of Object.entries(files)) {
      // The third argument is the filename; the first is the field name. The
      // endpoint reads the field name, and a browser makes them the same.
      form.append(name, new Blob([contents]), name);
    }
    // Content-Type is deliberately not set: fetch fills it in with the
    // multipart boundary it generated, and overriding it produces a body no
    // parser can read.
    const res = await controlFetch(`${url}${path}`, { method: 'POST', headers, body: form });
    return { status: res.status, body: await res.text() };
  }

  /**
   * Upload one file with the body arriving in pieces, slowly.
   *
   * The stall check stops an operation that has got nowhere, and it reads how
   * much the volume has consumed - which for an upload only moves once enough
   * bytes have arrived to fill a filesystem block. A client on a slow link
   * sending a small file moves nothing measurable for the whole window, so this
   * is what tells a trickle apart from a wedged container.
   *
   * The body is built by hand rather than by FormData: what is under test is
   * bytes arriving over time, and FormData hands over a body that is already
   * complete.
   *
   * @param {string} path
   * @param {{name: string, contents: string}} file
   * @param {object} headers
   * @param {{pieces?: number, everyMs?: number}} pace
   * @returns {Promise<{status: number, body: string}>}
   */
  async function uploadSlowly(path, file, headers = {}, pace = {}) {
    const { pieces = 10, everyMs = 500 } = pace;
    const boundary = `----fluxharness${Date.now()}`;
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="${file.name}"; filename="${file.name}"\r\n`
      + 'Content-Type: application/octet-stream\r\n\r\n';
    const tail = `\r\n--${boundary}--\r\n`;
    const size = Math.max(1, Math.ceil(file.contents.length / pieces));

    const body = new ReadableStream({
      async start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode(head));
        for (let at = 0; at < file.contents.length; at += size) {
          // eslint-disable-next-line no-await-in-loop, no-promise-executor-return
          await new Promise((resolve) => { setTimeout(resolve, everyMs); });
          controller.enqueue(encoder.encode(file.contents.slice(at, at + size)));
        }
        controller.enqueue(encoder.encode(tail));
        controller.close();
      },
    });

    const res = await controlFetch(`${url}${path}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      body,
      duplex: 'half',
    });
    return { status: res.status, body: await res.text() };
  }

  let eventSource = null;
  let streamGapError = null;
  const eventBuffer = [];
  const emitter = new EventEmitter();
  emitter.on('error', () => {});
  // Listeners that outlive a disconnect: every event this client receives from any
  // stream it opens, and 'stream:open' each time a stream (re)connects - the moment
  // a subscriber learns that events may have been missed.
  const subscribers = new EventEmitter();

  function connectEventStream(timeout = 60000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`SSE connect timeout after ${timeout}ms for ${ip}`));
      }, timeout);

      eventSource = new EventSource(`${url}/flux/eventstream`);

      eventSource.onopen = () => {
        clearTimeout(timer);
        resolve();
        subscribers.emit('stream:open');
      };

      eventSource.onerror = (err) => {
        emitter.emit('error', err);
      };

      // The node fell behind its ring while this client was disconnected, so
      // some events are gone for good. Every parked wait fails here, naming the
      // cause - otherwise each one runs out its own budget waiting for an event
      // that already came and went, and reports as a product bug.
      eventSource.addEventListener('stream:gap', (e) => {
        let dropped = 'an unknown number of';
        try { ({ dropped } = JSON.parse(e.data)); } catch { /* keep the default */ }
        streamGapError = new Error(
          `node ${ip} dropped ${dropped} events while this client was disconnected - `
          + 'any wait for one of them can never be satisfied',
        );
        emitter.emit('streamGap', streamGapError);
      });

      for (const name of [
        'block:processed',
        // the app swap pool covering a need, a chunk it made switched on, and a chunk
        // it no longer needs gone or kept
        'appSwapPool:covered',
        'appSwapPool:chunkOn',
        'appSwapPool:chunkRemoved',
        'appSwapPool:chunkKept',
        // what a backup found of a folder whose sync index holds nothing
        'backup:emptyFolder',
        'masterSlave:started',
        'masterSlave:operatorStartSettled',
        'stream:gap',
        'boot:settled',
        'boot:deadline',
        // boot's deadline passed with the local database not answering or no peer:
        // nothing removed, the apps decided once the app database is current
        'boot:awaitingAppDatabase',
        // an app boot could not confirm this node still holds, held stopped; and the
        // answer once its location record could be read
        'boot:appUnconfirmed',
        'boot:appConfirmed',
        'boot:removalPastDeadline',
        // what an announcement names, and the installed apps it leaves out
        'app:snapshot',
        'daemon:polled',
        'daemon:blockNotifications',
        'daemon:heightMode',
        'daemon:subscriptionsStarted',
        'daemon:resync',
        'daemon:rpcAvailable',
        'daemon:recovered',
        'daemon:unreachable',
        'dos:changed',
        'dosRecurrence:changed',
        'explorer:ready',
        'explorer:appPayment',
        'explorer:bootstrapped',
        'volume:resized',
        'volume:resizeFailed',
        'explorer:bootstrapFailed',
        'app:specApplied',
        'app:paidMessageNotHeld',
        // a block that did not follow the last processed one, and the height the records were restored to
        'explorer:reorganised',
        'explorer:paymentsDropped',
        'firewall:adjusted',
        'firewall:locked',
        'firewall:purged',
        // whether FluxOS gave node the file capability to bind privileged ports
        'privilegedPorts:decided',
        'fluxadm:pass',
        'firewall:containerEgressApplied',
        'firewall:defaultsWritten',
        'fileops:recovered',
        'locations:moved',
        'networkstate:updated',
        'networkstate:deferred',
        'orchestrator:started',
        'orchestrator:stateChanged',
        'app:installed',
        // The other half of the same fact: an attempt that did not install, carrying which
        // of the outcomes it was. Without it a waiter can only time out, or read the
        // wording of the response stream.
        'app:installOutcome',
        // an install, or its port test, waiting for the availability check to stop
        // listening on its port
        'ports:awaitingRelease',
        'image:pullStalled',
        'image:pullDownloading',
        'app:removed',
        'app:rebuilt',
        'app:softRedeployed',
        // a test run: its containers started, its report, and the boot sweep of
        // what runs that did not end left behind
        'testrun:started',
        'testrun:ended',
        'testrun:swept',
        // an update's rollout on this node: prepared and booked into its half's slot, switching,
        // asked again later, or settled with nothing to switch
        'update:ready',
        // a volume an update shrinks copied while its app runs, an update waiting on
        // that copy or on another holder's new version, and a switch announced as over
        'volume:shrinkCopy', 'update:copying', 'update:asked', 'update:switchAnnounced', 'volume:resizeDeferred',
        // an update's holder deciding whether it goes down in its group's turn
        'update:turn', 'apps:instructionTurn',
        'update:switching',
        'update:switched',
        'update:retry',
        'update:settled',
        'app:componentRedeployed',
        'app:specStored',
        'app:running',
        // what this node records of when it took each app it holds
        'app:placementRecorded',
        'app:placementRemoved',
        'app:placementsTidied',
        'app:placementsBackfilled',
        'app:announcementRefused',
        'app:announcing',
        'fileoperation:imageAcquired',
        'fileoperation:imageDiscarded',
        'imageUpdate:checked',
        'imageUpdate:imageUnchanged',
        'imageUpdate:redeployed',
        'imageUpdate:redeployNotStarted',
        'imageUpdate:redeployFailed',
        // The port test's own findings. Not deferrals - the spawner publishes
        // those - but the evidence behind them: which port, and which peers read
        // it. Nothing existing carries that.
        'ports:notOurs',
        'ports:unproven',
        'ports:proven',
        'ports:udpUnreachable',
        'discovery:started',
        'peers:added',
        'peers:accepting',
        'peers:belowThreshold',
        'peers:removed',
        // a frame over gossipMessageMaxBytes, dropped before it is handled
        'peers:frameDropped',
        'peers:thresholdReached',
        // An Arcane link's handshake, by connection: authenticated, or failed and why
        'peers:linkAuthenticated',
        'runtimeKey:certified',
        'peers:linkFailed',
        // A node taken out of service for losing its peer set, and given back.
        // dos:changed alone cannot carry this: it fires for every DOS owner, so
        // a suite asserting on it would pass on the tampering enforcer's verdict
        // just as happily.
        'peerSetStability:dos',
        // an announcement cycle that could not be heard; the apps removed as this
        // node's own location records of them lapsed
        'app:announcementUnheard', 'apps:ownLocationsLapsed',
        // Every gate's edges (utils/asyncGate): opened, closed, closed for its
        // grace (`network`: the network lost), and that grace forgotten.
        ...['confirmed', 'confirmationKnown', 'listedHere', 'heard', 'daemonAnswering', 'clearOfDos',
          'address', 'addressSettled', 'peers', 'network', 'bootHandedOver', 'localDatabase', 'appDatabase',
          'appDatabaseSynced', 'appMessagesWritten',
          // each app-state sync stream held or not (globalState.syncStream)
          'apptempStream', 'apprunningStream', 'appinstallingStream', 'apperrorsStream',
          'sessionrevocationsStream', 'appinstructionsStream']
          .flatMap((gate) => ['back', 'lost', 'lossConfirmed', 'lossForgotten'].map((edge) => `${gate}:${edge}`)),
        // App messages the local database did not write, dropped unwritten.
        'appMessages:dropped',
        'peerSetStability:released',
        // Whether this node's calls to other nodes reach them: proven redirected
        // by two observers answering as other nodes, and clear again once one
        // answers as itself. dos:changed cannot carry it, for the same reason.
        'outboundPath:redirected',
        'outboundPath:clear',
        // The bundle this node holds changed, from whichever rung produced it. What makes
        // it worth a stream rather than a counter is that things DOWNSTREAM of policy are
        // driven by it - the location table is fetched on this, not on a timer - so a suite
        // proving that wiring needs the two facts in order, not just both eventually.
        'policy:bundleChanged',
        // a set sync round with one peer and its outcome (setSync.js)
        'setSync:round',
        // this node announcing its operator; a peer's announcement stored; departed nodes' evicted
        'nodeOperators:announced',
        'nodeOperators:stored',
        'nodeOperators:evicted',
        // The node consulted the published source because its peers could not settle what
        // it holds. Nothing downstream carries that: a source serving nothing produces no
        // bundle change and leaves the held sequence where it was.
        'policy:backstopAsked',
        'policy:backstopAnswered',
        // And the other half of that pair: a verified table actually installed.
        'ipLocation:tableInstalled',
        // The node looked and had nothing to look for - the bundle it holds names no
        // table. A fleet in that posture makes no requests at all, so this is what tells
        // "decided to decline" from "has not got there yet".
        'ipLocation:noStatement',
        // A table the node fetched and would not install, with WHY as a value: every
        // refusal ends at one log line, so the text cannot tell a bad publication from
        // bytes swapped in transit, and those are different events.
        'ipLocation:refused',
        'syncthing:folderErrors',
        'syncthing:eventsResync',
        'syncthing:holderRetained',
        'syncthing:holderExcluded',
        'syncthing:passComplete',
        'syncthing:deviceReconnected',
        'syncthing:ownersByNumber',
        'syncthing:listenerKnown',
        'availability:checked',
        // what an availability pass's test mapping came to: { port, mapped, reason }
        'availability:testMapping',
        // a pass has released its test port: { port }
        'availability:testReleased',
        // Whether startup verified UPnP on the node's router, and whether that router
        // restarts a lease when a mapping is added again: what the node's own mappings
        // are made with follows from the two.
        'upnp:verified',
        'upnp:leaseRenewal',
        // an app removed because flux-upnpd reported its port failing for the removal window
        'upnp:failingAppRemoved',
        'upnp:changed',
        // the set of ports flux-upnpd took (PUT /desired): { ports }
        'upnpd:desiredSent',
        'collision:judged',
        'network:originatorNotListed',
        'gossip:moveRefused',
        'syncthing:namesVisible',
        'syncthing:localChangesReverted',
        'syncthing:localChangesKept',
        'syncthing:localChangesChecked',
        'syncthing:devicesResumed',
        'pm2:killTimeoutRaiseFailed',
        'pm2:killTimeoutUnchanged',
        'pm2:killTimeoutRaiseUnanswered',
        'pm2:killTimeoutRaiseFailedLate',
        'pm2:registrationUnread',
        'checkpoint:held',
        'blockWork:ran',
        'syncthing:folderWritable',
        'syncthing:folderReady',
        'syncthing:folderNotReady',
        'primaryRole:changed',
        // a node that lost its peer set fencing its g: components, and its release
        'fence:applied',
        'fence:released',
        // a generation of an app's g: folders opened, started on, joined, given way
        // for, left and admitted to; a node outside one ready for it, and its own
        // folder emptied
        'generation:opened',
        'generation:started',
        'generation:joined',
        'generation:gaveWay',
        'generation:outside',
        'generation:admitted',
        'copy:ready',
        'copy:reset',
        'primaryRole:standDownGiven',
        'primaryRole:returned',
        // a restore's record that it is replacing a component's data, written or cleared
        'restore:record',
        // a scan asked for since that record was set has finished
        'restore:scanned',
        'shutdown:paused',
        'system:packages-checked',
        'system:apt-command',
        'spawner:blocked',
        'spawner:deferred',
        'spawner:deferralMatured',
        'spawner:installFailed',
        // an update the node cannot take, left undone with the app as it is
        'app:updateDeclined',
        // an update applied in place: the components it added, dropped and replaced
        'app:updated',
        // a pass of the image reaper, and what it removed, kept and left
        'images:reaped',
        // an attempt stopped by lost readiness, a move, or an install of its app from another route
        'spawner:attemptStopped',
        'spawner:networkErrorSkip',
        'spawner:paused',
        'spawner:resumed',
        'placementHold:set',
        'placementHold:cleared',
        'hostStall:appUnloaded',
        'hostStall:appsStopped',
        'network:apprunning',
        // entries of an apprunning message this node refused, by gossip or sync
        'network:appinstalling',
        'network:appinstallingerror',
        'network:appinstallingerrorRefused',
        'network:appremoved',
        'app:operationPreempted',
        'app:operationEnded',
        'app:operationWaiting',
        'network:appmessage',
        'network:appmessageRefused',
        // whether a node took an unpaid app message, and why not
        'appmessage:admission',
        // whether peers on the admission quorum held a message this node proposed
        'appmessage:quorum',
        'network:ipchanged',
        'network:sigterm',
        'shutdown:started',
        'shutdown:drained',
        'ephemeralSync:requested',
        'ephemeralSync:peerComplete',
        'ephemeralSync:allComplete',
        // one stream synced from enough peers
        'ephemeralSync:streamComplete',
        // a session revocation new to this node, recorded from gossip
        'session:revocationRecorded',
        // an app instruction new to this node, from a website, gossip or a sync answer
        'apps:instructionRecorded',
        // an app instruction this node carried out, or found already done; one waiting for its turn
        'apps:instructionApplied',
        'apps:instructionWaiting',
        'sync:refused',
        'ephemeralSync:peerTimedOut',
        'ephemeralSync:peerUnverified',
        'ephemeralSync:peerWriteFailed',
        'ephemeralSync:peerDisconnected',
        'ephemeralSync:budgetSpent',
        'sync:chunkVerified',
        // events of a sync answer over gossipMessageMaxBytes, left out
        'sync:eventsDropped',
        'hashSync:complete',
        'hashSync:bulkFetched',
        'hashSync:failed',
        'hashSync:ephemeralRound',
        'hashSync:backoff',
        'hashRequest:received',
        'hashRequest:responded',
        'message:dispatched',
        'reconciler:actuated',
        'reconciler:desiredChanged',
        // a backup or restore holding a component stopped through the reconciler, or releasing it
        'reconciler:operationHold',
        'app:operatorIntent',
        // a restart another instance's restore asked for, and whether it was made
        'app:restartRequested',
        'reconciler:swept',
        'giveUp:considered',
        'giveUp:safety',
        'giveUp:attempt',
        'giveUp:strandedIndex',
        // the copies a leaving copy counted as staying, and a leaving mark ended
        'giveUp:counted',
        'giveUp:leavingCleared',
        'giveUp:passSkipped',
        'giveUp:passStarted',
        'giveUp:passEnded',
        'giveUp:turn',
        'giveUp:decisionStale',
        // a hand-back on an image this node cannot run, and whether its tag still names that build
        'giveUp:unrunnableImage',
        'residential:decided',
        'residential:staging',
        // a check of the node's CPUs ended, or was skipped: { state, bad, passes, cpus }
        'cpuVerify:checked',
        // spawner:noCandidates USED to be published here and was not subscribed:
        // it fires on every pass of a fleet whose apps are all at their instance
        // count, roughly every 240ms per node, and subscribing shrank the
        // Last-Event-ID replay window from most of a suite to about four minutes.
        // An event nothing could afford to receive is not a telemetry surface, so
        // it is a counter now, and this is the fact it was standing in for: the
        // pass over an app CHANGING - excluded becoming a candidate, or the
        // reverse. That happens rarely, which is what makes it an event.
        'spawner:candidacy',
        ...RENAMED_EVENTS.map((row) => row.name),
      ]) {
        eventSource.addEventListener(name, (e) => {
          const data = JSON.parse(e.data);
          const entry = {
            event: currentName(e.type, data),
            data,
            id: parseInt(e.lastEventId, 10) || 0,
          };
          eventBuffer.push(entry);
          emitter.emit(entry.event, entry);
          subscribers.emit(entry.event, entry);
        });
      }
    });
  }

  /**
   * Follow this node to a new address.
   *
   * The harness reaches a node at a fixed address, so a node that genuinely moves
   * becomes invisible to its own client - every request goes to where it was, and
   * the event stream dies with the address. That makes an address change untestable
   * for the wrong reason: not because the product failed, but because the observer
   * was left behind.
   *
   * The event stream is reconnected, so events emitted between the move and this
   * call are not in the buffer. Callers that need to span the move should take their
   * baseline from what this returns rather than from before it.
   *
   * @param {string} newIp The address the node now answers on.
   * @param {number} [newPort] The api port it answers on, when that moved too.
   * @returns {Promise<number>} The last event id after reconnecting, as a baseline.
   */
  async function followTo(newIp, newPort = port) {
    const wasStreaming = Boolean(eventSource);
    if (wasStreaming) disconnectEventStream();
    ip = newIp;
    port = newPort;
    url = `http://${ip}:${port}`;
    if (wasStreaming) await connectEventStream();
    return getLastEventId();
  }

  function disconnectEventStream() {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    eventBuffer.length = 0;
    streamGapError = null;
    const names = emitter.eventNames().filter((n) => n !== 'error');
    for (const name of names) emitter.removeAllListeners(name);
  }

  function waitForEvent(name, predicate = () => true, timeout = 30000, { afterId = 0 } = {}) {
    // An infra container the node depends on is already gone: the event can never
    // arrive, so fail now instead of spending this wait's whole budget proving it.
    const dead = infraDeathError();
    if (dead) return Promise.reject(dead);
    // Same reasoning: the event may already have been dropped, so waiting for it
    // proves nothing.
    if (streamGapError) return Promise.reject(streamGapError);

    const found = eventBuffer.find((e) => e.event === name && e.id > afterId && predicate(e.data));
    if (found) return Promise.resolve(found);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timeout after ${timeout}ms waiting for event: ${name}`));
      }, timeout);

      function handler(entry) {
        if (entry.id > afterId && predicate(entry.data)) {
          cleanup();
          resolve(entry);
        }
      }

      // Infra died while this wait was parked - fail AT the death, naming it,
      // rather than at the deadline with a timeout that reads like a product bug.
      function onDeath(err) {
        cleanup();
        reject(err);
      }

      function cleanup() {
        clearTimeout(timer);
        emitter.removeListener(name, handler);
        emitter.removeListener('streamGap', onDeath);
        offInfraDeath(onDeath);
      }

      emitter.on(name, handler);
      emitter.on('streamGap', onDeath);
      onInfraDeath(onDeath);
    });
  }

  // Cadence, read on demand rather than streamed - see the rule at the top of
  // ZelBack/src/services/utils/fluxEventBus.js.
  async function getTestCounters() {
    const res = await get('/flux/testcounters');
    return res.status === 'success' ? res.data : {};
  }

  // Pauses a named code path on this node until released - see checkpoint() in
  // fluxEventBus.js. A paused path announces itself as checkpoint:held. The node
  // refuses a name no code path declares, and that refusal throws here.
  async function checkpointControl(body) {
    const res = await post('/flux/testcheckpoints', body);
    if (res.status !== 'success') {
      throw new Error(`checkpoint ${body.action} ${body.name ?? ''} refused: ${res.data?.message ?? JSON.stringify(res)}`);
    }
    return res.data;
  }

  // State as it is at the moment of asking - see the rule at the top of
  // ZelBack/src/services/utils/fluxEventBus.js. Throws rather than answering
  // empty when the node does not serve it: an empty state would satisfy every
  // "holds nothing" assertion for the wrong reason.
  async function getTestState(name) {
    const res = await get(`/flux/teststate/${encodeURIComponent(name)}`);
    if (res?.status !== 'success') {
      throw new Error(`test state ${name} unavailable: ${JSON.stringify(res?.data ?? res)}`);
    }
    return res.data;
  }

  // Times a loop has been observed taking a given decision about a component.
  // Absent counters read as 0, so a caller can difference two reads without
  // caring whether the loop has run yet.
  async function getDecisionCount(counterName, identifier, decision) {
    const counters = await getTestCounters();
    return counters?.[counterName]?.[identifier]?.[decision] || 0;
  }

  function getLastEventId() {
    if (eventBuffer.length === 0) return 0;
    return eventBuffer[eventBuffer.length - 1].id;
  }

  return {
    get ip() { return ip; },
    get port() { return port; },
    get url() { return url; },
    followTo,
    num: nodeNum,
    // The apps this node holds, answered as /apps/installedapps answers, from its
    // own table: the route is cached.
    installedApps: async () => ({ status: 'success', data: await dbClient(nodeNum).localApps() }),
    get,
    getAuthed,
    post,
    del,
    upload,
    uploadSlowly,
    request,
    connectEventStream,
    disconnectEventStream,
    waitForEvent,
    /**
     * @param {string} name An event this client subscribes to, or 'stream:open'.
     * @param {(entry?: {event: string, data: object, id: number}) => void} listener
     * @returns {() => void} Removes the listener.
     */
    subscribe(name, listener) {
      subscribers.on(name, listener);
      return () => subscribers.removeListener(name, listener);
    },
    getTestCounters,
    getTestState,
    getDecisionCount,
    holdCheckpoint: (name, key) => checkpointControl({ name, key, action: 'hold' }),
    releaseCheckpoint: (name, key) => checkpointControl({ name, key, action: 'release' }),
    releaseAllCheckpoints: () => checkpointControl({ action: 'releaseAll' }),
    // An app message this node drops on arrival, as one that never reached it, until released.
    withholdMessage: (hash) => checkpointControl({ key: hash, action: 'withholdMessage' }),
    releaseMessage: (hash) => checkpointControl({ key: hash, action: 'releaseMessage' }),
    getLastEventId,
    getEventBuffer: () => [...eventBuffer],
    getVersion: () => get('/flux/version'),
    getPeers: () => get('/flux/connectedpeers'),
    // The paths of the messages this node received most recently.
    getNetworkPaths: (zelidauth) => getAuthed('/flux/networkpaths', zelidauth),
    // Has this node create a broadcast. The route reads the raw body, so the frame is text.
    broadcastMessage: (data, zelidauth) => request('POST', '/flux/broadcastmessage', {
      body: data, headers: { zelidauth, 'Content-Type': 'text/plain' },
    }),
    getIncomingPeers: () => get('/flux/incomingconnections'),
    getNodeStatus: () => get('/daemon/getzelnodestatus'),
    getBlockchainInfo: () => get('/daemon/getblockchaininfo'),
    getExplorerHeight: () => get('/explorer/scannedheight'),
    isExplorerSynced: () => get('/explorer/issynced'),
    getFluxInfo: () => get('/flux/info'),
    // Whether the node is fit to serve, as FluxBench asks it.
    getHealth: () => get('/flux/health'),
    // What /flux/dosstate answers, read now rather than from the route's cache.
    getDOSState: async () => ({ status: 'success', data: await getTestState('dos') }),
    // The node list as this node holds it now, each entry as the daemon lists it.
    getNodeList: async () => (await getTestState('networkState')).nodes ?? [],
    setDOSState: (dosState, dosMessage, zelidauth) =>
      post('/flux/dosstate', { dosState, dosMessage }, { zelidauth }),
    getAppLocations: (name) => get(`/apps/location/${name}`),
    // The folders this node tells peers it holds writable: { ready, folders }.
    getPromotedFolders: () => get('/apps/promotedfolders'),
    getPermanentMessages: () => get('/apps/permanentmessages'),
    getTempMessages: (hash) => get(`/apps/temporarymessages/${hash}`),
    getAppSpecs: (name) => get(`/apps/appspecifications/${name}`),
    // Rebuilds the global app list from this node's message log (node operator or Flux team).
    reindexGlobalApps: (zelidauth) => getAuthed('/apps/reindexglobalappsinformation', zelidauth),
    reconstructHashes: (zelidauth) => getAuthed('/apps/reconstructhashes', zelidauth),
    getInstalledApps: () => get('/apps/installedapps'),
    getRunningApps: () => get('/apps/runningapps'),
    getLoginPhrase: () => get('/id/loginphrase'),
    verifyLogin: (body) => post('/id/verifylogin', body, { 'Content-Type': 'text/plain' }),
    // Trigger a real local install on THIS node. The endpoint streams install
    // progress as concatenated JSON chunks (not a single JSON doc), so drain the
    // body as text; resolves when the install stream ends. Confirm completion via
    // the app:installed event (waitForAppInstalled).
    installAppLocally: async (appname, zelidauth) => {
      const res = await controlFetch(`${url}/apps/installapplocally/${appname}`, { headers: { zelidauth } });
      return res.text();
    },
    // Test an app on THIS node in a test run: its containers run outside the app
    // machinery and are removed, and nothing is installed. By name, or by the hash
    // of a temporary message for an app not yet paid for. Streams its status, so
    // drained as text.
    testAppInstall: async (appname, zelidauth) => {
      const res = await controlFetch(`${url}/apps/testappinstall/${appname}`, { headers: { zelidauth } });
      return res.text();
    },
    // Remove an app from THIS node only. The third path segment is `global`, and
    // true would remove the app from every node holding it, so it is always false
    // here. Streams progress, so drained as text.
    removeAppLocally: async (appname, zelidauth, { force = true } = {}) => {
      const res = await controlFetch(`${url}/apps/appremove/${appname}/${force}/false`, { headers: { zelidauth } });
      return res.text();
    },
    // An owner's start, stop or restart of an app on THIS node - `action` is appstart,
    // appstop or apprestart - answered as { status, headers, data }.
    appControl: (action, appname, zelidauth) => request('GET', `/apps/${action}/${appname}`, { headers: { zelidauth } }),
    // Redeploy the WHOLE app on this node, at the specification it has installed.
    // Body is drained as text for the same reason as redeployComponent, and ends
    // when the redeploy does. force=true is the hard redeploy, which destroys the
    // app's data on this node.
    redeployApp: async (appname, zelidauth, { force = false } = {}) => {
      const res = await controlFetch(
        `${url}/apps/redeploy/${appname}/${force}/false`,
        { headers: { zelidauth } },
      );
      return res.text();
    },
    // Redeploy ONE component in place. Streams progress then appends a final
    // status, so the body is concatenated JSON chunks and not a single doc -
    // drained as text, like installapplocally. force=true is the HARD redeploy,
    // which rebuilds the component's volume and destroys its data on this node.
    // Resolves when the stream ends; confirm via app:componentRedeployed.
    redeployComponent: async (appname, component, zelidauth, { force = false } = {}) => {
      const res = await controlFetch(
        `${url}/apps/redeploycomponent/${appname}/${component}/${force}`,
        { headers: { zelidauth } },
      );
      return res.text();
    },
    // Backup/restore drive the whole-app lease (B1). The endpoints stream chunked
    // progress and the returned promise resolves when the task FINISHES - so a
    // suite holds the lease window by simply not awaiting yet.
    // `force` is API-only by design: the UI cannot send it, which is the right
    // shape for an override that archives a copy known to be incomplete.
    appendBackupTask: async (appname, components, zelidauth, { force = false } = {}) => {
      const body = { appname, backup: components.map((component) => ({ component, backup: true })) };
      if (force) body.force = true;
      const res = await controlFetch(`${url}/apps/appendbackuptask`, {
        method: 'POST',
        headers: { zelidauth, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return res.text();
    },
    appendRestoreTask: async (appname, restore, type, zelidauth, { force = false } = {}) => {
      const res = await controlFetch(`${url}/apps/appendrestoretask`, {
        method: 'POST',
        headers: { zelidauth, 'Content-Type': 'application/json' },
        // force is API-only by design - the UI cannot send it - so a suite is the
        // only place its behaviour can be exercised at all.
        body: JSON.stringify({ appname, restore, type, ...(force ? { force: true } : {}) }),
      });
      return res.text();
    },
  };
}

export function allNodes(count = 16) {
  return Array.from({ length: count }, (_, i) => nodeClient(i + 1));
}
