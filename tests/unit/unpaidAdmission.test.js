const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { tagHeightIsCurrent } = require('../../ZelBack/src/services/utils/clientTag');
const realAllowances = require('../../ZelBack/src/services/utils/unpaidAllowances');
const pendingStoreChanges = require('../../ZelBack/src/services/appMessaging/pendingStoreChanges');

const TIP = 3081700;
const TAG_HEIGHT = 3081600;
const TAG = 'a'.repeat(64);
const OTHER_TAG = 'b'.repeat(64);
const ENTRY_KEY = '04entry';
const RELAY_KEY = '04relay';
const ENTRY_COLLATERAL = `${'c'.repeat(64)}:1`;
const ENTRY_SIBLING = `${'d'.repeat(64)}:0`;
const ENTRY_PAYMENT = 't1EntryOperatorPaymentAddress';
// 69 bytes in their one base64 spelling: the shape runtimeCertificate.parse takes.
const CERT = Buffer.alloc(69, 7).toString('base64');

const VerifyResult = Object.freeze({
  OK: 'ok', MALFORMED: 'malformed', BAD_SIGNATURE: 'badSignature', UNREADABLE: 'unreadable',
});

describe('unpaidAdmission tests', () => {
  let held;
  let heldForChecking;
  let paid;
  let dbHelper;
  let verifyBroadcasts;
  let clientTagFor;
  let getFluxNodePublicKey;
  let ownSender;
  let listed;
  let allowed;
  let submitterCap;
  let unpaidAdmission;

  // An app message in the order its admitting node signs it.
  const message = (fields = {}) => ({
    type: 'fluxappregister',
    version: 1,
    appSpecifications: { name: 'someapp' },
    hash: 'hash1',
    timestamp: 1793351626510,
    signature: 'ownersig',
    ...fields,
  });
  const tagged = (fields = {}) => message({ clientTag: TAG, clientTagHeight: TAG_HEIGHT, ...fields });
  const originBy = (pubKey = ENTRY_KEY, fields = {}) => ({
    version: 1, timestamp: 1793351627000, pubKey, signature: `${pubKey}-sig`, ...fields,
  });
  const frameOf = (data, pubKey = ENTRY_KEY) => ({ ...originBy(pubKey), data });
  // A version 2 origin: the admitting node named by its collateral, with its runtime key's certificate.
  const originV2 = (fields = {}) => ({
    version: 2, timestamp: 1793351627000, from: ENTRY_COLLATERAL, cert: CERT, signature: 'runtime-sig', ...fields,
  });

  beforeEach(() => {
    process.env.FLUXOS_PATH = '/dat/usr/lib/fluxos';
    // what the temporary store holds per query, what the hold keeps for checking per
    // query, and which of their hashes are paid
    held = new Map();
    heldForChecking = new Map();
    paid = new Set();
    dbHelper = {
      databaseConnection: sinon.stub().returns({ db: (name) => name }),
      findInDatabase: sinon.stub().callsFake(async (database, collection, query) => {
        if (collection === 'hashes') return query.hash.$in.filter((hash) => paid.has(hash)).map((hash) => ({ hash }));
        const rows = collection === 'heldrows' ? heldForChecking : held;
        const [[field, value]] = Object.entries(query);
        if (!value?.$in) return rows.get(JSON.stringify(query)) ?? [];
        // a read of many values: each row carries the value it matched
        return value.$in.flatMap((one) => (rows.get(JSON.stringify({ [field]: one })) ?? []).map((doc) => (field.startsWith('admission.')
          ? { ...doc, admission: { [field.slice('admission.'.length)]: one } }
          : { ...doc, [field]: one })));
      }),
    };
    verifyBroadcasts = sinon.stub().resolves([{ result: VerifyResult.OK }]);
    clientTagFor = sinon.stub().resolves({ clientTag: TAG, clientTagHeight: TAG_HEIGHT });
    getFluxNodePublicKey = sinon.stub().resolves(ENTRY_KEY);
    // what this node signs under: version 1 by its node key, unless a test names a version 2 sender
    ownSender = null;
    // the node list, by collateral
    listed = new Map([[ENTRY_COLLATERAL, { payment_address: ENTRY_PAYMENT }], [ENTRY_SIBLING, { payment_address: ENTRY_PAYMENT }]]);
    allowed = { clientTagCap: 3, originKeyCap: 5, largestClientCap: 3 };
    submitterCap = sinon.stub().returns(null);
    unpaidAdmission = proxyquire('../../ZelBack/src/services/appMessaging/unpaidAdmission', {
      config: {
        database: { appsglobal: { database: 'appsglobal', collections: { appsHeldMessages: 'heldrows' } }, daemon: { database: 'daemon' } },
      },
      '../utils/unpaidAllowances': { allowances: () => allowed, submitterCap },
      '../dbHelper': dbHelper,
      '../fluxCommunicationUtils': { verifyBroadcasts, VerifyResult },
      '../utils/nodeSigner': {
        nodeSigner: async () => {
          if (ownSender) return { sender: ownSender };
          const pubKey = await getFluxNodePublicKey();
          return pubKey ? { sender: { pubKey } } : null;
        },
      },
      '../networkStateService': { getFluxnodeByCollateral: async (collateral) => listed.get(collateral) ?? null },
      '../utils/clientTag': { clientTagFor, tagHeightIsCurrent },
      '../utils/appConstants': { globalAppsTempMessages: 'temp', appsHashesCollection: 'hashes' },
    });
  });

  afterEach(() => {
    sinon.restore();
    delete process.env.FLUXOS_PATH;
  });

  const holding = (query, count, hashes = Array.from({ length: count }, (_, i) => `held${i}`)) => {
    held.set(JSON.stringify(query), hashes.map((hash) => ({ hash })));
  };
  // Rows the hold keeps for checking, admitted under `query`'s client or operator.
  const keptForChecking = (query, hashes) => {
    const [[field, value]] = Object.entries(query);
    heldForChecking.set(JSON.stringify({ [`admission.${field}`]: value }), hashes.map((hash) => ({ message: { hash } })));
  };

  it('should stub only names the real modules export', () => {
    expect(realAllowances.allowances).to.be.a('function');
    expect(realAllowances.submitterCap).to.be.a('function');
  });

  describe('admittedMessage', () => {
    it('is the fields an admitting node signs, in the order it signs them, and nothing else', () => {
      const { clientTag, ...rest } = tagged();

      const built = unpaidAdmission.admittedMessage({
        origin: originBy(), padding: 'x', clientTag, ...rest,
      });

      expect(Object.keys(built)).to.deep.equal([
        'type', 'version', 'appSpecifications', 'hash', 'timestamp', 'signature', 'clientTag', 'clientTagHeight',
      ]);
      expect(JSON.stringify(built)).to.equal(JSON.stringify(tagged()));
    });

    it('keeps an arcaneSender its admitting node signed, after the owner\'s signature', () => {
      [true, false].forEach((arcaneSender) => {
        const built = unpaidAdmission.admittedMessage({ ...tagged(), arcaneSender });

        expect(JSON.stringify(built)).to.equal(JSON.stringify({ ...message({ arcaneSender }), clientTag: TAG, clientTagHeight: TAG_HEIGHT }));
      });
    });

    it('has no arcaneSender where the message carries null', () => {
      const built = unpaidAdmission.admittedMessage(tagged({ arcaneSender: null }));

      expect(JSON.stringify(built)).to.equal(JSON.stringify(tagged()));
    });

    it('carries a client cap last, and only where a submitter range granted one', () => {
      const built = unpaidAdmission.admittedMessage({ clientTagCap: 40, ...tagged() });

      expect(Object.keys(built).at(-1)).to.equal('clientTagCap');
      expect(JSON.stringify(built)).to.equal(JSON.stringify(tagged({ clientTagCap: 40 })));
    });
  });

  describe('admitUnpaid: a live announcement', () => {
    it('takes a tagged message under both allowances, keeping its admitting node\'s signature', async () => {
      const data = tagged();

      const admission = await unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });

      expect(admission).to.have.all.keys('fields', 'release', 'keep');
      expect(admission.fields).to.deep.equal({
        clientTag: TAG, clientTagHeight: TAG_HEIGHT, origin: originBy(), originKey: ENTRY_KEY,
      });
      sinon.assert.notCalled(verifyBroadcasts);
    });

    it('takes a frame its admitting node signed in version 2, counted against the payment address the list shows for its collateral', async () => {
      const data = tagged();

      const admission = await unpaidAdmission.admitUnpaid(data, { frame: { ...originV2(), data }, daemonHeight: TIP });

      expect(admission.fields).to.deep.equal({
        clientTag: TAG, clientTagHeight: TAG_HEIGHT, origin: originV2(), originKey: ENTRY_PAYMENT,
      });
    });

    it('holds an operator\'s version 2 nodes to one allowance, through the payment address they share', async () => {
      holding({ originKey: ENTRY_PAYMENT }, 5);
      const data = tagged();

      const admission = await unpaidAdmission.admitUnpaid(data, { frame: { ...originV2({ from: ENTRY_SIBLING }), data }, daemonHeight: TIP });

      expect(admission).to.deep.equal({ refused: 'its admitting operator already has 5 unpaid app messages pending' });
    });

    it('refuses a version 2 frame from a collateral the node list does not show', async () => {
      listed.delete(ENTRY_COLLATERAL);
      const data = tagged();

      const admission = await unpaidAdmission.admitUnpaid(data, { frame: { ...originV2(), data }, daemonHeight: TIP });

      expect(admission).to.deep.equal({ refused: 'the node list shows no node for its admitting collateral' });
    });

    it('refuses a version 2 frame without a collateral or a certificate in its one form', async () => {
      const data = tagged();
      const refusals = await Promise.all([
        { from: 'c'.repeat(64) }, { cert: CERT.slice(4) }, { cert: undefined }, { pubKey: ENTRY_KEY, from: undefined },
      ].map((fields) => unpaidAdmission.admitUnpaid(data, { frame: { ...originV2(fields), data }, daemonHeight: TIP })));

      refusals.forEach((admission) => expect(admission).to.deep.equal({ refused: 'its admitting frame is malformed' }));
    });

    it('keeps the signature and nothing else of the frame', async () => {
      const data = tagged();
      const frame = { ...frameOf(data), messageHashPresent: 'x' };

      const { fields } = await unpaidAdmission.admitUnpaid(data, { frame, daemonHeight: TIP });

      expect(fields.origin).to.have.all.keys('version', 'timestamp', 'pubKey', 'signature');
    });

    it('refuses a client that has used its allowance', async () => {
      holding({ clientTag: TAG }, 3);
      const data = tagged();

      const admission = await unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });

      expect(admission).to.deep.equal({ refused: 'its client already has 3 unpaid app messages pending' });
    });

    it('does not count a client\'s paid messages against it', async () => {
      holding({ clientTag: TAG }, 3);
      paid.add('held1');
      const data = tagged();

      const admission = await unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });

      expect(admission.refused).to.equal(undefined);
      sinon.assert.calledWithExactly(dbHelper.findInDatabase, 'daemon', 'hashes', { hash: { $in: ['held0', 'held1', 'held2'] } }, { projection: { _id: 0, hash: 1 } });
    });

    it('refuses an operator that has used its allowance, whatever tags it gives', async () => {
      holding({ originKey: ENTRY_KEY }, 5);
      const data = tagged({ clientTag: OTHER_TAG });

      const admission = await unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });

      expect(admission).to.deep.equal({ refused: 'its admitting operator already has 5 unpaid app messages pending' });
    });

    it('counts the messages held for checking against their operator', async () => {
      keptForChecking({ originKey: ENTRY_KEY }, ['k0', 'k1', 'k2', 'k3', 'k4']);
      const data = tagged({ clientTag: OTHER_TAG });

      const admission = await unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });

      expect(admission).to.deep.equal({ refused: 'its admitting operator already has 5 unpaid app messages pending' });
    });

    it('counts the messages held for checking against their client', async () => {
      keptForChecking({ clientTag: TAG }, ['k0', 'k1', 'k2']);
      const data = tagged();

      const admission = await unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });

      expect(admission).to.deep.equal({ refused: 'its client already has 3 unpaid app messages pending' });
    });

    it('counts a message both held for checking and stored once', async () => {
      holding({ originKey: ENTRY_KEY }, 4, ['m0', 'm1', 'm2', 'm3']);
      keptForChecking({ originKey: ENTRY_KEY }, ['m0', 'm1', 'm2', 'm3']);
      const data = tagged({ clientTag: OTHER_TAG });

      const admission = await unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });

      expect(admission.fields.originKey).to.equal(ENTRY_KEY);
      admission.release();
    });

    it('takes a copy of a message its operator\'s allowance already counts, at the allowance', async () => {
      holding({ originKey: ENTRY_KEY }, 5, ['hash1', 'm1', 'm2', 'm3', 'm4']);
      const data = tagged({ clientTag: OTHER_TAG });

      const admission = await unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });

      expect(admission.fields.originKey).to.equal(ENTRY_KEY);
      admission.release();
    });

    it('refuses a tagged frame carrying a field an app message does not have', async () => {
      const data = tagged({ padding: 'x'.repeat(64) });

      const admission = await unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });

      expect(admission).to.deep.equal({ refused: 'it is not in the form its admitting node signs' });
    });

    it('refuses a tagged frame whose fields are not in the order its admitting node signs them', async () => {
      const { clientTag, ...rest } = tagged();
      const data = { clientTag, ...rest };

      const admission = await unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });

      expect(admission).to.deep.equal({ refused: 'it is not in the form its admitting node signs' });
    });

    it('refuses a tagged frame whose timestamp is not a number', async () => {
      const data = tagged();
      const frame = { ...frameOf(data), timestamp: String(1793351627000).repeat(100) };

      const admission = await unpaidAdmission.admitUnpaid(data, { frame, daemonHeight: TIP });

      expect(admission).to.deep.equal({ refused: 'its admitting frame is malformed' });
    });

    it('refuses a tagged message whose arcaneSender is not a boolean', async () => {
      const data = tagged({ arcaneSender: 'x'.repeat(64) });

      const admission = await unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });

      expect(admission).to.deep.equal({ refused: 'its arcaneSender is not a boolean' });
    });

    it('takes a tagged message that carries the arcaneSender its admitting node signed', async () => {
      const data = { ...message({ arcaneSender: true }), clientTag: TAG, clientTagHeight: TAG_HEIGHT };

      const admission = await unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });

      expect(admission.refused).to.equal(undefined);
    });

    it('refuses a malformed tag and a tag height that is not current', async () => {
      const malformed = tagged({ clientTag: 'AB' });
      const stale = tagged({ clientTagHeight: TAG_HEIGHT - 240 });

      expect(await unpaidAdmission.admitUnpaid(malformed, { frame: frameOf(malformed), daemonHeight: TIP }))
        .to.deep.equal({ refused: 'its client tag is malformed' });
      expect(await unpaidAdmission.admitUnpaid(stale, { frame: frameOf(stale), daemonHeight: TIP }))
        .to.deep.equal({ refused: `its client tag height ${TAG_HEIGHT - 240} is not current` });
    });
  });

  describe('admitUnpaid: a run of admissions', () => {
    const operatorReads = () => dbHelper.findInDatabase.getCalls()
      .filter(({ args: [, collection, query] }) => collection === 'temp' && query.originKey?.$in?.includes(ENTRY_KEY)).length;
    const admitInRun = (i, reads) => {
      const data = tagged({ hash: `run${i}`, clientTag: String(i + 1).repeat(64) });
      return unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP, reads });
    };

    it('reads an operator\'s stored messages once for the run', async () => {
      const reads = unpaidAdmission.storeReads();

      const admissions = [await admitInRun(0, reads), await admitInRun(1, reads), await admitInRun(2, reads)];

      expect(admissions.map((admission) => admission.refused)).to.deep.equal([undefined, undefined, undefined]);
      expect(operatorReads()).to.equal(1);
    });

    it('holds the run to the allowance by what it admitted', async () => {
      holding({ originKey: ENTRY_KEY }, 3);
      const reads = unpaidAdmission.storeReads();

      const admissions = [await admitInRun(0, reads), await admitInRun(1, reads), await admitInRun(2, reads)];

      expect(admissions.map((admission) => admission.refused)).to.deep.equal([
        undefined, undefined, 'its admitting operator already has 5 unpaid app messages pending',
      ]);
    });

    it('reads the store again once a place has left', async () => {
      const reads = unpaidAdmission.storeReads();

      const first = await admitInRun(0, reads);
      first.release();
      await admitInRun(1, reads);

      expect(operatorReads()).to.equal(2);
    });

    it('reads every client of a run in one read', async () => {
      const reads = unpaidAdmission.storeReads();
      await reads.prepare('clientTag', ['1'.repeat(64), '2'.repeat(64), '3'.repeat(64)]);

      const admissions = [await admitInRun(0, reads), await admitInRun(1, reads), await admitInRun(2, reads)];

      expect(admissions.map((admission) => admission.refused)).to.deep.equal([undefined, undefined, undefined]);
      const clientReads = dbHelper.findInDatabase.getCalls()
        .filter(({ args: [, collection, query] }) => collection === 'temp' && 'clientTag' in query);
      expect(clientReads.map(({ args: [, , query] }) => query)).to.deep.equal([{ clientTag: { $in: ['1'.repeat(64), '2'.repeat(64), '3'.repeat(64)] } }]);
    });

    it('reads every client of a run again in one read once a place has left', async () => {
      const tags = ['1'.repeat(64), '2'.repeat(64), '3'.repeat(64)];
      const reads = unpaidAdmission.storeReads();
      await reads.prepare('clientTag', tags);

      const first = await admitInRun(0, reads);
      first.release();
      await admitInRun(1, reads);
      await admitInRun(2, reads);

      const clientReads = dbHelper.findInDatabase.getCalls()
        .filter(({ args: [, collection, query] }) => collection === 'temp' && 'clientTag' in query);
      expect(clientReads.map(({ args: [, , query] }) => query)).to.deep.equal([{ clientTag: { $in: tags } }, { clientTag: { $in: tags } }]);
    });

    it('holds each client of a run to its allowance by the run\'s read', async () => {
      holding({ clientTag: '1'.repeat(64) }, 2);
      keptForChecking({ clientTag: '1'.repeat(64) }, ['k0']);
      paid.add('held1');
      const reads = unpaidAdmission.storeReads();
      await reads.prepare('clientTag', ['1'.repeat(64), '2'.repeat(64)]);

      const sameClient = (hash) => {
        const data = tagged({ hash, clientTag: '1'.repeat(64) });
        return unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP, reads });
      };

      const admissions = [await sameClient('run0'), await sameClient('run1')];

      expect(admissions.map((admission) => admission.refused)).to.deep.equal([undefined, 'its client already has 3 unpaid app messages pending']);
    });

    it('reads the store again once a payment or a removal is counted as a change', async () => {
      const reads = unpaidAdmission.storeReads();

      await admitInRun(0, reads);
      pendingStoreChanges.changed();
      await admitInRun(1, reads);

      expect(operatorReads()).to.equal(2);
    });

    it('stops counting a stored message as it expires, part way through a run', async () => {
      const clock = sinon.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date'] });
      held.set(JSON.stringify({ originKey: ENTRY_KEY }), [0, 1, 2, 3].map((i) => ({ hash: `stored${i}`, expireAt: new Date(Date.now() + 60_000) }))
        .concat([{ hash: 'stored4', expireAt: new Date(Date.now() + 1_000) }]));
      const reads = unpaidAdmission.storeReads();

      const atCap = await admitInRun(0, reads);
      clock.tick(1_001);
      const afterExpiry = await admitInRun(1, reads);

      expect(atCap).to.deep.equal({ refused: 'its admitting operator already has 5 unpaid app messages pending' });
      expect(afterExpiry.refused).to.equal(undefined);
      expect(operatorReads(), 'the expiry needed a read').to.equal(1);
    });

    it('does not count a stored message that has expired', async () => {
      held.set(JSON.stringify({ originKey: ENTRY_KEY }), [0, 1, 2, 3, 4].map((i) => ({ hash: `stored${i}`, expireAt: new Date(Date.now() - (i === 0 ? 1 : -60_000)) })));

      const admission = await admitInRun(0);

      expect(admission.refused).to.equal(undefined);
    });

    it('reads the store for each message outside a run', async () => {
      await admitInRun(0);
      await admitInRun(1);

      expect(operatorReads()).to.equal(2);
    });
  });

  describe('admitUnpaid: on a node that is not ArcaneOS', () => {
    beforeEach(() => {
      delete process.env.FLUXOS_PATH;
    });

    it('takes a message whose client tag has used its allowance, and stores the tag', async () => {
      holding({ clientTag: TAG }, 3);
      const data = tagged();

      const admission = await unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });

      expect(admission.fields).to.deep.equal({
        clientTag: TAG, clientTagHeight: TAG_HEIGHT, origin: originBy(), originKey: ENTRY_KEY,
      });
    });

    it('refuses an operator that has used its allowance, whatever tags its messages carry', async () => {
      holding({ originKey: ENTRY_KEY }, 5);
      const data = tagged({ clientTag: 'f'.repeat(64) });

      const admission = await unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });

      expect(admission).to.deep.equal({ refused: 'its admitting operator already has 5 unpaid app messages pending' });
    });

    it('counts the messages it is taking against their operator only', async () => {
      const admissions = await Promise.all(Array.from({ length: 6 }, (_, i) => {
        const data = tagged({ hash: `burst${i}` });
        return unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });
      }));

      expect(admissions.filter((a) => a.refused).map((a) => a.refused)).to.deep.equal(['its admitting operator already has 5 unpaid app messages pending']);
    });
  });

  describe('admitUnpaid: a client cap a submitter range granted', () => {
    const admitWithCap = (clientTagCap, fields = {}) => {
      const data = tagged({ clientTagCap, ...fields });
      return unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });
    };

    beforeEach(() => {
      allowed = { clientTagCap: 3, originKeyCap: 5, largestClientCap: 4 };
    });

    it('holds the client to the cap its message carries, and stores it beside the message', async () => {
      holding({ clientTag: TAG }, 3);

      const admission = await admitWithCap(4);

      expect(admission.fields).to.include({ clientTagCap: 4 });
      holding({ clientTag: TAG }, 4);
      expect(await admitWithCap(4, { hash: 'hash2' })).to.deep.equal({ refused: 'its client already has 4 unpaid app messages pending' });
    });

    it('stores no cap beside a message that carries none', async () => {
      const data = tagged();

      const { fields } = await unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });

      expect(fields).to.not.have.property('clientTagCap');
    });

    it('holds a client to the policy\'s cap when its message carries a lower one', async () => {
      holding({ clientTag: TAG }, 2);

      expect(await admitWithCap(1)).to.not.have.property('refused');
    });

    it('refuses a cap above the largest the network policy grants', async () => {
      expect(await admitWithCap(5)).to.deep.equal({ refused: 'its client cap 5 is above the largest the network policy grants (4)' });
    });

    [['a fraction', 2.5], ['zero', 0], ['text', '4']].forEach(([label, cap]) => {
      it(`refuses a cap that is ${label}`, async () => {
        expect(await admitWithCap(cap)).to.deep.equal({ refused: 'its client cap is malformed' });
      });
    });

    it('still holds the operator to its allowance', async () => {
      holding({ originKey: ENTRY_KEY }, 5);

      expect(await admitWithCap(4)).to.deep.equal({ refused: 'its admitting operator already has 5 unpaid app messages pending' });
    });
  });

  describe('admitUnpaid: a reply rebuilt from storage', () => {
    it('checks the admitting node\'s signature over the message itself, as that node signed it', async () => {
      const origin = originBy();
      // the answering node signs the reply frame; the origin is the admitting node's
      const reply = tagged({ origin });

      const admission = await unpaidAdmission.admitUnpaid(reply, { frame: frameOf(reply, RELAY_KEY), daemonHeight: TIP });

      expect(admission.fields).to.deep.equal({
        clientTag: TAG, clientTagHeight: TAG_HEIGHT, origin, originKey: ENTRY_KEY,
      });
      sinon.assert.calledOnceWithExactly(verifyBroadcasts, [{ ...origin, data: tagged() }]);
    });

    it('checks the signature over the fields an admitting node signs, in its order, and no others', async () => {
      const origin = originBy();
      const { clientTag, ...rest } = tagged();
      const reply = { origin, padding: 'x', clientTag, ...rest };

      await unpaidAdmission.admitUnpaid(reply, { daemonHeight: TIP });

      const [[{ data }]] = verifyBroadcasts.firstCall.args;
      expect(JSON.stringify(data)).to.equal(JSON.stringify(tagged()));
    });

    it('checks a version 2 origin as the broadcast it is, and counts it against its node\'s payment address', async () => {
      const reply = tagged({ origin: originV2() });

      const admission = await unpaidAdmission.admitUnpaid(reply, { daemonHeight: TIP });

      expect(admission.fields.originKey).to.equal(ENTRY_PAYMENT);
      sinon.assert.calledOnceWithExactly(verifyBroadcasts, [{ ...originV2(), data: tagged() }]);
    });

    it('takes a signature carried in a sync batch, which has no frame of its own', async () => {
      const admission = await unpaidAdmission.admitUnpaid(tagged({ origin: originBy() }), { daemonHeight: TIP });

      expect(admission.fields.originKey).to.equal(ENTRY_KEY);
    });

    it('checks a message carrying a null arcaneSender in the form with none', async () => {
      const admission = await unpaidAdmission.admitUnpaid(tagged({ arcaneSender: null, origin: originBy() }), { daemonHeight: TIP });

      expect(admission.fields?.originKey).to.equal(ENTRY_KEY);
      const [[{ data }]] = verifyBroadcasts.firstCall.args;
      expect(JSON.stringify(data)).to.equal(JSON.stringify(tagged()));
    });

    it('refuses a signature that does not verify over the message - another tag, another message', async () => {
      verifyBroadcasts.resolves([{ result: VerifyResult.BAD_SIGNATURE }]);

      const admission = await unpaidAdmission.admitUnpaid(tagged({ clientTag: OTHER_TAG, origin: originBy() }), { daemonHeight: TIP });

      expect(admission).to.deep.equal({ refused: 'its origin does not verify (badSignature)' });
    });

    [
      ['a string', 'x'.repeat(64)],
      ['a timestamp that is not a number', originBy(ENTRY_KEY, { timestamp: 'x'.repeat(64) })],
      ['another frame version', originBy(ENTRY_KEY, { version: 2 })],
      ['an oversized signature', originBy(ENTRY_KEY, { signature: 'x'.repeat(101) })],
      ['an oversized key', originBy('x'.repeat(131))],
    ].forEach(([label, origin]) => {
      it(`refuses an origin that is ${label}, without checking a signature`, async () => {
        const admission = await unpaidAdmission.admitUnpaid(tagged({ origin }), { daemonHeight: TIP });

        expect(admission).to.deep.equal({ refused: 'its origin is malformed' });
        sinon.assert.notCalled(verifyBroadcasts);
      });
    });

    it('fails, rather than refusing, when the node list cannot be read', async () => {
      verifyBroadcasts.resolves([{ result: VerifyResult.UNREADABLE, reason: 'db down' }]);

      await unpaidAdmission.admitUnpaid(tagged({ origin: originBy() }), { daemonHeight: TIP }).then(
        () => expect.fail('should have failed'),
        (error) => expect(error.message).to.equal('The origin of hash1 could not be verified: db down'),
      );
    });

    it('refuses a tagged message that arrives with neither its admitting frame nor its signature', async () => {
      const admission = await unpaidAdmission.admitUnpaid(tagged(), { daemonHeight: TIP });

      expect(admission).to.deep.equal({ refused: 'it carries a client tag without the signature of the node that admitted it' });
    });
  });

  describe('admitUnpaid: a message without a tag', () => {
    it('refuses it, and reads nothing', async () => {
      const data = message();

      const admission = await unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });

      expect(admission).to.deep.equal({ refused: 'it carries no client tag' });
      sinon.assert.notCalled(dbHelper.findInDatabase);
    });
  });

  describe('placeOf: a message admitted as it arrived', () => {
    it('holds its place for its check without asking the allowance, and counts it', async () => {
      holding({ originKey: ENTRY_KEY }, 5);
      const place = await unpaidAdmission.placeOf('hash9', { clientTag: TAG, originKey: ENTRY_KEY });
      expect(place.release, 'taken at the allowance').to.be.a('function');
      holding({ originKey: ENTRY_KEY }, 4);
      const data = tagged({ hash: 'hash2', clientTag: OTHER_TAG });

      const admission = await unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });

      expect(admission).to.deep.equal({ refused: 'its admitting operator already has 5 unpaid app messages pending' });
      place.release();
    });

    it('holds no place for a message admitted without a tag', async () => {
      expect(await unpaidAdmission.placeOf('hash9', {})).to.deep.equal({});
    });
  });

  describe('admitUnpaid: messages in flight', () => {
    // Each its own message, arriving alone in its admitting node's frame.
    const admitLive = (fields) => {
      const data = tagged(fields);
      return unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });
    };
    const taken = (admissions) => admissions.filter((admission) => !admission.refused);

    it('holds messages admitted at the same moment to the client\'s allowance', async () => {
      const admissions = await Promise.all([1, 2, 3, 4, 5].map((i) => admitLive({ hash: `burst${i}` })));

      expect(taken(admissions)).to.have.length(3);
      expect(admissions.filter((admission) => admission.refused)).to.deep.equal([
        { refused: 'its client already has 3 unpaid app messages pending' },
        { refused: 'its client already has 3 unpaid app messages pending' },
      ]);
    });

    it('holds messages admitted at the same moment to the operator\'s allowance, whatever tags they carry', async () => {
      const admissions = await Promise.all([1, 2, 3, 4, 5, 6, 7].map((i) => admitLive({ hash: `burst${i}`, clientTag: String(i).repeat(64) })));

      expect(taken(admissions)).to.have.length(5);
      expect(admissions.filter((admission) => admission.refused)).to.deep.equal([
        { refused: 'its admitting operator already has 5 unpaid app messages pending' },
        { refused: 'its admitting operator already has 5 unpaid app messages pending' },
      ]);
    });

    it('counts a message in flight on top of those stored', async () => {
      holding({ clientTag: TAG }, 2);
      await admitLive({ hash: 'flying' });

      expect(await admitLive({ hash: 'next' })).to.deep.equal({ refused: 'its client already has 3 unpaid app messages pending' });
    });

    it('gives back exactly one place when a message is released', async () => {
      const [first] = await Promise.all([1, 2, 3].map((i) => admitLive({ hash: `burst${i}` })));

      first.release();

      expect(taken([await admitLive({ hash: 'after' })])).to.have.length(1);
      expect(await admitLive({ hash: 'again' })).to.deep.equal({ refused: 'its client already has 3 unpaid app messages pending' });
    });

    it('counts a message stored while still in flight once', async () => {
      const flying = await admitLive({ hash: 'stored' });
      holding({ clientTag: TAG }, 1, ['stored']);
      holding({ originKey: ENTRY_KEY }, 1, ['stored']);

      const admissions = await Promise.all([admitLive({ hash: 'second' }), admitLive({ hash: 'third' })]);

      expect(taken(admissions)).to.have.length(2);
      flying.release();
    });

    it('gives two copies of one message one place, kept until both are released', async () => {
      const copies = await Promise.all([admitLive({ hash: 'same' }), admitLive({ hash: 'same' })]);
      await admitLive({ hash: 'other1' });
      await admitLive({ hash: 'other2' });
      expect(await admitLive({ hash: 'other3' })).to.have.property('refused');

      // a copy released twice gives back its share once, so the other copy keeps the place
      copies[0].release();
      copies[0].release();
      expect(await admitLive({ hash: 'other3' })).to.have.property('refused');

      copies[1].release();
      expect(taken([await admitLive({ hash: 'other3' })])).to.have.length(1);
    });

    it('counts a message written and released while another check reads the store', async () => {
      await admitLive({ hash: 'other1' });
      await admitLive({ hash: 'other2' });
      const late = await admitLive({ hash: 'late' });
      // the next check's reads start before late's write lands, so they do not see it
      const landings = [];
      let readStarted;
      const reading = new Promise((resolve) => { readStarted = resolve; });
      dbHelper.findInDatabase.callsFake(async () => {
        readStarted();
        await new Promise((land) => { landings.push(land); });
        return [];
      });

      const checking = admitLive({ hash: 'next' });
      await reading;
      late.release();
      landings.forEach((land) => land());

      expect(await checking).to.deep.equal({ refused: 'its client already has 3 unpaid app messages pending' });
    });

    it('keeps a place for as long as a further hold on it, after the admission releases', async () => {
      const [waiting] = await Promise.all([1, 2, 3].map((i) => admitLive({ hash: `burst${i}` })));
      const queueRelease = waiting.keep();

      waiting.release();
      expect(await admitLive({ hash: 'next' })).to.have.property('refused');

      queueRelease();
      queueRelease();
      expect(taken([await admitLive({ hash: 'next' })])).to.have.length(1);
      expect(await admitLive({ hash: 'again' })).to.have.property('refused');
    });

    it('holds no place for a refused message', async () => {
      holding({ clientTag: TAG }, 3);
      expect(await admitLive({ hash: 'refused' })).to.have.property('refused');
      held.clear();

      const admissions = await Promise.all([1, 2, 3].map((i) => admitLive({ hash: `burst${i}` })));

      expect(taken(admissions)).to.have.length(3);
    });

    it('holds no place for a message without a tag', async () => {
      const data = message({ hash: 'untagged' });
      await unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });

      const admissions = await Promise.all([1, 2, 3].map((i) => admitLive({ hash: `burst${i}` })));

      expect(taken(admissions)).to.have.length(3);
    });
  });

  describe('tagSubmission', () => {
    const client = { remoteAddress: '198.51.100.25', headers: {} };

    it('gives the tag for a client under both allowances', async () => {
      expect(await unpaidAdmission.tagSubmission(client, TIP)).to.deep.equal({ clientTag: TAG, clientTagHeight: TAG_HEIGHT });
      sinon.assert.calledOnceWithExactly(clientTagFor, client, TIP);
    });

    it('gives the cap a submitter range grants its caller, and holds the caller to it', async () => {
      submitterCap.returns(4);
      allowed = { clientTagCap: 3, originKeyCap: 5, largestClientCap: 4 };
      holding({ clientTag: TAG }, 3);

      expect(await unpaidAdmission.tagSubmission(client, TIP)).to.deep.equal({ clientTag: TAG, clientTagHeight: TAG_HEIGHT, clientTagCap: 4 });
      sinon.assert.calledWithExactly(submitterCap, client);

      holding({ clientTag: TAG }, 4);
      await unpaidAdmission.tagSubmission(client, TIP).then(
        () => expect.fail('should have refused'),
        (error) => expect(error.message).to.include('its client already has 4'),
      );
    });

    it('refuses a client the network would refuse', async () => {
      holding({ clientTag: TAG }, 3);

      await unpaidAdmission.tagSubmission(client, TIP).then(
        () => expect.fail('should have refused'),
        (error) => expect(error.message).to.equal('The network will not take this app message: its client already has 3 unpaid app messages pending. Pending messages expire after an hour.'),
      );
    });

    it('counts the messages in flight, and holds no place itself', async () => {
      await Promise.all([1, 2].map((i) => {
        const data = tagged({ hash: `flying${i}` });
        return unpaidAdmission.admitUnpaid(data, { frame: frameOf(data), daemonHeight: TIP });
      }));

      expect(await unpaidAdmission.tagSubmission(client, TIP)).to.deep.equal({ clientTag: TAG, clientTagHeight: TAG_HEIGHT });
      expect(await unpaidAdmission.tagSubmission(client, TIP)).to.deep.equal({ clientTag: TAG, clientTagHeight: TAG_HEIGHT });
      const third = tagged({ hash: 'flying3' });
      await unpaidAdmission.admitUnpaid(third, { frame: frameOf(third), daemonHeight: TIP });
      await unpaidAdmission.tagSubmission(client, TIP).then(
        () => expect.fail('should have refused'),
        (error) => expect(error.message).to.include('its client already has 3'),
      );
    });

    it('refuses when this node can sign nothing, its certificate lapsed', async () => {
      getFluxNodePublicKey.resolves(null);

      await unpaidAdmission.tagSubmission(client, TIP).then(
        () => expect.fail('should have refused'),
        (error) => expect(error.message).to.equal('This node cannot sign an app message now'),
      );
    });

    it('refuses when this node\'s operator has used its allowance, through the payment address of the collateral it signs under in version 2', async () => {
      ownSender = { version: 2, from: ENTRY_COLLATERAL, cert: CERT };
      holding({ originKey: ENTRY_PAYMENT }, 5);

      await unpaidAdmission.tagSubmission(client, TIP).then(
        () => expect.fail('should have refused'),
        (error) => expect(error.message).to.include('its admitting operator already has 5'),
      );
    });

    it('refuses when this node\'s operator has used its allowance', async () => {
      holding({ originKey: ENTRY_KEY }, 5);

      await unpaidAdmission.tagSubmission(client, TIP).then(
        () => expect.fail('should have refused'),
        (error) => expect(error.message).to.include('its admitting operator already has 5'),
      );
    });
  });
});
