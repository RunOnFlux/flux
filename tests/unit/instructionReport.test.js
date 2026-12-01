const { expect } = require('chai');
const sinon = require('sinon');
const appsRuntimeState = require('../../ZelBack/src/services/appManagement/appsRuntimeState');
const appInstructions = require('../../ZelBack/src/services/appInstructions/appInstructions');
const appliedInstructions = require('../../ZelBack/src/services/appInstructions/appliedInstructions');
const { instructionReport } = require('../../ZelBack/src/services/appInstructions/instructionReport');

const REGISTRATION = 'a'.repeat(64);

describe('instructionReport', () => {
  let locks;
  let done;

  beforeEach(() => {
    locks = [];
    done = {
      name: 'MyApp', registration: REGISTRATION, app: {}, components: {},
    };
    sinon.stub(appInstructions, 'instructionsFrom').resolves(0);
    sinon.stub(appInstructions, 'registeredApp').resolves({ name: 'MyApp', owner: 'O', registration: REGISTRATION });
    sinon.stub(appsRuntimeState, 'operatorLocksOf').callsFake(async () => locks);
    sinon.stub(appliedInstructions, 'appliedFor').callsFake(async () => done);
  });

  afterEach(() => {
    sinon.restore();
  });

  it('reports nothing while the network does not accept instructions', async () => {
    appInstructions.instructionsFrom.resolves(null);
    locks = [{ component: 'web', stopped: true, changedAt: 1000 }];
    done.app = { runState: 900 };
    expect(await instructionReport('MyApp')).to.deep.equal({});
  });

  it('reports the components the owner stopped here, by name, and nothing more when no instruction was carried out', async () => {
    locks = [
      { component: 'web', stopped: true, changedAt: 1000 },
      { component: 'db', stopped: false, changedAt: null },
      { component: 'cache', stopped: true, changedAt: null },
    ];
    expect(await instructionReport('MyApp')).to.deep.equal({ ownerStopped: ['cache', 'web'] });
  });

  it('reports the newest instruction carried out, whatever its kind', async () => {
    done.app = { runState: 1000, redeploy: 3000 };
    done.components = { web: { bounce: 2000 } };
    expect(await instructionReport('MyApp')).to.deep.equal({ instructionsApplied: 3000 });
  });

  it('reports a change made on this node after the run state a component took from the instructions', async () => {
    done.app = { runState: 1000, redeploy: 5000 };
    done.components = { db: { runState: 2500 } };
    locks = [
      { component: 'web', stopped: false, changedAt: 1500 },
      { component: 'db', stopped: false, changedAt: 2500 },
      { component: 'cache', stopped: false, changedAt: 900 },
    ];
    expect(await instructionReport('MyApp')).to.deep.equal({ instructionsApplied: 5000, instructionsOverridden: 1500 });
  });

  it('takes a restart as the run state a component took', async () => {
    done.app = { runState: 1000, restart: 2000 };
    locks = [{ component: 'web', stopped: false, changedAt: 2000 }];
    expect(await instructionReport('MyApp')).to.deep.equal({ instructionsApplied: 2000 });
  });

  it('reports only what the owner stopped for an app the registry no longer holds', async () => {
    appInstructions.registeredApp.resolves(null);
    done.app = { runState: 1000 };
    locks = [{ component: 'MyApp', stopped: true, changedAt: 1500 }];
    expect(await instructionReport('MyApp')).to.deep.equal({ ownerStopped: ['MyApp'] });
  });
});
