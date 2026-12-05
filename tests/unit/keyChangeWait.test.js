const { expect } = require('chai');

const production = require('../../ZelBack/config/default');
const { KEY_CHANGE_SPREAD_BLOCKS, KEY_CHANGE_WAIT_BLOCKS } = require('../../ZelBack/src/services/daemonService/runtimeKey');

// fluxd leaves a change of a running node's keys pending for KEY_CHANGE_WAIT_BLOCKS
// blocks, and FluxOS signs under the old node key's certificate for the first
// KEY_CHANGE_SPREAD_BLOCKS of them. What it signed then is checked, when a peer
// hands it on, against the node key the list shows: the old one until the wait is
// over. So nothing a peer keeps may outlive the rest of the wait.
describe('the key change wait', () => {
  // A slot is 30 seconds, and a block is never sooner than its slot.
  const BLOCK_S = 30;
  const afterTheSwitch = (KEY_CHANGE_WAIT_BLOCKS - KEY_CHANGE_SPREAD_BLOCKS) * BLOCK_S;

  // Every life a signed message of a node is kept for, in seconds.
  const kept = {
    'an app running announcement (locationTtlS)': production.fluxapps.locationTtlS,
    'an app installing announcement (installingTtlS)': production.fluxapps.installingTtlS ?? 900,
    'an install error (installErrorTtlS)': production.fluxapps.installErrorTtlS ?? 86400,
    'a SIGTERM (sigtermExpiryS)': production.fluxapps.sigtermExpiryS ?? 420,
  };

  it('is 3,000 blocks, 20 of them for the pending key to spread', () => {
    expect([KEY_CHANGE_WAIT_BLOCKS, KEY_CHANGE_SPREAD_BLOCKS]).to.deep.equal([3000, 20]);
  });

  for (const [what, seconds] of Object.entries(kept)) {
    it(`outlasts ${what}`, () => {
      expect(seconds, 'no life is configured').to.be.a('number');
      expect(seconds).to.be.at.most(afterTheSwitch);
    });
  }
});
