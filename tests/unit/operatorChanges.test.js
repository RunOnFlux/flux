const { expect } = require('chai');
const routeTable = require('../../ZelBack/src/routeTableV1');
const { Privilege } = require('../../ZelBack/src/services/utils/privileges');

// A node's operator changes the machine outside FluxOS: through FluxOS they read
// their node and change nothing. Every route that changes a node is declared as
// a team change (auth.teamApproval), so none of those routes may admit the
// operator, whichever way the caller signed in.
describe('routes that change a node', () => {
  const changes = routeTable.filter((route) => route.auth.teamApproval);
  const OPERATOR = [Privilege.NODE_OPERATOR, Privilege.NODE_OPERATOR_OR_FLUX_TEAM];

  it('declares the node\'s changes as team changes', () => {
    expect(changes.length).to.be.greaterThan(30);
  });

  it('admits the node operator to none of them', () => {
    const admitting = changes
      .filter((route) => [route.auth.privilege].flat().some((privilege) => OPERATOR.includes(privilege)))
      .map((route) => `${route.method} ${route.path}`);
    expect(admitting).to.deep.equal([]);
  });
});
