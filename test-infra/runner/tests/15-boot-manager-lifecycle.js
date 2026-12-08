import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { waitForDaemonReady, waitForBootSettled } from '../framework/wait.js';
import {
  clearAllNodeStatus,
} from '../framework/daemon-control.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const subnet = getSubnetConfig();

// Every fleet here is judged on a downtime the node measures across its own
// boot, so a node expires its locations exactly when a real node would.
const PRODUCTION_EXPIRIES = { fluxapps: PRODUCTION_LOCATION_EXPIRIES };

// The boot context (firstBoot / machineRebooted / cleanShutdown) is read from
// orchestrator:started, and what boot decided for the apps from boot:settled's
// `decision`, which each block's before() waits for. A lone node's app database
// is ready only once its state sync falls back, which it checks at each block,
// so a block that expects boot to reconcile runs the ticker.


// Suite 1: FluxOS-only restart (bootContext='running')
//
// The FluxOS process restarted but the machine did NOT reboot. There is no skip/fast-path:
// reconcileAppsOnBoot runs on every boot (71588a001 removed the machineRebooted gate so a
// container that exited while FluxOS was down still gets restarted), so the boot path here
// is identical to a machine reboot and settles via the same daemon->confirm->db->reconcile
// sequence (hence the same ~50s settle window as the 'rebooted' suite below). This suite
// therefore only asserts what is UNIQUE to a FluxOS-only restart: the boot context is
// detected as machineRebooted=false and, with near-zero downtime, locations are not expired
// (apps are not removed) — the cleanShutdown=false branch that suite 19 doesn't cover.
// Exited-container recovery / running-container-not-bounced is covered by suites 23 and 40.

describe('Boot manager: FluxOS-only restart', function () {
  let env;
  let settled;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(120000);
    env = await createTestEnv({ hookCtx: this, configOverrides: PRODUCTION_EXPIRIES, nodes: 1, tickerAutostart: true, bootContext: 'running' });
    await waitForDaemonReady(env.clients[0]);
    settled = await waitForBootSettled(env.clients[0], 50000);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('detects machineRebooted=false', async function () {
    this.timeout(10000);
    const event = await env.clients[0].waitForEvent('orchestrator:started', () => true, 5000);
    expect(event.data.bootContext.machineRebooted).to.equal(false);
  });

  it('reconciles its apps rather than expiring its locations (near-zero downtime)', function () {
    expect(settled.data.decision).to.equal('reconciled');
  });
});

// Suite 2: Machine reboot with clean shutdown (bootContext='rebooted')

describe('Boot manager: machine reboot with clean shutdown', function () {
  let env;
  let settled;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(120000);
    env = await createTestEnv({ hookCtx: this, configOverrides: PRODUCTION_EXPIRIES, nodes: 1, tickerAutostart: true, bootContext: 'rebooted' });
    await waitForDaemonReady(env.clients[0]);
    settled = await waitForBootSettled(env.clients[0], 50000);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('should detect machineRebooted=true with cleanShutdown=true', async function () {
    this.timeout(10000);
    const event = await env.clients[0].waitForEvent('orchestrator:started', () => true, 5000);
    expect(event.data.bootContext.machineRebooted).to.equal(true);
    expect(event.data.bootContext.cleanShutdown).to.equal(true);
    expect(event.data.bootContext.firstBoot).to.equal(false);
  });

  it('reconciles its apps rather than expiring its locations (downtime within the SIGTERM window)', function () {
    expect(settled.data.decision).to.equal('reconciled');
  });
});

// Suite 3: First boot (no heartbeat)

describe('Boot manager: first boot', function () {
  let env;
  let settled;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(120000);
    env = await createTestEnv({ hookCtx: this, configOverrides: PRODUCTION_EXPIRIES, nodes: 1, tickerAutostart: true, bootContext: 'firstBoot' });
    await waitForDaemonReady(env.clients[0]);
    settled = await waitForBootSettled(env.clients[0], 50000);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('should detect firstBoot=true', async function () {
    this.timeout(10000);
    const event = await env.clients[0].waitForEvent('orchestrator:started', () => true, 5000);
    expect(event.data.bootContext.firstBoot).to.equal(true);
    expect(event.data.bootContext.machineRebooted).to.equal(true);
  });

  it('waits for sync and reconciles its apps, with no locations to expire', function () {
    expect(settled.data.decision).to.equal('reconciled');
  });
});

// Suite 4: fluxd never answers at boot
//
// Boot gives fluxd until its deadline (bootDeadlineMs from FluxOS's start) to be
// ready and name this node's collateral; a fluxd that answers nothing does neither,
// so boot's deadline holds the node out of service, naming both, and boot leaves
// the apps to the removal that hold starts.

describe('Boot manager: fluxd never answers', function () {
  let env;
  let settled;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(120000);
    env = await createTestEnv({ hookCtx: this, configOverrides: PRODUCTION_EXPIRIES, nodes: 1, tickerAutostart: false, bootContext: 'rebooted', rpcFailures: [subnet.nodeIp(1)] });
    settled = await waitForBootSettled(env.clients[0], 120000);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('is held out of service by its boot deadline, naming fluxd, and boot leaves its apps to that removal', async function () {
    expect(settled.data.decision).to.equal('outOfService');
    const { data: dos } = await env.clients[0].getDOSState();
    expect(dos.dosState).to.equal(100);
    expect(dos.dosMessage).to.match(/^boot did not meet fluxd naming this node's collateral, fluxd ready\b/);
  });
});

// Suite 4b: fluxd names the collateral and never finishes loading
//
// A fluxd loading its chain answers getfluxnodestatus with LOADING_CHAIN and the
// collateral, and every other call with -28: the node knows who it is, but fluxd
// is not ready by boot's deadline, so the node is held out of service naming
// fluxd ready and not the collateral.

describe('Boot manager: fluxd still loading its chain', function () {
  let env;
  let settled;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(120000);
    env = await createTestEnv({
      hookCtx: this,
      configOverrides: PRODUCTION_EXPIRIES,
      nodes: 1,
      tickerAutostart: false,
      bootContext: 'rebooted',
      rpcFailures: [{ ip: subnet.nodeIp(1), namesCollateral: true }],
    });
    settled = await waitForBootSettled(env.clients[0], 120000);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('is held out of service by its boot deadline for fluxd not being ready, its collateral known', async function () {
    expect(settled.data.decision).to.equal('outOfService');
    const { data: dos } = await env.clients[0].getDOSState();
    expect(dos.dosMessage).to.match(/^boot did not meet fluxd ready\b/);
    expect(dos.dosMessage, 'the collateral fluxd named').to.not.match(/collateral/);
  });
});

// Suite 5: Not confirmed at boot

describe('Boot manager: not confirmed', function () {
  let env;
  let settled;
  dumpLogsOnFailure(() => env);

  before(async function () {
    this.timeout(120000);
    env = await createTestEnv({ hookCtx: this, configOverrides: PRODUCTION_EXPIRIES,
      nodes: 1,
      tickerAutostart: false,
      bootContext: 'rebooted',
      nodeStatusOverrides: { [subnet.nodeIp(1)]: 'EXPIRED' },
    });
    settled = await waitForBootSettled(env.clients[0], 60000);
  });

  afterTeardown(async function () {
    await clearAllNodeStatus();
    await env?.teardown();
  });

  it('removes all apps when the node is not confirmed at boot', function () {
    expect(settled.data.decision).to.equal('notConfirmed');
  });
});

// Suite 6: Stale shutdownReason clearing — sigterm → boot → clear → kill → boot → unclean

describe('Boot manager: shutdownReason sequence', function () {
  describe('clean shutdown (SIGTERM writes shutdownReason)', function () {
    let env;
    dumpLogsOnFailure(() => env);

    before(async function () {
      this.timeout(120000);
      env = await createTestEnv({ hookCtx: this, configOverrides: PRODUCTION_EXPIRIES, nodes: 1, tickerAutostart: false, bootContext: 'rebooted' });
      await waitForDaemonReady(env.clients[0]);
    });

    afterTeardown(async function () {
      await env?.teardown();
    });

    it('should detect cleanShutdown=true on boot after SIGTERM', async function () {
      this.timeout(60000);
      const event = await env.clients[0].waitForEvent('orchestrator:started', () => true, 50000);
      expect(event.data.bootContext.cleanShutdown).to.equal(true);
      expect(event.data.bootContext.machineRebooted).to.equal(true);
    });
  });

  describe('unclean shutdown (no shutdownReason in heartbeat)', function () {
    let env;
    dumpLogsOnFailure(() => env);

    before(async function () {
      this.timeout(120000);
      env = await createTestEnv({ hookCtx: this, configOverrides: PRODUCTION_EXPIRIES,
        nodes: 1,
        tickerAutostart: false,
        bootContext: { lastAliveAgoMs: 60000, machineBootId: 'old-boot-id' },
      });
      await waitForDaemonReady(env.clients[0]);
    });

    afterTeardown(async function () {
      await env?.teardown();
    });

    it('should detect cleanShutdown=false when shutdownReason absent', async function () {
      this.timeout(60000);
      const event = await env.clients[0].waitForEvent('orchestrator:started', () => true, 50000);
      expect(event.data.bootContext.cleanShutdown).to.equal(false);
      expect(event.data.bootContext.machineRebooted).to.equal(true);
    });
  });
});
