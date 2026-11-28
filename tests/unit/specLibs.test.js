const { expect } = require('chai');
const { getSpec } = require('../../ZelBack/src/services/utils/specLibs');

describe('specLibs', () => {
  it('loads the flux-spec surface session grants verify with', async () => {
    const spec = await getSpec();
    for (const name of ['verifySessionRequest', 'verifySocketConnect', 'verifyDelegation', 'verifyGrantRevocation',
      'verifyDelegationRevocation', 'canonicalNodeAddress', 'SESSION_LIMITS']) {
      expect(spec[name], name).to.not.equal(undefined);
    }
    expect(await getSpec()).to.equal(spec);
  });
});
