const { expect } = require('chai');
const {
  ONE_OFFS, RENEWS, owedOf, planOf, settledBy, takesTurn,
} = require('../../ZelBack/src/services/appInstructions/owedInstructions');

const PLACED = 1000;
const COMPONENT_KINDS = ONE_OFFS.filter((kind) => kind !== 'remove');

/**
 * This node's copy of an app: for each component, when its process, its container and its data
 * were last new, and how often it went down.
 */
class Copy {
  constructor(components) {
    this.components = components;
    this.gone = false;
    this.at = 1_000_000;
    this.newSince = new Map(components.map((name) => [name, [PLACED, PLACED, PLACED]]));
    this.downs = new Map(components.map((name) => [name, 0]));
  }

  run({ component, kind }) {
    this.at += 1;
    if (this.gone) throw new Error(`${kind} on a copy that is gone`);
    (component === null ? this.components : [component]).forEach((name) => {
      this.downs.set(name, this.downs.get(name) + 1);
      for (let i = 0; i < Math.min(RENEWS[kind], 3); i += 1) this.newSince.get(name)[i] = this.at;
    });
    if (kind === 'remove') this.gone = true;
  }

  satisfies({ component, kind, date }) {
    if (this.gone) return true;
    if (kind === 'remove') return false;
    const about = component === null ? this.components : this.components.filter((name) => name === component);
    return about.every((name) => this.newSince.get(name)[RENEWS[kind] - 1] > date);
  }
}

function recordOf(entries) {
  const record = { app: {}, components: {} };
  entries.forEach(({ component, kind, date }) => {
    if (component === null) record.app[kind] = { date };
    else (record.components[component] ??= {})[kind] = { date };
  });
  return record;
}

/** The node: what it has settled, and its passes as instructionApplier makes them. */
class Node {
  constructor(components, entries) {
    this.components = components;
    this.record = recordOf(entries);
    this.done = { app: {}, components: {} };
    this.copy = new Copy(components);
  }

  get held() {
    return owedOf({
      record: this.record, done: this.done, components: this.components, placedAt: PLACED,
    });
  }

  settle(operation) {
    settledBy(operation, this.record, this.components).forEach(({ component, kind, date }) => {
      const part = component === null ? this.done.app : (this.done.components[component] ??= {});
      part[kind] = Math.max(part[kind] ?? 0, date);
    });
  }

  run(operation) {
    this.copy.run(operation);
    this.settle(operation);
  }

  pass({ turn, fails = () => false }) {
    const plan = planOf(this.held.owed, this.done, this.components);
    if (plan.remove) {
      this.run({ component: null, kind: 'remove' });
      return;
    }
    if (turn) plan.inTurn.filter((operation) => !fails(operation)).forEach((operation) => this.run(operation));
    planOf(this.held.owed, this.done, this.components).atOnce.forEach((operation) => this.run(operation));
  }
}

/** Every set of one-offs an app of these components can have, each kind at most once in each part. */
function* everySet(components) {
  const slots = [
    ...ONE_OFFS.map((kind) => ({ component: null, kind })),
    ...components.filter((name) => name !== null).flatMap((component) => COMPONENT_KINDS.map((kind) => ({ component, kind }))),
  ];
  for (let set = 1; set < 2 ** slots.length; set += 1) yield slots.filter((slot, i) => Math.floor(set / 2 ** i) % 2);
}

/** Dates after the placement: signed in the order given, in the reverse, and in a mixed one. */
const SIGNED = [
  (entries) => entries.map((entry, i) => ({ ...entry, date: PLACED + 1 + i })),
  (entries) => entries.map((entry, i) => ({ ...entry, date: PLACED + entries.length - i })),
  (entries) => entries.map((entry, i) => ({ ...entry, date: PLACED + 1 + ((i * 7) % 13) * 20 + i })),
];

const APPS = { 'one component': [null], 'two components': ['web', 'db'] };

describe('owedInstructions', () => {
  Object.entries(APPS).forEach(([app, components]) => describe(`every set of one-offs, on an app of ${app}`, () => {
    // Runs `check` for every set in every signing order; the first that fails is named.
    function forEverySet(check) {
      let sets = 0;
      // eslint-disable-next-line no-restricted-syntax
      for (const slots of everySet(components)) {
        SIGNED.forEach((signed) => {
          const entries = signed(slots);
          const problem = check(entries, new Node(components, entries));
          if (problem) throw new Error(`${problem}: ${entries.map(({ component, kind, date }) => `${component ?? 'app'} ${kind}@${date}`).join(', ')}`);
          sets += 1;
        });
      }
      expect(sets, 'fixture: no set was tried').to.be.above(50);
    }

    it('satisfies every one, taking each component down once, when the turn is open', () => {
      forEverySet((entries, node) => {
        node.pass({ turn: true });
        if (!entries.every((entry) => node.copy.satisfies(entry))) return 'one was not satisfied';
        if ([...node.copy.downs.values()].some((downs) => downs > 1)) return 'a component went down twice';
        return !node.copy.gone && node.held.owed.length ? 'one is still owed' : null;
      });
    });

    it('restarts, bounces and removes at once while the turn is closed, and owes what waits for it', () => {
      forEverySet((entries, node) => {
        node.pass({ turn: false });
        const waits = entries.filter(({ kind }) => takesTurn(kind));
        if (!entries.filter(({ kind }) => !takesTurn(kind)).every((entry) => node.copy.satisfies(entry))) return 'one that acts at once waited';
        if (node.copy.gone) return null;
        if (node.held.owed.length !== waits.length) return 'what is owed is not what waits for the turn';
        node.pass({ turn: true });
        if (!entries.every((entry) => node.copy.satisfies(entry))) return 'one was not satisfied in the turn';
        return [...node.copy.downs.values()].some((downs) => downs > 2) ? 'a component went down again in its turn' : null;
      });
    });

    it('goes on owing what an operation did not replace, and not what the others did', () => {
      forEverySet((entries, node) => {
        const failing = components.at(-1);
        node.pass({ turn: true, fails: ({ component }) => component === null || component === failing });
        if (node.copy.gone) return null;
        if (node.held.owed.some((entry) => node.copy.satisfies(entry))) return 'one that is satisfied is owed';
        const satisfied = entries.every((entry) => node.copy.satisfies(entry));
        if (!satisfied && !node.held.owed.length) return 'one that is not satisfied is settled';
        const replaced = components.filter((name) => name !== failing && node.copy.newSince.get(name)[1] > PLACED);
        const downs = new Map(node.copy.downs);
        node.pass({ turn: true });
        if (!entries.every((entry) => node.copy.satisfies(entry))) return 'one was not satisfied by the next pass';
        return replaced.some((name) => node.copy.downs.get(name) !== downs.get(name)) ? 'a component that was replaced went down again' : null;
      });
    });
  }));

  describe('owedOf', () => {
    const held = (entries, extra = {}) => owedOf({
      record: recordOf(entries), done: { app: {}, components: {} }, components: ['web', 'db'], placedAt: PLACED, ...extra,
    });

    it('asks nothing of a copy taken after it was given, or of a component the app does not have', () => {
      expect(held([{ component: null, kind: 'remove', date: PLACED }, { component: 'cache', kind: 'bounce', date: 2000 }])).to.deep.equal({
        owed: [],
        moot: [
          { component: null, kind: 'remove', date: PLACED, why: 'given before this node took the app' },
          { component: 'cache', kind: 'bounce', date: 2000, why: 'for a component the app does not have' },
        ],
      });
    });

    it('owes nothing settled, and one for the whole app until each of its components has settled it', () => {
      const entries = [{ component: null, kind: 'redeploy', date: 2000 }];
      expect(held(entries, { done: { app: { redeploy: 2000 }, components: {} } }).owed).to.deep.equal([]);
      expect(held(entries, { done: { app: {}, components: { web: { redeploy: 2000 } } } }).owed).to.deep.equal(entries);
      expect(held(entries, { done: { app: {}, components: { web: { redeploy: 2000 }, db: { redeploy: 2000 } } } }).owed).to.deep.equal([]);
    });
  });

  describe('planOf', () => {
    const planFor = (entries, components = ['web', 'db', 'cache']) => {
      const record = recordOf(entries);
      const done = { app: {}, components: {} };
      return planOf(owedOf({
        record, done, components, placedAt: PLACED,
      }).owed, done, components);
    };

    it('replaces the whole app once when every component needs the same', () => {
      expect(planFor([{ component: null, kind: 'reinstall', date: 2000 }, { component: null, kind: 'redeploy', date: 3000 }]).inTurn)
        .to.deep.equal([{ component: null, kind: 'reinstall' }]);
    });

    it('brings each component to the strongest thing asked of it when they differ', () => {
      expect(planFor([{ component: null, kind: 'redeploy', date: 3000 }, { component: 'db', kind: 'reinstall', date: 2000 }]).inTurn)
        .to.deep.equal([{ component: 'web', kind: 'redeploy' }, { component: 'db', kind: 'reinstall' }, { component: 'cache', kind: 'redeploy' }]);
    });

    it('is a remove alone when one is owed', () => {
      expect(planFor([{ component: null, kind: 'remove', date: 2000 }, { component: 'web', kind: 'redeploy', date: 3000 }]))
        .to.deep.equal({ remove: true, inTurn: [], atOnce: [] });
    });
  });
});
