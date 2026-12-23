const chai = require('chai');
const chaiAsPromised = require('chai-as-promised').default;

chai.use(chaiAsPromised);
const { expect } = chai;
const admissionControl = require('../../ZelBack/src/services/utils/admissionControl');
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');

describe('admissionControl tests', () => {
  const footprint = (cpu) => async () => ({
    cpu, ram: 0, hdd: 0, components: 1,
  });
  // A node with room for one app. The check reads what is reserved, then takes a
  // turn of the event loop before it answers, as a check reading the database does.
  const roomForOne = (appName) => async () => {
    const others = [...admissionControl.reserved().keys()].filter((name) => name !== appName);
    await new Promise((resolve) => { setImmediate(resolve); });
    if (others.length) throw new Error('Insufficient CPU power on Flux Node to spawn an application');
  };

  afterEach(() => {
    admissionControl.clear();
    operationRegistry.clear();
  });

  it('admits one app at a time, so a check sees every reservation made before it', async () => {
    operationRegistry.acquire('app1', 'install', 'test');
    operationRegistry.acquire('app2', 'install', 'test');

    const results = await Promise.allSettled([
      admissionControl.admit('app1', roomForOne('app1'), footprint(1)),
      admissionControl.admit('app2', roomForOne('app2'), footprint(1)),
    ]);

    expect(results.map((result) => result.status)).to.deep.equal(['fulfilled', 'rejected']);
    expect([...admissionControl.reserved().keys()]).to.deep.equal(['app1']);
  });

  it('reserves nothing for an app its check refuses', async () => {
    operationRegistry.acquire('app1', 'install', 'test');

    await expect(admissionControl.admit('app1', async () => { throw new Error('no room'); }, footprint(1))).to.be.rejectedWith('no room');

    expect(admissionControl.reserved().size).to.equal(0);
  });

  it('reserves only for an operation holding the app', async () => {
    await admissionControl.admit('app1', async () => {}, footprint(1));

    expect(admissionControl.reserved().size).to.equal(0);
  });

  it('keeps a reservation until the operation holding the app ends', async () => {
    const token = operationRegistry.acquire('app1', 'redeploy', 'test');
    await admissionControl.admit('app1', async () => {}, footprint(2));

    expect(admissionControl.reserved().get('app1')).to.deep.equal({
      cpu: 2, ram: 0, hdd: 0, components: 1,
    });
    operationRegistry.release('app1', token);
    expect(admissionControl.reserved().has('app1')).to.equal(false);
  });

  it('tells of a reservation\'s end once it no longer counts, and of no operation that held none', async () => {
    const told = [];
    admissionControl.onFreed((appName) => told.push([appName, admissionControl.reserved().has(appName)]));
    const reserving = operationRegistry.acquire('app1', 'install', 'test');
    const idle = operationRegistry.acquire('app2', 'backup', 'test');
    await admissionControl.admit('app1', async () => {}, footprint(1));

    operationRegistry.release('app2', idle);
    expect(told).to.deep.equal([]);
    operationRegistry.release('app1', reserving);
    expect(told).to.deep.equal([['app1', false]]);
  });

  describe('a later step of an operation that holds a reservation', () => {
    const noRoom = async () => { throw new Error('no room'); };
    const reserved = {
      cpu: 2, ram: 1000, hdd: 12, components: 1,
    };

    beforeEach(async () => {
      operationRegistry.acquire('app1', 'redeploy', 'test');
      await admissionControl.admit('app1', async () => {}, async () => reserved);
    });

    it('is admitted by it, unchecked', async () => {
      await admissionControl.admit('app1', noRoom, async () => ({ ...reserved }));

      expect(admissionControl.reserved().get('app1')).to.deep.equal(reserved);
    });

    ['cpu', 'ram', 'hdd', 'components'].forEach((resource) => {
      it(`is checked when it takes more ${resource} than is reserved`, async () => {
        const more = { ...reserved, [resource]: reserved[resource] + 1 };

        await expect(admissionControl.admit('app1', noRoom, async () => more)).to.be.rejectedWith('no room');
        expect(admissionControl.reserved().get('app1')).to.deep.equal(reserved);
      });
    });

    it('admits no other app by it', async () => {
      operationRegistry.acquire('app2', 'install', 'test');

      await expect(admissionControl.admit('app2', noRoom, async () => reserved)).to.be.rejectedWith('no room');
    });
  });
});
