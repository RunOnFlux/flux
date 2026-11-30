const { expect } = require('chai');
const sinon = require('sinon');
const routeTable = require('../../ZelBack/src/routeTableV1');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const { Privilege } = require('../../ZelBack/src/services/utils/privileges');

// A node's operator changes the machine outside FluxOS: through FluxOS they read
// their node and change nothing. Every route that changes a node is declared as
// a team change (auth.teamApproval), so none of those routes may admit the
// operator, whichever way the caller signed in.
describe('routes that change a node', () => {
  const changes = routeTable.filter((route) => route.auth.teamApproval);
  const OPERATOR = new Set([Privilege.NODE_OPERATOR, Privilege.NODE_OPERATOR_OR_FLUX_TEAM]);

  afterEach(() => sinon.restore());

  const response = () => {
    const res = {};
    ['json', 'status', 'send', 'end', 'write', 'setHeader', 'writeHead'].forEach((method) => {
      res[method] = sinon.stub().returns(res);
    });
    return res;
  };

  // Bodies for the handlers that validate theirs whole before asking for a privilege.
  const BODIES = {
    '/apps/appendbackuptask': { appname: '1', backup: [{ component: '1', backup: true }] },
    '/apps/appendrestoretask': { appname: '1', type: 'local', restore: [{ component: '1', restore: true }] },
  };

  // The privileges a route's handler asks for, refused, so the handler stops there;
  // null for a route this node does not serve (it answers 404 before any check).
  async function asked(route) {
    const verify = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
    // Every parameter present, so validation ahead of the privilege check passes.
    const filled = () => new Proxy({}, { get: (target, key) => (typeof key === 'string' ? '1' : undefined) });
    const req = {
      params: filled(),
      query: filled(),
      body: BODIES[route.path] ?? filled(),
      bodyBytes: 1,
      headers: { zelidauth: 'zelid=1Caller&loginPhrase=p&signature=s' },
      originalUrl: route.path,
    };
    const res = response();
    await route.module[route.fn](req, res);
    if (res.status.calledWith(404)) {
      verify.restore();
      return null;
    }
    const privileges = verify.getCalls().map((call) => call.args[0]);
    verify.restore();
    return privileges;
  }

  it('declares the node\'s changes as team changes', () => {
    expect(changes.length).to.be.greaterThan(30);
  });

  it('asks every one of them for a privilege that is not the node operator\'s', async () => {
    const wrong = [];
    for (const route of changes) {
      // eslint-disable-next-line no-await-in-loop
      const privileges = await asked(route);
      if (privileges === null) continue;
      if (!privileges.length) wrong.push(`${route.method} ${route.path}: asked for no privilege`);
      else if (privileges.some((p) => OPERATOR.has(p))) wrong.push(`${route.method} ${route.path}: admits the node operator (${privileges.join(', ')})`);
    }
    expect(wrong).to.deep.equal([]);
  });
});
