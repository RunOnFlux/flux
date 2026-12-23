// The harness firewall switch: a firewalled node boots with ufw active as its
// install leaves it, and FluxOS then adds its own rules on top. A legacy node
// gets the legacy installer's baseline, an Arcane node the ISO's, and a node the
// switch does not name keeps ufw off.
//
// FluxOS's own rules are what make the switch worth having: each firewalled node
// must end up with a rule only FluxOS writes, so a firewall that came up but that
// FluxOS never saw as active fails here.
//
// The Arcane node boots with FluxOS held, so its firewall is read as the ISO leaves
// it before FluxOS changes it: the ISO limits SSH on port 22, and FluxOS allows it.
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { execInContainer, restartFluxos } from '../framework/container.js';
import { BUSYBOX_BIN } from '../framework/registry-helper.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { waitFor } from '../framework/wait.js';
import { authenticate } from '../auth.js';
import { fluxTeamKey } from '../framework/keys.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const LEGACY = 0;
const ARCANE = 1;
const UNFIREWALLED = 2;

// apiport 16127 - 5
const FLUXADM_PORT = 16122;
const FLUXOS_RULES_TIMEOUT_MS = 180000;
// The helper FluxOS ships, and the root-owned copy root runs (utils/ufwHelper.js).
const SHIPPED_HELPER = '/flux/helpers/ufw/apply-node-firewall.py';
const INSTALLED_HELPER = '/usr/local/lib/fluxos/apply-node-firewall.py';

describe('2501 firewalled nodes', function suite() {
  this.timeout(600000);

  let env;
  let arcaneBaseline;
  dumpLogsOnFailure(() => env);

  async function ufwStatus(index) {
    const { stdout } = await execInContainer(env.clients[index].container, 'ufw status verbose; true');
    return stdout;
  }

  // ufw's own record of a node's rules, one `ufw ...` command per rule.
  async function rulesAdded(index) {
    const { stdout } = await execInContainer(env.clients[index].container, 'ufw show added; true');
    return stdout.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('ufw '));
  }
  const isOutbound = (rule) => /^ufw (allow|deny|reject|limit) out\b/.test(rule);

  // Holds ufw's lock as every ufw command takes it, from a process of its own
  // in the node, until releaseUfwLock.
  async function holdUfwLock(index) {
    await execInContainer(env.clients[index].container, [
      'setsid python3 -c \'import fcntl, time; f = open("/run/ufw.lock", "w"); fcntl.lockf(f, fcntl.LOCK_EX); open("/tmp/ufw-lock-held", "w").close(); time.sleep(3600)\' >/dev/null 2>&1 & echo $! > /tmp/ufw-lock.pid',
      'for i in $(seq 1 100); do [ -e /tmp/ufw-lock-held ] && break; sleep 0.1; done',
      'test -e /tmp/ufw-lock-held',
    ].join('; '));
  }
  const releaseUfwLock = (index) => execInContainer(env.clients[index].container, 'kill "$(cat /tmp/ufw-lock.pid)"; rm -f /tmp/ufw-lock-held /tmp/ufw-lock.pid');

  // Published once FluxOS has applied its rules to an active firewall.
  const firewallAdjusted = (index) => env.clients[index].waitForEvent('firewall:adjusted', () => true, FLUXOS_RULES_TIMEOUT_MS);

  before(async function hook() {
    // The fleet is never peered, so no node could sync its app state: every node is
    // synced from the start, or each would be out of service at boot's deadline.
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      legacyNodes: [LEGACY],
      firewall: [LEGACY, ARCANE],
      tickerAutostart: false,
      syncedNodes: [0, 1, 2],
      fluxosHeldNodes: [ARCANE],
    });
    arcaneBaseline = await ufwStatus(ARCANE);
    await env.releaseNode(ARCANE);
  });

  afterTeardown(async () => {
    await env?.teardown();
  });

  it('boots a legacy node with the legacy installer\'s firewall', async () => {
    const status = await ufwStatus(LEGACY);
    expect(status).to.match(/^Status: active$/m);
    expect(status).to.match(/^Default: deny \(incoming\), allow \(outgoing\)/m);
    expect(status).to.match(/^22\/tcp\s+ALLOW IN\s+Anywhere\s*$/m);
    expect(status).to.match(/^16100:16199\/tcp\s+ALLOW IN\s+Anywhere\s*$/m);
    expect(status, 'without openssh-server there is no OpenSSH profile to limit').to.not.match(/OpenSSH/);
  });

  it('boots an Arcane node with the ISO\'s firewall', async () => {
    const status = arcaneBaseline;
    expect(status).to.match(/^Status: active$/m);
    expect(status).to.match(/^Default: deny \(incoming\), allow \(outgoing\), deny \(routed\)$/m);
    expect(status).to.match(/^22\/tcp \(OpenSSH\)\s+LIMIT IN\s+Anywhere\s*$/m);
    expect(status, 'the legacy installer\'s port range is not the ISO\'s').to.not.match(/16100:16199/);
  });

  it('allows SSH on port 22 of the Arcane node, where the ISO limits it', async () => {
    await firewallAdjusted(ARCANE);
    // `ufw status` prints ufw's record; the kernel's chains are what admit a packet.
    // A limit is three port 22 rules through ufw's limit chains, an allow one ACCEPT.
    const { stdout: chains } = await execInContainer(env.clients[ARCANE].container, 'iptables -S ufw-user-input; echo ---; ip6tables -S ufw6-user-input');
    const port22Targets = (chain) => chain.split('\n')
      .filter((line) => /--dport 22( |$)/.test(line))
      .map((line) => (line.match(/ -j (\S+)$/) || [null, 'none'])[1]);
    const [v4, v6] = chains.split('---');
    expect(port22Targets(v4), 'the live IPv4 rules for port 22').to.deep.equal(['ACCEPT']);
    expect(port22Targets(v6), 'the live IPv6 rules for port 22').to.deep.equal(['ACCEPT']);

    const status = await ufwStatus(ARCANE);
    expect(status).to.match(/^22\/tcp \(OpenSSH\)\s+ALLOW IN\s+Anywhere\s*$/m);
    expect(status).to.match(/^22\/tcp \(OpenSSH \(v6\)\)\s+ALLOW IN\s+Anywhere \(v6\)\s*$/m);
    expect(status.split('\n').filter((line) => /OpenSSH/.test(line) && /LIMIT/.test(line)), 'OpenSSH limits left').to.deep.equal([]);
    expect(status.split('\n').filter((line) => /\(OpenSSH( \(v6\))?\)/.test(line)), 'one OpenSSH rule a family').to.have.lengthOf(2);
  });

  // A file capability on the image's node would be written to an ArcaneOS node's
  // overlay, where it hides the node of every later image.
  it('gives node the capability to bind privileged ports on the legacy node and none on the Arcane node', async () => {
    const fileCapability = async (index) => (await execInContainer(env.clients[index].container, 'getcap "$(readlink -f "$(command -v node)")"')).stdout.trim();
    const decided = async (index) => (await env.clients[index].waitForEvent('privilegedPorts:decided', () => true, FLUXOS_RULES_TIMEOUT_MS)).data.fileCapability;

    expect(await decided(LEGACY), 'the canary: FluxOS sets it on the legacy node').to.equal('set');
    expect(await fileCapability(LEGACY)).to.match(/cap_net_bind_service=ep/);
    expect(await decided(ARCANE)).to.equal('skipped');
    expect(await fileCapability(ARCANE), 'node\'s file capability on the Arcane node').to.equal('');
  });

  it('lets FluxOS add its own rules on both', async () => {
    // eslint-disable-next-line no-restricted-syntax
    for (const index of [LEGACY, ARCANE]) {
      // eslint-disable-next-line no-await-in-loop
      await firewallAdjusted(index);
      // Port 80 inbound is opened by FluxOS's adjustFirewall and by neither baseline.
      // eslint-disable-next-line no-await-in-loop
      expect(await ufwStatus(index), `FluxOS's own rules on node ${index}`).to.match(/^80\s+ALLOW IN\s+Anywhere\s*$/m);
    }
  });

  // The FluxOS tree belongs to the node's FluxOS user (uid 1000), as on a legacy node.
  // ufw warns whenever root runs a program another user owns, so root runs a
  // root-owned copy of the helper, outside the tree.
  it('runs the ufw helper from a root-owned copy outside the FluxOS tree, which ufw does not warn about', async () => {
    // eslint-disable-next-line no-restricted-syntax
    for (const index of [LEGACY, ARCANE]) {
      // eslint-disable-next-line no-await-in-loop
      await firewallAdjusted(index);
      const inNode = (command) => execInContainer(env.clients[index].container, command);
      // eslint-disable-next-line no-await-in-loop
      const { stdout: owners } = await inNode(`stat -c '%U %a %n' ${INSTALLED_HELPER} ${SHIPPED_HELPER}`);
      const [installed, shipped] = owners.trim().split('\n');
      expect(installed, `the installed copy on node ${index}`).to.equal(`root 755 ${INSTALLED_HELPER}`);
      expect(shipped.split(' ')[0], `the shipped helper's owner on node ${index}, the condition under test`).to.not.equal('root');
      // eslint-disable-next-line no-await-in-loop
      expect((await inNode(`cmp ${INSTALLED_HELPER} ${SHIPPED_HELPER}`)).exitCode, 'the copy is the shipped helper').to.equal(0);

      const run = (helper) => inNode(`python3 ${helper} --wait 30 --command '["status"]' 2>&1 >/dev/null`);
      // eslint-disable-next-line no-await-in-loop
      const fromTree = await run(SHIPPED_HELPER);
      expect(fromTree.stdout, `the canary: ufw warns when root runs the shipped helper on node ${index}`).to.match(/WARN: uid is 0 but '[^']*' is owned by 1000/);
      // eslint-disable-next-line no-await-in-loop
      const fromCopy = await run(INSTALLED_HELPER);
      expect(fromCopy.stdout, `ufw's warnings running the installed copy on node ${index}`).to.not.match(/uid is 0/);
    }
  });

  it('leaves no outbound rule once FluxOS has run, the default allow governing outbound', async () => {
    const { data } = await firewallAdjusted(LEGACY);
    expect(data.outboundRemoved, 'the legacy installer\'s outbound rules removed').to.be.above(0);
    await firewallAdjusted(ARCANE);
    // eslint-disable-next-line no-restricted-syntax
    for (const index of [LEGACY, ARCANE]) {
      // eslint-disable-next-line no-await-in-loop
      const status = await ufwStatus(index);
      expect(status).to.match(/^Default: [^\n]*allow \(outgoing\)/m);
      expect(status.split('\n').filter((line) => /\bOUT\b/.test(line)), `outbound rules on node ${index}`).to.deep.equal([]);
    }
  });

  it('opens the maintenance port by its FluxadmSSH profile on the Arcane node only', async () => {
    await firewallAdjusted(ARCANE);
    await firewallAdjusted(LEGACY);
    expect(await ufwStatus(ARCANE)).to.match(new RegExp(`^${FLUXADM_PORT}/tcp \\(FluxadmSSH\\)\\s+ALLOW IN`, 'm'));
    expect(await ufwStatus(LEGACY)).to.not.match(/FluxadmSSH/);
  });

  it('keeps ufw off on a node the switch does not name', async () => {
    expect(await ufwStatus(UNFIREWALLED)).to.match(/^Status: inactive$/m);
  });

  it('removes every outbound rule ufw writes and keeps every inbound and route rule as it was', async () => {
    const node = env.clients[LEGACY];
    await firewallAdjusted(LEGACY);
    // Outbound: plain (with its v6 twin), on an interface (with its twin), with a
    // comment, and v6 only - six tuples across the two rules files.
    const seeded = await execInContainer(node.container, [
      'ufw allow out 8080',
      'ufw allow out on eth0 to any port 443',
      "ufw deny out to 10.0.0.0/8 comment 'operator'",
      'ufw allow out to 2001:db8::1 port 53',
      'ufw allow in on eth0 to any port 4100',
      "ufw allow 4101 comment 'inbound'",
      'ufw route allow in on eth0 out on eth0 to any port 4102',
      // the form FluxOS opens an app port in
      'ufw allow proto tcp from 0.0.0.0/0 to any port 4103',
    ].join(' && '));
    expect(seeded.exitCode, seeded.output).to.equal(0);
    const before = await rulesAdded(LEGACY);
    expect(before.filter(isOutbound), 'the seeded outbound rules').to.have.lengthOf(4);
    // The inbound and route rules seeded here. Other code opens and closes rules of
    // its own meanwhile - an app port being tested - so a rule listed at this moment
    // can be one its owner is about to delete.
    const kept = before.filter((rule) => !isOutbound(rule) && /\b410[0-3]\b/.test(rule));
    expect(kept, 'the seeded inbound and route rules').to.have.lengthOf(4);
    expect(kept.some((rule) => rule.startsWith('ufw route ')), 'a route rule to keep').to.equal(true);

    const afterId = node.getLastEventId();
    await restartFluxos(node.container);
    const { data } = await node.waitForEvent('firewall:adjusted', () => true, FLUXOS_RULES_TIMEOUT_MS, { afterId });

    expect(data.outboundRemoved).to.equal(6);
    expect(data.appliedBy, 'the rules applied through ufw\'s library, under one lock').to.equal('library');
    const after = await rulesAdded(LEGACY);
    expect(after.filter(isOutbound), 'outbound rules left').to.deep.equal([]);
    const missing = kept.filter((rule) => !after.includes(rule));
    expect(JSON.stringify(missing), 'inbound and route rules gone').to.equal('[]');
    // The live firewall, not only ufw's record of it.
    const { stdout: chains } = await execInContainer(node.container, 'iptables -S ufw-user-output; ip6tables -S ufw6-user-output; iptables -S ufw-user-input; iptables -S ufw-user-forward');
    expect(chains.split('\n').filter((line) => /-A ufw6?-user-output /.test(line)), 'live outbound rules').to.deep.equal([]);
    expect(chains).to.match(/-A ufw-user-input -i eth0 -p tcp -m tcp --dport 4100 -j ACCEPT/);
    expect(chains).to.match(/-A ufw-user-forward -i eth0 -o eth0 -p tcp -m tcp --dport 4102 -j ACCEPT/);
  });

  it('waits for ufw\'s lock, and a ufw command run meanwhile still lands', async () => {
    const node = env.clients[LEGACY];
    await execInContainer(node.container, 'ufw allow out 8081');
    await holdUfwLock(LEGACY);

    const afterId = node.getLastEventId();
    try {
      await restartFluxos(node.container);
      // An operator's ufw command, queued on the same lock.
      await execInContainer(node.container, 'setsid sh -c \'ufw allow 4242 > /tmp/ufw-4242.out 2>&1; echo exit=$? >> /tmp/ufw-4242.out\' >/dev/null 2>&1 &');
      await new Promise((resolve) => { setTimeout(resolve, 5000); });
      const { stdout: waiting } = await execInContainer(node.container, 'cat /tmp/ufw-4242.out 2>/dev/null; true');
      expect(waiting, 'the queued ufw command ran with the lock held').to.equal('');
      expect(node.getEventBuffer().filter((event) => event.id > afterId && event.event === 'firewall:adjusted'), 'FluxOS adjusted with the lock held').to.deep.equal([]);
    } finally {
      await releaseUfwLock(LEGACY);
    }
    await node.waitForEvent('firewall:adjusted', () => true, FLUXOS_RULES_TIMEOUT_MS, { afterId });
    // FluxOS runs its ufw commands one at a time: a boot command waiting on a lock
    // taken from here on would hold back the next test's change behind it.
    await node.waitForEvent('firewall:purged', () => true, FLUXOS_RULES_TIMEOUT_MS, { afterId });
    await node.waitForEvent('boot:settled', () => true, FLUXOS_RULES_TIMEOUT_MS, { afterId });
    const { stdout: queued } = await execInContainer(node.container, 'for i in $(seq 1 100); do grep -q exit= /tmp/ufw-4242.out && break; sleep 0.2; done; cat /tmp/ufw-4242.out');
    expect(queued).to.match(/exit=0/);
    const rules = await rulesAdded(LEGACY);
    expect(rules, 'the queued rule').to.include('ufw allow 4242');
    expect(rules.filter(isOutbound), 'outbound rules left').to.deep.equal([]);
  });

  // The ufw command reads the rules and only then waits for ufw's lock. FluxOS
  // reads them once it holds the lock, so a change FluxOS makes while another
  // process holds the lock keeps what that process wrote under it.
  it('keeps a rule another process adds under ufw\'s lock while a FluxOS change waits on it', async () => {
    const node = env.clients[LEGACY];
    const fluxosPort = 31955;
    const holderPort = 4343;
    // Holds the lock, waits to be told to go, adds a rule through ufw's
    // library, the code the ufw command runs, and releases the lock on exit.
    const holder = [
      'import fcntl, gettext, os, time',
      'f = open("/run/ufw.lock", "w")',
      'fcntl.lockf(f, fcntl.LOCK_EX)',
      'open("/tmp/ufw-holder-held", "w").close()',
      'while not os.path.exists("/tmp/ufw-holder-go"): time.sleep(0.1)',
      'gettext.install("ufw")',
      'import ufw.frontend',
      `p = ufw.frontend.parse_command(["ufw", "allow", "${holderPort}"])`,
      'ui = ufw.frontend.UFWFrontend(False)',
      'print(ui.do_action(p.action, p.data["rule"], p.data["iptype"], False), flush=True)',
    ].join('\n');
    // One command per line: a backgrounded command cannot be followed by ';'.
    const started = await execInContainer(node.container, [
      'rm -f /tmp/ufw-holder-held /tmp/ufw-holder-go',
      `printf '%s\\n' '${holder.replace(/'/g, "'\\''")}' > /tmp/ufw-holder.py`,
      'setsid python3 /tmp/ufw-holder.py > /tmp/ufw-holder.out 2>&1 &',
      'for i in $(seq 1 100); do [ -e /tmp/ufw-holder-held ] && break; sleep 0.1; done',
      'test -e /tmp/ufw-holder-held',
    ].join('\n'));
    expect(started.exitCode, `fixture: the lock holder did not start: ${started.output}`).to.equal(0);

    const auth = await authenticate(node.url, fluxTeamKey());
    const opened = fetch(`${node.url}/flux/allowport/${fluxosPort}`, { headers: { zelidauth: auth.zelidauth } }).then((res) => res.json());
    // A FluxOS change is under way and waiting on the lock; a ufw command has
    // read the rules by now. FluxOS runs its ufw commands one at a time, so the
    // change waiting may be one of its own (the availability check's test port)
    // with this one queued behind it.
    try {
      await waitFor(async () => (await execInContainer(node.container, 'pgrep -f "apply-node-firewal[l]"')).exitCode === 0, {
        timeout: 30000, interval: 200, label: 'a FluxOS ufw change waiting on the lock',
      });
      await new Promise((resolve) => { setTimeout(resolve, 2000); });
    } finally {
      await execInContainer(node.container, 'touch /tmp/ufw-holder-go');
    }

    const answer = await opened;
    expect(answer.status, JSON.stringify(answer)).to.equal('success');
    const { stdout: held } = await execInContainer(node.container, 'cat /tmp/ufw-holder.out');
    expect(held, 'the holder\'s rule').to.match(/Rule added/);
    const rules = await rulesAdded(LEGACY);
    expect(rules, 'FluxOS\'s rule').to.include(`ufw allow ${fluxosPort}`);
    expect(rules, 'the rule added under the lock while FluxOS waited').to.include(`ufw allow ${holderPort}`);
  });

  it('leaves the firewall as it is and boots on when ufw\'s lock stays held, and adjusts it at the next start', async () => {
    const node = env.clients[LEGACY];
    await execInContainer(node.container, 'ufw allow out 8082');
    await holdUfwLock(LEGACY);

    const lockedId = node.getLastEventId();
    try {
      await restartFluxos(node.container);
      await node.waitForEvent('firewall:locked', () => true, FLUXOS_RULES_TIMEOUT_MS, { afterId: lockedId });
      await node.waitForEvent('boot:settled', () => true, FLUXOS_RULES_TIMEOUT_MS, { afterId: lockedId });
      expect(node.getEventBuffer().filter((event) => event.id > lockedId && event.event === 'firewall:adjusted')).to.deep.equal([]);
      // Read from ufw's rules file: a ufw command would wait on the lock held here.
      const { stdout: tuples } = await execInContainer(node.container, 'grep -c "^### tuple ### allow any 8082 0.0.0.0/0 any 0.0.0.0/0 out$" /etc/ufw/user.rules; true');
      expect(tuples.trim(), 'the firewall as it was').to.equal('1');
    } finally {
      await releaseUfwLock(LEGACY);
    }
    const afterId = node.getLastEventId();
    await restartFluxos(node.container);
    await node.waitForEvent('firewall:adjusted', () => true, FLUXOS_RULES_TIMEOUT_MS, { afterId });
    expect((await rulesAdded(LEGACY)).filter(isOutbound), 'outbound rules left').to.deep.equal([]);
  });

  // The state a node boots into when /etc/default/ufw was left empty: ufw-init
  // refuses to start, so no ufw chain is loaded and INPUT accepts everything.
  it('restores an emptied ufw defaults file and its firewall when FluxOS next starts', async () => {
    const node = env.clients[LEGACY];
    const inputChain = async () => (await execInContainer(node.container, 'iptables -S INPUT')).stdout;
    await execInContainer(node.container, '/lib/ufw/ufw-init flush-all >/dev/null 2>&1; : > /etc/default/ufw; iptables -P INPUT ACCEPT; ip6tables -P INPUT ACCEPT');
    const { stdout: broken } = await execInContainer(node.container, 'ufw status 2>&1; true');
    expect(broken, 'ufw must be broken before FluxOS starts').to.match(/Missing policy/);
    expect(await inputChain()).to.not.match(/ufw-/);

    // Every change made in /etc/default while FluxOS repairs the file: one line
    // per event, its letters, the directory, and the file it touched.
    await node.container.copyFilesToContainer([{ source: BUSYBOX_BIN, target: '/usr/local/bin/busybox', mode: 0o755 }]);
    await execInContainer(node.container, '/usr/local/bin/busybox inotifyd - /etc/default:cwnydm > /tmp/etc-default-events 2>&1 & echo $! > /tmp/etc-default-watch.pid');

    const afterId = node.getLastEventId();
    await restartFluxos(node.container);
    const { data } = await node.waitForEvent('firewall:defaultsWritten', () => true, FLUXOS_RULES_TIMEOUT_MS, { afterId });

    const { stdout: events } = await execInContainer(node.container, 'kill "$(cat /tmp/etc-default-watch.pid)"; cat /tmp/etc-default-events');
    const touching = (file) => events.split('\n').map((line) => line.split('\t')).filter((fields) => fields[2] === file).map((fields) => fields[0]);
    expect(touching('ufw'), `/etc/default/ufw must change only by a rename into place:\n${events}`).to.deep.equal(['y']);
    expect(touching('ufw.flux-new'), `the repair was not seen staging its copy:\n${events}`).to.include('n');

    expect(data.restored).to.equal(true);
    const { stdout: md5 } = await execInContainer(node.container, 'md5sum /etc/default/ufw');
    expect(md5.split(' ')[0], 'the file the ufw package ships').to.equal('a921dd9d167380b04de4bc911915ea44');
    expect(await ufwStatus(LEGACY)).to.match(/^Status: active$/m);
    const input = await inputChain();
    expect(input).to.match(/^-P INPUT DROP$/m);
    expect(input).to.match(/^-A INPUT -j ufw-before-input$/m);
  });

  // The shipped helper changes only with a FluxOS update, which restarts FluxOS,
  // so the copy is installed once per start: a copy that cannot be installed is
  // reported once, and every ufw change until the next start runs the shipped
  // helper.
  it('installs the helper copy once per start, and reports one that cannot be installed once', async () => {
    const node = env.clients[LEGACY];
    const inNode = (command) => execInContainer(node.container, command);
    const NOT_INSTALLED = 'ufw helper not installed at';
    const reported = async () => Number((await inNode(`grep -c '${NOT_INSTALLED}' /flux/error.log; true`)).stdout.trim() || 0);
    const ports = [31961, 31962];

    // A file where the copy's directory goes: the install fails.
    await inNode('rm -rf /usr/local/lib/fluxos && touch /usr/local/lib/fluxos');
    const before = await reported();
    const afterId = node.getLastEventId();
    await restartFluxos(node.container);
    await node.waitForEvent('firewall:adjusted', () => true, FLUXOS_RULES_TIMEOUT_MS, { afterId });

    const auth = await authenticate(node.url, fluxTeamKey());
    // eslint-disable-next-line no-restricted-syntax
    for (const port of ports) {
      // eslint-disable-next-line no-await-in-loop
      const answer = await fetch(`${node.url}/flux/allowport/${port}`, { headers: { zelidauth: auth.zelidauth } }).then((res) => res.json());
      expect(answer.status, JSON.stringify(answer)).to.equal('success');
    }
    // The canary: each change ran, through the shipped helper.
    const rules = await rulesAdded(LEGACY);
    ports.forEach((port) => expect(rules, `the rule FluxOS added for ${port}`).to.include(`ufw allow ${port}`));
    expect(await reported() - before, 'reports of the copy not installed, over a start and two ufw changes').to.equal(1);

    await inNode('rm -f /usr/local/lib/fluxos');
    const reinstalledId = node.getLastEventId();
    await restartFluxos(node.container);
    await node.waitForEvent('firewall:adjusted', () => true, FLUXOS_RULES_TIMEOUT_MS, { afterId: reinstalledId });
    const { stdout: owner } = await inNode(`stat -c '%U %a %n' ${INSTALLED_HELPER}`);
    expect(owner.trim(), 'the copy, installed at the next start').to.equal(`root 755 ${INSTALLED_HELPER}`);
  });
});
