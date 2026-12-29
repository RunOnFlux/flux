/**
 * What the one-off app instructions a node holds still ask of its copy of an app, and what
 * settles them.
 *
 * A one-off says how new this node's copy must be: what it names has to be newer than the
 * instruction. Each includes those before it, so what satisfies one satisfies every weaker one:
 *
 *   restart, bounce   the process
 *   redeploy          the container
 *   reinstall         the container and its data
 *   remove            the copy itself: this one goes, and the network places another
 *
 * So nothing is owed in an order. A node brings each component to the strongest thing asked of
 * it, once, and every instruction it held by then that asks as much or less is settled, whichever
 * was signed first.
 *
 * Every instruction is for the whole app or for one component. One for the whole app is settled
 * when each of the app's components has settled it.
 */
const RENEWS = Object.freeze({
  restart: 1, bounce: 1, redeploy: 2, reinstall: 3, remove: 4,
});
const ONE_OFFS = Object.freeze(Object.keys(RENEWS));

/**
 * Whether an operation takes the app down for as long as a container takes to replace, which the
 * app's holders take turns at. A restart, a bounce and a remove act at once.
 * @param {string} kind
 * @returns {boolean}
 */
function takesTurn(kind) {
  return RENEWS[kind] === RENEWS.redeploy || RENEWS[kind] === RENEWS.reinstall;
}

/**
 * The components an instruction or an operation is about.
 * @param {string|null} component - null for the whole app
 * @param {Array<string|null>} components - the app's; `[null]` for an app of one
 * @returns {Array<string|null>}
 */
function covered(component, components) {
  return component === null ? components : components.filter((name) => name === component);
}

/**
 * The one-offs a node holds for an app and has not settled.
 * @param {object} held
 * @param {object} held.record - the app's instruction record (appInstructionStore)
 * @param {object} held.done - what this node has settled (appliedInstructions.appliedFor)
 * @param {Array<string|null>} held.components - the app's component names; `[null]` for an app of one
 * @param {number} held.placedAt - when this node took the app, ms
 * @returns {{owed: Array<{component: string|null, kind: string, date: number}>,
 *   moot: Array<{component: string|null, kind: string, date: number, why: string}>}} `moot`: those
 *   that ask nothing of this copy and are not yet recorded as settled
 */
function owedOf({
  record, done, components, placedAt,
}) {
  const settledFor = (name, kind) => (name === null ? done.app : done.components?.[name])?.[kind] ?? 0;
  const parts = [[null, record.app], ...Object.entries(record.components ?? {})];
  const owed = [];
  const moot = [];
  parts.forEach(([component, part]) => ONE_OFFS.filter((kind) => part?.[kind]).forEach((kind) => {
    const { date } = part[kind];
    if (settledFor(component, kind) >= date) return;
    const about = covered(component, components);
    if (date <= placedAt) moot.push({ component, kind, date, why: 'given before this node took the app' });
    else if (!about.length) moot.push({ component, kind, date, why: 'for a component the app does not have' });
    else if (about.some((name) => settledFor(name, kind) < date)) owed.push({ component, kind, date });
  }));
  return { owed, moot };
}

/**
 * What is still asked of one component.
 * @param {string|null} name
 * @param {Array<object>} owed
 * @param {object} done
 * @returns {Array<object>}
 */
function askedOf(name, owed, done) {
  return owed.filter(({ component, kind, date }) => (component === null || component === name)
    && (done.components?.[name]?.[kind] ?? 0) < date);
}

/**
 * One operation for the whole app when every component needs the same, otherwise one for each.
 * @param {Array<{component: string|null, kind: string}>} each
 * @param {Array<string|null>} components
 * @returns {Array<{component: string|null, kind: string}>}
 */
function together(each, components) {
  const same = each.length === components.length && each.every(({ kind }) => kind === each[0].kind);
  return same && each.length ? [{ component: null, kind: each[0].kind }] : each;
}

/**
 * The operations that settle what is owed, each component brought once to the strongest thing
 * asked of it.
 * @param {Array<object>} owed - owedOf's
 * @param {object} done
 * @param {Array<string|null>} components
 * @returns {{remove: boolean, inTurn: Array<{component: string|null, kind: string}>,
 *   atOnce: Array<{component: string|null, kind: string}>}} `atOnce`: the restarts of every
 *   component asked for one, those `inTurn` replaces included; one that is replaced now needs none
 */
function planOf(owed, done, components) {
  if (owed.some(({ kind }) => kind === 'remove')) return { remove: true, inTurn: [], atOnce: [] };
  const inTurn = [];
  const atOnce = [];
  components.forEach((component) => {
    const asked = askedOf(component, owed, done);
    const strongest = asked.reduce((most, each) => (!most || RENEWS[each.kind] > RENEWS[most.kind] ? each : most), null);
    if (strongest && takesTurn(strongest.kind)) inTurn.push({ component, kind: strongest.kind });
    if (asked.some(({ kind }) => !takesTurn(kind))) atOnce.push({ component, kind: 'bounce' });
  });
  return { remove: false, inTurn: together(inTurn, components), atOnce: together(atOnce, components) };
}

/**
 * What an operation settles of what a node holds, as it is recorded: an instruction for the whole
 * app that the operation reached one component of is settled for that component.
 * @param {{component: string|null, kind: string}} operation
 * @param {object} record - the app's instruction record
 * @param {Array<string|null>} components
 * @returns {Array<{component: string|null, kind: string, date: number}>}
 */
function settledBy(operation, record, components) {
  const reached = covered(operation.component, components);
  const whole = operation.component === null || reached.length === components.length;
  return ONE_OFFS.filter((kind) => RENEWS[kind] <= RENEWS[operation.kind]).flatMap((kind) => {
    const forApp = record.app?.[kind];
    const settled = Object.entries(record.components ?? {})
      .filter(([name, part]) => part?.[kind] && (whole || reached.includes(name)))
      .map(([component, part]) => ({ component, kind, date: part[kind].date }));
    if (!forApp) return settled;
    if (whole) return [{ component: null, kind, date: forApp.date }, ...settled];
    return reached.map((component) => ({
      component, kind, date: Math.max(forApp.date, record.components?.[component]?.[kind]?.date ?? 0),
    }));
  });
}

module.exports = {
  ONE_OFFS,
  RENEWS,
  owedOf,
  planOf,
  settledBy,
  takesTurn,
};
