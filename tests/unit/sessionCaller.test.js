const { expect } = require('chai');
const { SessionCaller, callerFluxId } = require('../../ZelBack/src/services/sessionGrants/sessionCaller');

describe('callerFluxId', () => {
  it('answers a session caller\'s Flux ID', () => {
    expect(callerFluxId(new SessionCaller({ fluxid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC', team: false }))).to.equal('1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC');
  });

  it('answers the zelid a JSON zelidauth header names', () => {
    expect(callerFluxId(JSON.stringify({ zelid: '1Owner', loginPhrase: 'p', signature: 's' }))).to.equal('1Owner');
  });

  it('answers the zelid a form-encoded zelidauth header names', () => {
    expect(callerFluxId('zelid=1Owner&loginPhrase=p&signature=s')).to.equal('1Owner');
  });

  it('answers null for no caller', () => {
    expect(callerFluxId(null)).to.equal(null);
    expect(callerFluxId(undefined)).to.equal(null);
  });
});
