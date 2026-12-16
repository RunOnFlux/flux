// Applies an app's update on this node: from the event that changes the specification in force,
// a group of the app's holders at a time, each group at most a minority of them, so that an app
// whose instances keep a quorum among themselves (a Raft cluster across its holders) keeps it.
//
// Each holder ranks itself among the app's holders by sha256(update hash + address) and is dealt
// into a group by its rank, rank modulo the number of groups: with n holders, groups of at most
// max(1, floor((n - 1) / 2)) (groupsOf). Slots take the groups in turn from the chain timestamp of
// the update's block, which every node reads the same, each slot SLOT_MS_PER_COMPONENT per
// component the update changes: one switch fits in it. A node pulls the new images as soon as it
// knows of the update and switches in its group's first slot after that. A node that is the app's only holder, and every
// holder of an app with a primary/standby component (only its primary serves), switches as soon
// as it is ready. A change that restarts nothing is written at once.
//
// A switch that shrinks a volume in place is down for as long as that takes, past any slot, so the
// holders of an app keep it and every other switch apart by asking each other directly
// (updatePeers, POST /apps/updatestate) before going down:
//
// - Before it asks, a holder records what it is about to do: 'switching', or 'shrinking' for one
//   in place (appsRuntimeState.setUpdateIntent). That record is its answer to a peer that asks;
//   recorded first, two holders deciding at once cannot both miss each other. It is cleared when
//   the holder backs off, or once its containers have started again.
// - A switch, in its group's slot, asks every other holder on its location list. One down shrinking
//   sends it to its group's next slot; one still deciding a shrink is asked once more after
//   ASK_AGAIN_MS, and still shrinking then, the same. A shrink that fails leaves its holder down and
//   answering that it is shrinking until its containers start, so this holds the switch for at most
//   HELD_SLOTS of its slots. A holder that does not answer sends it to its next slot: a holder
//   that has stopped keeps its location row for hours, so this holds the switch for at most
//   HELD_SLOTS of its slots.
// - The slots set the order; what the holders answer keeps the limit. A switch goes only while the
//   holders that answer that they are switching or shrinking, this one counted, are at most a
//   minority (mostDown), so one that overran its slot keeps the next group in its group's next
//   slot. A holder that answers that it is switching for ever, stuck or lying, must not hold the
//   update up for good, so this too holds the switch for at most HELD_SLOTS of its slots.
// - HELD_SLOTS bounds the switch, not each reason: the slots held by holders shrinking, switching
//   and not answering count together, and the count starts again only once the switch goes.
// - A shrink in place starts only in a shrink turn of its own: turns are one slot cycle each from
//   the update's block, each owned by one holder (handbackTurns.turnOwner over the holders'
//   addresses). It goes only if no holder that answers is down, switching or shrinking, and at
//   least one answered that it runs the app with nothing under way; otherwise it clears its record
//   and tries in its next turn. Holders that do not answer hold it for at most HELD_SLOTS of its
//   turns, as they do a switch. It never waits on another holder, so a holder that
//   never becomes ready (cannot pull, never hears of the update) holds nobody up.
// - A holder that is the app's only one asks nobody, and nor does a holder of an app with a
//   primary/standby component: it switches as soon as it is ready, and no answer would stop it.
//
// With exactly two holders, one down shrinking and the other's location list missing it at that
// moment, the other believes itself alone and switches.
//
// Once `appNeighboursFrom` is the network's minimum version (appNeighbours/appTurns), an update
// takes turns instead of asking: the app's holders are in groups that take turns on one clock, a
// holder goes down in its group's turn when its table of the app's holders, passed between app
// neighbours, lets it (appNeighbours/downRules), and only once a neighbour has taken its "down"; a
// shrink in place is announced when the update is ready and goes at its turn's late-start point.
// An app with a primary/standby component, and an app's only holder, switch as soon as ready.
//
// What this module holds is derived: from the installed row, the specification in force and the
// location table, again at every event, so a node that restarts or misses one finds it again.
const crypto = require('crypto');
const config = require('config');
const log = require('../../lib/log');
const dbHelper = require('../dbHelper');
const globalState = require('../utils/globalState');
const fluxEventBus = require('../utils/fluxEventBus');
const daemonServiceMiscRpcs = require('../daemonService/daemonServiceMiscRpcs');
const daemonServiceBlockchainRpcs = require('../daemonService/daemonServiceBlockchainRpcs');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const generalService = require('../generalService');
const upnpd = require('../upnpd');
const dockerService = require('../dockerService');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const handbackTurns = require('../utils/handbackTurns');
const updatePeers = require('./updatePeers');
const { DatabaseRetry } = require('../utils/databaseRetry');
const appTurns = require('../appNeighbours/appTurns');
const neighbourMesh = require('../appNeighbours/neighbourMesh');
const { localAppsInformation, globalAppsInformation, globalAppsLocations } = require('../utils/appConstants');
const {
  MAX_RETRY_BLOCKS, SLOT_MS_PER_COMPONENT, SWITCH_MS_PER_COMPONENT, HELD_SLOTS, mostDown, groupsOf,
} = require('../utils/updateSlots');

// A switch asks a holder still deciding a shrink once more after this.
const ASK_AGAIN_MS = 5000;

/**
 * How long the last pass of a volume's copy may take inside a switch (shrinkCopies): what a slot
 * leaves beside the switch itself.
 * @returns {number} ms
 */
function lastPassBudgetMs() {
  return SLOT_MS_PER_COMPONENT - SWITCH_MS_PER_COMPONENT;
}

// appName -> { hash, height, state: 'preparing'|'copying'|'ready'|'waiting'|'switching', startsAt,
//   readyAt, group, groups, gap, alone, inPlace, retryAt, attempts, failedSwitches, heldSlots };
//   times in ms since the epoch, gap in ms.
const updates = new Map();
// appName -> the timer that switches its update in its slot.
const timers = new Map();
// Updates whose holders could not be asked, the local database not completing what the asking
// needs: each is taken up again once the database may answer.
const unasked = new DatabaseRetry();
// Apps whose evaluation failed, evaluated again at the next block; EVERY_APP when the installed
// apps could not be listed.
const unevaluated = new Set();
const EVERY_APP = Symbol('every app');
// appName -> the evaluation in progress, so one app's evaluations run one after another.
const evaluations = new Map();

function currentHeight() {
  const status = daemonServiceMiscRpcs.isDaemonSynced();
  return status?.data?.height ?? 0;
}

function advancedWorkflows() {
  // eslint-disable-next-line global-require
  return require('./advancedWorkflows');
}

/**
 * This node's place for an update: its group, by its rank among the app's holders, this node
 * included, by sha256(update hash + address), and whether it is the only holder.
 * @param {string} appName
 * @param {string} hash the update's hash
 * @returns {Promise<{group: number, groups: number, alone: boolean}>}
 */
async function placeOf(appName, hash) {
  const own = fluxNetworkHelper.getKnownLocalSocketAddress();
  const database = dbHelper.databaseConnection().db(config.database.appsglobal.database);
  const rows = await dbHelper.findInDatabase(database, globalAppsLocations, { name: appName }, { projection: { _id: 0, ip: 1 } });
  const holders = new Set(rows.map((row) => row.ip).filter(Boolean));
  if (own) holders.add(own);
  const key = (address) => crypto.createHash('sha256').update(`${hash}${address}`).digest('hex');
  const ranked = [...holders].sort((a, b) => key(a).localeCompare(key(b)));
  const rank = Math.max(0, ranked.indexOf(own));
  const groups = groupsOf(ranked.length);
  return {
    group: rank % groups, groups, rank, alone: ranked.length === 1, holders: ranked, own,
  };
}

/**
 * The start of this node's next shrink turn at or after `fromMs`: turns are one slot cycle each
 * from the update's block, each owned by the holder with the lowest hash of the turn and its
 * address. The app's only holder needs no turn.
 * @param {string} appName
 * @param {{hash: string, startsAt: number, gap: number}} update
 * @param {number} fromMs ms since the epoch
 * @returns {Promise<number>} ms since the epoch
 */
async function nextShrinkTurn(appName, update, fromMs) {
  const place = await placeOf(appName, update.hash);
  if (place.alone || !place.own) return fromMs;
  const cycle = update.groups * update.gap;
  let turn = Math.max(0, Math.ceil((fromMs - update.startsAt) / cycle));
  // Each turn is any holder's with equal chance: past this many, this node is not on its own list.
  const last = turn + 64 * place.holders.length;
  while (turn <= last && handbackTurns.turnOwner(place.holders, `${update.hash}:${turn}`) !== place.own) turn += 1;
  return update.startsAt + turn * cycle;
}

/**
 * When an update booked again goes: a shrink in place at its next shrink turn, anything else in
 * its group's next slot.
 * @param {string} appName
 * @param {object} update
 * @param {number} fromMs ms since the epoch
 * @returns {Promise<number>} ms since the epoch
 */
async function nextChance(appName, update, fromMs) {
  if (update.turns) {
    const decision = await appTurns.decide(appName, update.inPlace ? 'shrink' : 'short', update.hash, fromMs);
    if (decision.go) return fromMs;
    if (decision.askAt === null) throw new Error(decision.why);
    return decision.askAt;
  }
  return update.inPlace && !update.gApp ? nextShrinkTurn(appName, update, fromMs) : switchTime(update, fromMs);
}

/**
 * The chain timestamp of a block, in ms.
 * @param {number} height
 * @returns {Promise<number>}
 */
async function blockTimeMs(height) {
  const block = await daemonServiceBlockchainRpcs.getBlock({ params: { hashheight: height, verbosity: 1 } });
  if (block?.status !== 'success' || !Number.isFinite(block.data?.time)) throw new Error(`block ${height} has no time`);
  return block.data.time * 1000;
}

/**
 * When an update may switch: its group's first slot starting at or after `readyAt`, or `readyAt`
 * itself for a node that staggers against nobody.
 * @param {{startsAt: number, group: number, groups: number, gap: number, gApp: boolean, alone: boolean}} update
 * @param {number} readyAt ms since the epoch
 * @returns {number} ms since the epoch
 */
function switchTime({
  startsAt, group, groups, gap, gApp, alone,
}, readyAt) {
  if (gApp || alone) return readyAt;
  const cycle = groups * gap;
  const first = startsAt + group * gap;
  if (readyAt <= first) return first;
  const cycles = Math.ceil((readyAt - first) / cycle);
  return first + cycles * cycle;
}

function cancelTimer(appName) {
  clearTimeout(timers.get(appName));
  timers.delete(appName);
  unasked.cancel(appName);
}

function forget(appName) {
  cancelTimer(appName);
  updates.delete(appName);
}

/**
 * Books an update's switch at `switchAt` and sets the timer that makes it.
 * @param {string} appName
 * @param {object} update
 */
function book(appName, update) {
  cancelTimer(appName);
  updates.set(appName, update);
  const timer = setTimeout(() => {
    timers.delete(appName);
    // eslint-disable-next-line no-use-before-define
    inSlot(appName, update);
  }, Math.max(0, update.switchAt - Date.now()));
  timer.unref?.();
  timers.set(appName, timer);
}

/**
 * A booked update's time has come: it switches only inside its own slot; a timer that fires
 * past the slot, which is another group's, books its group's next. Every change to an app's
 * update cancels its timer, so the update booked is the one in hand.
 * @param {string} appName
 * @param {object} update
 */
function inSlot(appName, update) {
  const now = Date.now();
  const window = update.inPlace && !update.gApp ? update.groups * update.gap : update.gap;
  if (update.turns || update.gApp || update.alone || now < update.switchAt + window) {
    // eslint-disable-next-line no-use-before-define
    goIfClear(appName, update).catch((error) => log.error(`updateRollout - ${appName}: ${error.message}`));
  } else {
    // eslint-disable-next-line no-use-before-define
    bookAgain(appName, update, now);
  }
}

/**
 * Books an update at its next chance after `fromMs`.
 * @param {string} appName
 * @param {object} update
 * @param {number} fromMs ms since the epoch
 * @returns {Promise<void>}
 */
async function bookAgain(appName, update, fromMs) {
  let switchAt;
  try {
    switchAt = await nextChance(appName, update, fromMs);
  } catch (error) {
    log.error(`updateRollout - ${appName}: its next turn cannot be read, asked again at the next block: ${error.message}`);
    // eslint-disable-next-line no-use-before-define
    retryLater(appName, { ...update, attempts: 0 }, currentHeight());
    return;
  }
  if (updates.get(appName)?.hash !== update.hash) return;
  book(appName, { ...update, state: 'ready', switchAt });
}

/**
 * What the answers say of this update going down now (see the head of this file): clear, or
 * held, and whether that hold yields after HELD_SLOTS. A hold that never yields is found before
 * one that does, so a hold that yields leaves no other in the way.
 * @param {object} update
 * @param {Array<object>} answers updatePeers.askHolders
 * @returns {{go: boolean, why: string, yields?: boolean}}
 */
function judgeAnswers(update, answers) {
  if (update.inPlace) {
    if (answers.some((a) => !a.unanswered && (a.down || a.doing))) return { go: false, why: 'another holder is switching or shrinking' };
    if (!answers.some((a) => !a.unanswered)) {
      return { go: false, why: 'no other holder answered that it runs the app', yields: true };
    }
    return { go: true, why: 'clear' };
  }
  if (answers.some((a) => a.doing === 'shrinking')) return { go: false, why: 'another holder is shrinking in place', yields: true };
  const busy = answers.filter((a) => !a.unanswered && (a.down || a.doing)).length;
  if (busy + 1 > mostDown(answers.length + 1)) {
    return { go: false, why: 'as many other holders as may be down at once are switching', yields: true };
  }
  if (answers.some((a) => a.unanswered)) return { go: false, why: 'another holder did not answer', yields: true };
  return { go: true, why: 'clear' };
}

/**
 * The answers' verdict with HELD_SLOTS applied: a hold that yields, on a switch already held
 * for HELD_SLOTS - 1 of its slots, lets it go.
 * @param {object} update
 * @param {Array<object>} answers updatePeers.askHolders
 * @returns {{go: boolean, why: string, yields?: boolean}}
 */
function verdictOf(update, answers) {
  const verdict = judgeAnswers(update, answers);
  if (verdict.yields && (update.heldSlots ?? 0) + 1 >= HELD_SLOTS) {
    return { go: true, why: `${verdict.why}, after ${HELD_SLOTS} slots held` };
  }
  return verdict;
}

/**
 * Switches a booked update now if the app's other holders let it (see the head of this file);
 * otherwise books it at its next chance.
 * @param {string} appName
 * @param {object} update
 */
async function goIfClear(appName, update) {
  if (update.alone || update.gApp) {
    // eslint-disable-next-line no-use-before-define
    await switchNow(appName, update);
    return;
  }
  if (update.turns) {
    // eslint-disable-next-line no-use-before-define
    await goInTurn(appName, update);
    return;
  }
  const doing = update.inPlace ? 'shrinking' : 'switching';
  let answers;
  try {
    await appsRuntimeState.setUpdateIntent(appName, doing);
    answers = await updatePeers.askHolders(appName);
    if (doing === 'switching' && answers.some((a) => a.doing === 'shrinking' && !a.down)) {
      await new Promise((resolve) => { setTimeout(resolve, ASK_AGAIN_MS).unref?.(); });
      answers = await updatePeers.askHolders(appName);
    }
  } catch (error) {
    log.error(`updateRollout - ${appName}: its holders could not be asked: ${error.message}`);
    answers = null;
  }
  if (!answers) {
    await appsRuntimeState.setUpdateIntent(appName, null).catch(() => {});
    if (updates.get(appName)?.hash !== update.hash) return;
    fluxEventBus.publish('update:asked', {
      name: appName, hash: update.hash, doing, go: false, why: 'its holders could not be asked', answers: [], at: Date.now(),
    });
    // Never down without asking: that could take more of the app's holders down than may be.
    // Asked again once the database may answer, in its slot if that is still running, or in
    // its group's next.
    unasked.schedule(appName, () => {
      const current = updates.get(appName);
      if (current?.hash === update.hash) inSlot(appName, current);
    });
    return;
  }
  if (updates.get(appName)?.hash !== update.hash) {
    await appsRuntimeState.setUpdateIntent(appName, null).catch(() => {});
    return;
  }
  const verdict = verdictOf(update, answers);
  fluxEventBus.publish('update:asked', {
    name: appName,
    hash: update.hash,
    doing,
    go: verdict.go,
    why: verdict.why,
    answers: answers.map(({ ip, doing: theirs, down, unanswered }) => ({
      ip, doing: theirs ?? null, down: Boolean(down), unanswered: Boolean(unanswered),
    })),
    at: Date.now(),
  });
  if (verdict.go) {
    // eslint-disable-next-line no-use-before-define
    await switchNow(appName, { ...update, heldSlots: 0 });
    return;
  }
  await appsRuntimeState.setUpdateIntent(appName, null).catch((error) => log.error(`updateRollout - ${appName}: ${error.message}`));
  const next = verdict.yields ? { ...update, heldSlots: (update.heldSlots ?? 0) + 1 } : update;
  await bookAgain(appName, next, Date.now() + 1);
}

/**
 * Switches an update that takes turns if this holder's table lets it go now and a neighbour takes
 * its "down"; otherwise books it at its group's next turn.
 * @param {string} appName
 * @param {object} update
 */
async function goInTurn(appName, update) {
  const op = update.inPlace ? 'shrink' : 'short';
  let decision;
  try {
    decision = await appTurns.decide(appName, op, update.hash);
    if (decision.go && !await appTurns.goingDown(appName, op, update.hash)) decision = { ...decision, go: false, why: 'no neighbour took its down entry' };
  } catch (error) {
    decision = { go: false, why: error.message, askAt: null };
  }
  if (updates.get(appName)?.hash !== update.hash) return;
  fluxEventBus.publish('update:turn', {
    name: appName, hash: update.hash, op, go: decision.go, why: decision.why, at: Date.now(),
  });
  if (decision.go) {
    // eslint-disable-next-line no-use-before-define
    await switchNow(appName, update);
    return;
  }
  if (decision.askAt === null) {
    retryLater(appName, { ...update, attempts: 0 }, currentHeight());
    return;
  }
  book(appName, { ...update, state: 'ready', switchAt: decision.askAt });
}

function retryLater(appName, update, height) {
  const attempts = update.attempts + 1;
  updates.set(appName, {
    ...update, state: 'waiting', attempts, retryAt: height + Math.min(2 ** (attempts - 1), MAX_RETRY_BLOCKS),
  });
}

async function prepare(appName, update) {
  cancelTimer(appName);
  updates.set(appName, { ...update, state: 'preparing' });
  let outcome;
  try {
    // An update is decided against a registry that has the chain's tip, and switched only once
    // the node knows whether it maps its ports through UPnP: the install that brings the app back
    // waits for that, and the app would be down while it did.
    outcome = upnpd.upnpKnown() && await generalService.checkSynced() === true
      ? await advancedWorkflows().applyAppUpdate(appName, { prepareOnly: true })
      : { kind: 'deferred' };
  } catch (error) {
    log.error(`updateRollout - ${appName}: preparing its update failed: ${error.message}`);
    outcome = { kind: 'declined' };
  }
  const height = currentHeight();
  if (updates.get(appName)?.hash !== update.hash) return;
  if (outcome.kind === 'current' || outcome.kind === 'applied') {
    forget(appName);
    fluxEventBus.publish('update:settled', { name: appName, hash: update.hash, kind: outcome.kind });
    return;
  }
  // A volume it shrinks is being copied: prepared again once the copy is ready or gives way.
  if (outcome.kind === 'copying') {
    updates.set(appName, { ...update, state: 'copying' });
    fluxEventBus.publish('update:copying', { name: appName, hash: update.hash });
    return;
  }
  if (outcome.kind === 'ready') {
    let place;
    let startsAt;
    try {
      place = outcome.gApp ? { group: 0, groups: 1, alone: false } : await placeOf(appName, update.hash);
      if (!outcome.gApp && !place.alone && appTurns.inForce() && outcome.inPlace) await appTurns.announceShrink(appName, update.hash);
      startsAt = await blockTimeMs(update.height);
    } catch (error) {
      log.error(`updateRollout - ${appName}: its update's slot is unknown: ${error.message}`);
      outcome = { kind: 'deferred' };
    }
    if (updates.get(appName)?.hash !== update.hash) return;
    if (outcome.kind === 'ready') {
      const ready = {
        ...update,
        state: 'ready',
        startsAt,
        readyAt: Date.now(),
        group: place.group,
        groups: place.groups,
        alone: place.alone,
        gap: SLOT_MS_PER_COMPONENT * Math.max(1, outcome.changed),
        gApp: outcome.gApp,
        inPlace: Boolean(outcome.inPlace),
        turns: !outcome.gApp && !place.alone && appTurns.inForce(),
        attempts: 0,
      };
      try {
        ready.switchAt = await nextChance(appName, ready, ready.readyAt);
      } catch (error) {
        log.error(`updateRollout - ${appName}: its shrink turn is unknown: ${error.message}`);
        ready.switchAt = null;
      }
      if (updates.get(appName)?.hash !== update.hash) return;
      if (ready.switchAt === null) {
        retryLater(appName, { ...update, attempts: 0 }, height);
        return;
      }
      book(appName, ready);
      fluxEventBus.publish('update:ready', {
        name: appName,
        hash: update.hash,
        height: update.height,
        startsAt,
        readyAt: ready.readyAt,
        group: ready.group,
        groups: ready.groups,
        alone: ready.alone,
        gap: ready.gap,
        gApp: ready.gApp,
        inPlace: ready.inPlace,
        switchAt: ready.switchAt,
      });
      return;
    }
  }
  // declined, deferred or busy: asked again, later each time it is declined
  const retry = outcome.kind === 'declined' ? update : { ...update, attempts: 0 };
  retryLater(appName, retry, height);
  fluxEventBus.publish('update:retry', {
    name: appName, hash: update.hash, kind: outcome.kind, height, retryAt: updates.get(appName).retryAt,
  });
}

/**
 * Whether a switch to an update left the app out of date: installed, and at another hash than the
 * update, which is still the one in force. One that cannot be read counts as out of date: asked
 * again, the update is found applied.
 * @param {string} appName
 * @param {string} hash the update's
 * @returns {Promise<boolean>}
 */
async function leftOutOfDate(appName, hash) {
  try {
    // eslint-disable-next-line no-use-before-define
    const { installed, inForce } = await versionsOf(appName);
    return Boolean(installed) && installed.hash !== hash && inForce?.hash === hash && !globalState.departingApps.has(appName);
  } catch (error) {
    log.error(`updateRollout - ${appName}: whether its update was applied cannot be read: ${error.message}`);
    return true;
  }
}

async function switchNow(appName, update) {
  updates.set(appName, { ...update, state: 'switching' });
  fluxEventBus.publish('update:switching', {
    name: appName, hash: update.hash, height: currentHeight(), at: Date.now(),
  });
  let outcome;
  try {
    outcome = await advancedWorkflows().applyAppUpdate(appName);
  } catch (error) {
    log.error(`updateRollout - ${appName}: its update failed: ${error.message}`);
    outcome = { kind: 'declined' };
  }
  // The switch is over, whatever its outcome: the app is back, or was never taken down.
  fluxEventBus.publish('update:switched', {
    name: appName, hash: update.hash, outcome: outcome.kind, at: Date.now(),
  });
  const askAgain = (asked, kind) => {
    const height = currentHeight();
    retryLater(appName, asked, height);
    fluxEventBus.publish('update:retry', {
      name: appName, hash: update.hash, kind, height, retryAt: updates.get(appName).retryAt,
    });
  };
  if (update.turns) {
    await appTurns.backUp(appName).catch((error) => log.error(`updateRollout - ${appName}: its holders were not told it is up: ${error.message}`));
  }
  // A switch that never took the app down leaves nothing for its peers to wait on.
  try {
    if (!(await appsRuntimeState.updateIntent(appName)).down) await appsRuntimeState.setUpdateIntent(appName, null);
  } catch (error) {
    log.error(`updateRollout - ${appName}: what it told its peers it was doing could not be cleared: ${error.message}`);
  }
  // What the app is at is read while the update is still held as switching, so an update that
  // comes meanwhile is left to the evaluation below.
  const failed = outcome.kind !== 'busy' && outcome.kind !== 'deferred' && await leftOutOfDate(appName, update.hash);
  if (updates.get(appName)?.hash !== update.hash) return;
  if (failed) {
    // Each switch takes the app's components down, so each that fails waits longer than the last.
    const failedSwitches = (update.failedSwitches ?? 0) + 1;
    log.warn(`updateRollout - ${appName}: its update was not applied (${failedSwitches} in a row)`);
    askAgain({ ...update, failedSwitches, attempts: failedSwitches - 1 }, 'failed');
  } else if (outcome.kind === 'busy' && !update.gApp && !update.alone) {
    await bookAgain(appName, update, Date.now() + 1);
  } else if (outcome.kind === 'busy' || outcome.kind === 'deferred') {
    // It has no slot to wait for: asked again at the next block, as while preparing.
    askAgain({ ...update, attempts: 0 }, outcome.kind);
  } else {
    updates.delete(appName);
  }
  await settleSwitches();
  // An update that came while this one switched.
  // eslint-disable-next-line no-use-before-define
  await evaluate(appName);
}

/**
 * The version of an app this node has installed and the one in force.
 * @param {string} appName
 * @returns {Promise<{installed: ({hash: string}|null), inForce: ({hash: string, height: number}|null)}>}
 */
async function versionsOf(appName) {
  const db = dbHelper.databaseConnection();
  const installed = await dbHelper.findOneInDatabase(db.db(config.database.appslocal.database), localAppsInformation, { name: appName }, { projection: { _id: 0, hash: 1 } });
  const inForce = await dbHelper.findOneInDatabase(db.db(config.database.appsglobal.database), globalAppsInformation, { name: appName }, { projection: { _id: 0, hash: 1, height: 1 } });
  return { installed, inForce };
}

/**
 * Decides what this node owes an installed app's update: nothing, a write, or a switch in its slot.
 * Called whenever the specification in force or the installed record may have changed.
 * @param {string} appName
 * @returns {Promise<void>}
 */
async function evaluateNow(appName) {
  const { installed, inForce } = await versionsOf(appName);
  const held = updates.get(appName);
  const decided = (decision) => fluxEventBus.count('update:evaluate', appName, decision);
  if (!installed || !inForce || installed.hash === inForce.hash || globalState.departingApps.has(appName)) {
    if (held && held.state !== 'switching') forget(appName);
    decided(globalState.departingApps.has(appName) ? 'departing' : 'current');
    return;
  }
  if (held && held.state === 'switching') {
    decided('switching');
    return;
  }
  if (held && held.hash === inForce.hash) {
    decided('inProgress');
    return;
  }
  decided('prepared');
  await prepare(appName, {
    hash: inForce.hash, height: inForce.height, attempts: 0,
  });
}

function evaluate(appName) {
  const running = (evaluations.get(appName) ?? Promise.resolve())
    .then(() => evaluateNow(appName))
    .catch((error) => {
      log.error(`updateRollout - ${appName}: not evaluated, again at the next block: ${error.message}`);
      unevaluated.add(appName);
      fluxEventBus.count('update:evaluate', appName, 'failed');
    });
  evaluations.set(appName, running);
  running.then(() => {
    if (evaluations.get(appName) === running) evaluations.delete(appName);
  });
  return running;
}

/**
 * Evaluates every installed app.
 * @returns {Promise<void>}
 */
async function evaluateAll() {
  let rows;
  try {
    const database = dbHelper.databaseConnection().db(config.database.appslocal.database);
    rows = await dbHelper.findInDatabase(database, localAppsInformation, {}, { projection: { _id: 0, name: 1 } });
  } catch (error) {
    log.error(`updateRollout - the installed apps could not be listed, again at the next block: ${error.message}`);
    unevaluated.add(EVERY_APP);
    return;
  }
  for (const { name } of rows) {
    // eslint-disable-next-line no-await-in-loop
    await evaluate(name);
  }
}

/**
 * Tells this node's app neighbours, for every installed app, that it is theirs, and catches up on
 * their tables.
 * @returns {Promise<void>}
 */
async function linkAll() {
  let rows;
  try {
    const database = dbHelper.databaseConnection().db(config.database.appslocal.database);
    rows = await dbHelper.findInDatabase(database, localAppsInformation, {}, { projection: { _id: 0, name: 1 } });
  } catch (error) {
    log.error(`updateRollout - the installed apps could not be listed to link their neighbours: ${error.message}`);
    return;
  }
  await Promise.all(rows.map(({ name }) => neighbourMesh.link(name)
    .catch((error) => log.error(`updateRollout - ${name}: its neighbours were not told: ${error.message}`))));
}

/**
 * An install has put an app on this node: its update is evaluated, and, once app neighbours are in
 * force, its neighbours are told this node is theirs.
 * @param {string} appName
 * @returns {Promise<void>}
 */
async function installed(appName) {
  if (appTurns.inForce()) {
    neighbourMesh.link(appName).catch((error) => log.error(`updateRollout - ${appName}: its neighbours were not told: ${error.message}`));
  }
  await evaluate(appName);
}

let announce = () => {};

/**
 * What announces this node's apps once a switch is over. Set once at start.
 * @param {function(): (void|Promise<void>)} callback
 */
function setAnnounce(callback) {
  announce = callback;
}

/**
 * Whether every container of an installed app has been started at least once since it was
 * created: a switch is over for the announcement once they have, whether they still run or not.
 * An app no longer installed has nothing to wait for.
 * @param {string} appName
 * @returns {Promise<boolean>}
 */
async function containersStarted(appName) {
  const database = dbHelper.databaseConnection().db(config.database.appslocal.database);
  const row = await dbHelper.findOneInDatabase(database, localAppsInformation, { name: appName }, { projection: { _id: 0 } });
  if (!row) return true;
  // eslint-disable-next-line global-require
  const appQueryService = require('../appQuery/appQueryService');
  const { readable: [app] } = await appQueryService.decryptEnterpriseApps([row], { formatSpecs: false });
  if (!app) throw new Error('its installed specification cannot be decrypted');
  const names = app.version <= 3 ? [dockerService.getAppDockerNameIdentifier(app.name)]
    : app.compose.map((component) => dockerService.getAppDockerNameIdentifier(`${component.name}_${app.name}`));
  const containers = await dockerService.dockerListContainers(true);
  return names.every((name) => containers.some((container) => (container.Names || []).includes(name) && container.State !== 'created'));
}

/**
 * Ends the announcement of the version held before a switch for every app whose switch is over
 * and whose containers have started; that node then announces the new version.
 * @returns {Promise<void>}
 */
async function settleSwitches() {
  let switching;
  try {
    switching = await appsRuntimeState.switchesInProgress();
  } catch (error) {
    log.error(`updateRollout - the updates switching could not be read, again at the next block: ${error.message}`);
    return;
  }
  let settledAny = false;
  for (const [appName] of switching) {
    if (updates.get(appName)?.state === 'switching' || globalState.heldApps.includes(appName)) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      if (await containersStarted(appName)) {
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.setSwitchingFrom(appName, null);
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.setUpdateIntent(appName, null);
        settledAny = true;
        fluxEventBus.publish('update:switchAnnounced', { name: appName });
      }
    } catch (error) {
      log.error(`updateRollout - ${appName}: whether its switch is over cannot be read, again at the next block: ${error.message}`);
    }
  }
  if (settledAny) await announce();
}

/**
 * A copy of a volume an app's update shrinks became ready, or gave way to a shrink in place: the
 * update is prepared again.
 * @param {string} appName
 */
function copySettled(appName) {
  const held = updates.get(appName);
  if (held?.state !== 'copying') return;
  prepare(appName, held).catch((error) => log.error(`updateRollout - ${appName}: ${error.message}`));
}

/**
 * A block processed at the tip: asks again for each update whose retry is due, and evaluates
 * again each app that could not be.
 * @param {number} height
 */
function onBlock(height) {
  settleSwitches().catch((error) => log.error(`updateRollout - ${error.message}`));
  const again = [...unevaluated];
  unevaluated.clear();
  again.forEach((appName) => (appName === EVERY_APP ? evaluateAll() : evaluate(appName)));
  // Each marks its update before its first wait, so a later block never starts it twice.
  for (const [appName, update] of [...updates]) {
    if (update.state === 'waiting' && height >= update.retryAt) {
      prepare(appName, update).catch((error) => log.error(`updateRollout - ${appName}: ${error.message}`));
    }
  }
}

/**
 * Starts the rollout once boot has decided the apps: clears what a stopped process told its peers
 * it was about to do, then evaluates every installed app.
 * @returns {Promise<void>}
 */
async function start() {
  try {
    await appsRuntimeState.clearIntentsNotSwitching();
  } catch (error) {
    log.error(`updateRollout - the intents a stopped process left could not be cleared: ${error.message}`);
  }
  if (appTurns.inForce()) await linkAll();
  await evaluateAll();
}

module.exports = {
  evaluate,
  installed,
  evaluateAll,
  start,
  onBlock,
  copySettled,
  lastPassBudgetMs,
  setAnnounce,
  settleSwitches,
  switchTime,
  groupsOf,
  mostDown,
  SLOT_MS_PER_COMPONENT,
  // For tests.
  clearForTests: () => {
    [...timers.keys()].forEach(cancelTimer);
    unasked.cancelAll();
    updates.clear();
    unevaluated.clear();
  },
  stateOf: (appName) => updates.get(appName) ?? null,
};
