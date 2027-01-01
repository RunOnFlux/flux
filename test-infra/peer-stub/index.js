const http = require('http');
const net = require('net');
const { WebSocketServer, WebSocket } = require('ws');
const { signAsync } = require('@noble/secp256k1');
const { sha256 } = require('@noble/hashes/sha2');
const crypto = require('crypto');
// FluxOS's own, as the node image ships it (see Dockerfile).
const linkCrypto = require('./linkCrypto');
const peerCodec = require('./peerCodec');

if (process.env.FLUX_TEST_HARNESS !== 'true') {
  console.error('FLUX_TEST_HARNESS=true is required. This stub must only run inside the test harness.');
  process.exit(1);
}

const WS_PORT = Number(process.env.WS_PORT) || 16127;
const CONTROL_PORT = Number(process.env.CONTROL_PORT) || 16128;
const SILENT_APP_STATE_SYNC = process.env.SILENT_APP_STATE_SYNC === 'true';
// A PEER THAT ANSWERS WITH SOMETHING NOBODY CAN STAND BEHIND. The other way an
// answer fails: not silence, not a refusal, but bytes that arrive and do not
// verify. Every real responder signs correctly with its own key, so without
// this the fleet has no way to reach the path a node takes when a peer's
// envelope cannot be attributed to it.
const UNVERIFIABLE_APP_STATE_SYNC = process.env.UNVERIFIABLE_APP_STATE_SYNC === 'true';
// A PEER THAT ANSWERS A STATE SYNC WITH WHAT THE SUITE GIVES IT, signed as a real
// responder signs: each request type is answered in one message, done, holding
// the events set through /sync-answers (none until then).
const ANSWERING_APP_STATE_SYNC = process.env.ANSWERING_APP_STATE_SYNC === 'true';
// A PEER FROM BEFORE THE POLICY PROTOCOL. It advertises no policyBundle capability, so a node
// neither asks it for policy nor announces an adoption to it - the state of every peer on a
// node in the first wave of a rollout.
const POLICY_UNAWARE = process.env.POLICY_UNAWARE === 'true';
const DIAL_TARGETS = (process.env.DIAL_TARGETS || '').split(',').filter(Boolean);
const { PRIVATE_KEY, PUBLIC_KEY, NODE_IP } = process.env;
// Speak as an Arcane node: advertise arcaneLink, authenticate each link and MAC
// what is sent on it. BENCH_URL is the fluxbench this stub asks for the
// node-auth encryption, as FluxOS asks its own.
const ARCANE_LINK = process.env.ARCANE_LINK === 'true';
const { BENCH_URL } = process.env;

if (!PRIVATE_KEY || !PUBLIC_KEY) {
  console.error('PRIVATE_KEY and PUBLIC_KEY env vars are required');
  process.exit(1);
}

// The first byte of a binary frame is its type. Only the four sync requests
// matter here, and each is answered with the stream it asks for.
const SYNC_REQUEST_RESPONSES = Object.freeze({
  0x20: 'fluxapptempsync',
  0x21: 'fluxapprunningsync',
  0x22: 'fluxappinstallingsync',
  0x23: 'fluxappinstallingerrorssync',
});

const messages = new Map();
// The nodes a loaded message is served to, by hash; a message not named here is served to every node.
const servedOnlyTo = new Map();
// Events this peer answers each sync request type with, by response type.
let syncAnswers = {};
let syncAnswersSent = 0;
// Each connection that has closed: the node's address and the close code it
// arrived with, which is the code the closing side chose.
const closes = [];

let connectionsReceived = 0;
let requestsReceived = 0;
let messagesServed = 0;
// What this peer answers a policy ask with, and how many it has answered. `null` is a peer
// that holds no policy at all, which is a real answer rather than silence.
let policyAnswer = { answers: false, seq: null };
let policyAsksAnswered = 0;
// Adoption announcements this peer has been sent. A node announces only to peers that
// advertise policyBundle, so this is zero for a POLICY_UNAWARE stub and the count is the
// only way a suite can see the difference.
let policyAnnouncementsReceived = 0;
let unverifiableResponsesSent = 0;
// Each fluxapprequest: { timestamp, from (the asking node's address), hashes, served }.
const requestLog = [];
// Each gossip hash a node asked this peer for, binary or JSON: { timestamp, from, hash }.
const hashRequests = [];

// What this peer answers when a node asks what it is holding, and when it was
// asked. The arrival times are the point: a node decides promotion for every
// folder in one monitor pass, so two arrivals milliseconds apart mean it asked
// once per folder rather than once for the pass.
let promotedFolders = { ready: true, folders: [] };
const promotedFolderRequests = [];

// The permanent message log this peer serves, one line of text per message, as a suite gave it:
// null until a suite gives one, and this peer then answers neither log route. Lines are served
// as written, so a suite can serve what no real node stores. A node asking for a height range gets every line whose message
// is paid in that range, and every line that names no height; the whole log is every line.
// `closing` false leaves the log by height without its closing line, as a log cut short. Each ask
// is recorded with what it was answered.
let messageLog = null;
const messageLogRequests = [];

// The status this peer answers that question with. 200 is a peer that can answer
// it; anything else is a peer that cannot, and the one that matters is 404 -
// /apps/promotedfolders is new, so every node in the fleet answers 404 until it
// is upgraded. The fleet runs one image and can never be version-mixed, so
// without this a rollout is unreachable here and the asking node's handling of
// it can only ever be guessed at.
let promotedFoldersStatus = 200;

// Whether this peer answers that question AT ALL. A status - even 404 - is an
// answer, and the asking node reads any answer as proof the peer is alive. A
// peer whose FluxOS is down does not answer: the connection is refused. That is
// a different fact and the node treats it differently, so a suite that needs a
// holder which is alive but unanswerable has to be able to produce it.
let promotedFoldersRefuse = false;

// Whether this peer passes a port test WITHOUT connecting to the asker.
//
// This is what a shared public address looks like from the asker's side. Several
// Flux nodes commonly sit behind one router, which forwards each port to exactly
// one of them, so a peer probing the shared address can reach a sibling node's
// application while the asker's own test server sits unreached behind the same
// NAT. The peer is not lying and cannot tell: something genuinely answered.
//
// The stub cannot reproduce the NAT, but it can reproduce what the asker
// receives - a pass for a port the asker was never reached on - which is the
// only part of it the asker can act on.
let portProbeAnswersBlind = false;
// How many of the next reachability asks this peer drops without an answer, as
// a peer that cannot be reached in time does, and how many it has been asked.
let availabilityDropsLeft = 0;
let availabilityAsks = 0;

// Answers the port test with a reading that is NOT the asker's - what the asker
// receives when the router forwarded that port to a neighbour and a different
// application replied. The stub cannot reproduce the NAT; it reproduces what
// comes back through it, which is the only part the asker can act on.
// Refuse a port test as a node that cannot verify the asker does: an error that names no port.
let portProbeRefused = false;
// The port tests asked of this peer, and whether it lets each go without an answer.
let portProbesAsked = 0;
let portProbesDropped = false;
let portProbeAnswersForeign = false;

// The nodes currently connected to this peer. Held so the stub can SAY things
// rather than only answer them: a suite that needs a rival claim, a stale
// broadcast or a message a real node would never send gets a real peer sending
// it, signed and over the wire, instead of a row written behind the node's back.
const connectedNodes = new Set();
// Per socket: the link handshake's state, while ARCANE_LINK.
const links = new WeakMap();
let linksAuthenticated = 0;
let broadcastsSent = 0;

function hash256(data) {
  return sha256(sha256(data));
}

// Bitcoin's CompactSize: one byte below 253, then 0xfd + 2 bytes, 0xfe + 4.
function encodeVarint(n) {
  if (n < 253) return Buffer.from([n]);
  if (n <= 0xffff) {
    const buf = Buffer.alloc(3);
    buf[0] = 0xfd;
    buf.writeUInt16LE(n, 1);
    return buf;
  }
  const buf = Buffer.alloc(5);
  buf[0] = 0xfe;
  buf.writeUInt32LE(n, 1);
  return buf;
}

function btcMagicHash(message) {
  const prefix = Buffer.from('\x18Bitcoin Signed Message:\n', 'utf8');
  const messageBuffer = Buffer.from(message, 'utf8');
  const varint = encodeVarint(messageBuffer.length);
  return hash256(Buffer.concat([prefix, varint, messageBuffer]));
}

async function signBtcMessage(message, privkeyHex) {
  const hashBytes = btcMagicHash(message);
  const sig = await signAsync(hashBytes, privkeyHex, { lowS: true });
  const flag = 27 + sig.recovery + 4;
  const out = Buffer.alloc(65);
  out[0] = flag;
  Buffer.from(sig.toCompactRawBytes()).copy(out, 1);
  return out.toString('base64');
}

async function serialiseAndSignBroadcast(data) {
  const version = 1;
  const timestamp = Date.now();
  const message = JSON.stringify(data);
  const messageToSign = `${version}${message}${timestamp}`;
  const signature = await signBtcMessage(messageToSign, PRIVATE_KEY);
  return JSON.stringify({ version, timestamp, pubKey: PUBLIC_KEY, signature, data });
}

// A signed nonce or confirm, in the binary frame the link handshake travels in.
async function sendLinkFrame(ws, data) {
  ws.send(peerCodec.encodeLinkFrame(JSON.parse(await serialiseAndSignBroadcast(data))));
}

/**
 * A response that is correctly shaped and cannot be attributed to this peer.
 *
 * Signed over a payload one millisecond off the one it carries, so the
 * signature is a real signature of the right length made with the right key -
 * it simply is not a signature of this message. That is the shape a forgery
 * has on the wire, and it is what an envelope check has to catch. A random
 * string would be caught by the parse instead, which tests the parser.
 * @param {string} type The sync response type being answered.
 * @returns {Promise<string>} the wire frame.
 */
async function serialiseUnverifiableSyncResponse(type) {
  const version = 1;
  const timestamp = Date.now();
  const data = { type, messages: [], done: true };
  const message = JSON.stringify(data);
  const signature = await signBtcMessage(`${version}${message}${timestamp + 1}`, PRIVATE_KEY);
  return JSON.stringify({ version, timestamp, pubKey: PUBLIC_KEY, signature, data });
}

// One line on stdout per link event, which the failure dump keeps.
function linkLog(link, event) {
  console.log(`${new Date().toISOString()} link ${link?.peerIp ?? '?'}: ${event}`);
}

// Every text frame this stub sends goes through here: on an authenticated link
// it carries the link MAC and its number, as a node's would. The last sealed
// frame is kept for /replay-last-frame.
function sendTo(ws, frame) {
  const link = links.get(ws);
  if (!link?.authenticated) {
    ws.send(frame);
    return;
  }
  link.lastSealed = linkCrypto.sealFrame(link.sendKey, link.sendNumber, frame);
  link.sendNumber += 1;
  ws.send(link.lastSealed);
}

async function nodeAuthEncrypt(text) {
  const res = await fetch(BENCH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '1.0', id: 'link', method: 'encryptmessage', params: [linkCrypto.nodeAuthRequest(text)],
    }),
  });
  const { result } = await res.json();
  return JSON.parse(result).message;
}

// The name a node's link frame signs under, as linkCrypto.transcript takes it:
// its collateral in version 2, its public key in version 1.
function signerName(msg) {
  return msg.version === 2 ? msg.from : msg.pubKey;
}

// A link's handshake state before any nonce, for this stub's end of `ws`.
function freshLink(peerIp) {
  return {
    localNonce: crypto.randomBytes(32).toString('hex'),
    localSigner: PUBLIC_KEY,
    localIp: NODE_IP,
    peerIp,
    peerNonce: null,
    peerSigner: null,
    peerConfirm: null,
    sendKey: null,
    recvKey: null,
    sendNumber: 0,
    recvNumber: -1,
    lastSealed: null,
    authenticated: false,
    gaveUp: false,
    // The handshakes this socket has run, this one included.
    handshakes: 1,
  };
}

// The node's nonce: answer with this stub's own, derive the link's keys and send
// the confirm. The node opens the handshake as soon as it connects. As on an
// Arcane node, a nonce on a link the node gave up on starts a new handshake on
// the same socket.
async function handleLinkNonce(ws, msg) {
  let link = links.get(ws);
  if (link?.gaveUp && !link.authenticated && linkCrypto.isHex32(msg.data.nonce)) {
    const handshakes = link.handshakes + 1;
    link = { ...freshLink(link.peerIp), handshakes };
    links.set(ws, link);
    linkLog(link, `a new handshake on the same socket (${handshakes})`);
  }
  if (!link || link.peerNonce || !linkCrypto.isHex32(msg.data.nonce)) {
    linkLog(link, `nonce ignored (${!link ? 'no link state' : link.peerNonce ? 'a nonce is already held' : 'malformed'})`);
    return;
  }
  link.peerNonce = msg.data.nonce;
  link.peerSigner = signerName(msg);
  linkLog(link, 'nonce received');
  await sendLinkFrame(ws, { type: linkCrypto.NONCE_TYPE, version: 1, nonce: link.localNonce });
  const secret = await nodeAuthEncrypt(linkCrypto.transcript(link));
  Object.assign(link, linkCrypto.directionKeys(secret, link.localNonce, link.peerNonce));
  linkLog(link, 'keys derived');
  await sendLinkFrame(ws, { type: linkCrypto.CONFIRM_TYPE, version: 1, mac: linkCrypto.confirmMac(link.sendKey) });
  linkLog(link, 'confirm sent');
  if (link.peerConfirm) handleLinkConfirm(ws, link.peerConfirm);
}

function handleLinkConfirm(ws, msg) {
  const link = links.get(ws);
  if (!link) return;
  // The node's handshake failed: it takes nothing MAC'd on this link.
  if (msg.data.mac === null) {
    if (link.authenticated) linksAuthenticated -= 1;
    link.authenticated = false;
    link.gaveUp = true;
    linkLog(link, 'the node gave up');
    return;
  }
  if (link.authenticated || link.gaveUp) {
    linkLog(link, `confirm ignored (${link.authenticated ? 'already authenticated' : 'the node gave up'})`);
    return;
  }
  if (!link.recvKey) {
    link.peerConfirm = msg;
    linkLog(link, 'confirm held until the keys are derived');
    return;
  }
  if (signerName(msg) === link.peerSigner && linkCrypto.confirmVerifies(link.recvKey, msg.data.mac)) {
    link.authenticated = true;
    linksAuthenticated += 1;
    linkLog(link, 'authenticated');
  } else {
    linkLog(link, `confirm refused (${signerName(msg) === link.peerSigner ? 'its MAC does not verify' : 'signed by another key'})`);
  }
}

async function handleSyncRequest(ws, rawData) {
  const responseType = SYNC_REQUEST_RESPONSES[rawData[0]];
  if (!responseType) return;
  // Nothing holds this promise - the socket handler calls and returns - so a
  // throw here would take the stub down with an unhandled rejection.
  try {
    const frame = await serialiseUnverifiableSyncResponse(responseType);
    sendTo(ws, frame);
    unverifiableResponsesSent++;
  } catch (e) {
    console.error('Error answering sync request:', e.message);
  }
}

async function answerSyncRequest(ws, rawData) {
  const type = SYNC_REQUEST_RESPONSES[rawData[0]];
  if (!type) return;
  try {
    const data = {
      type, ...(type === 'fluxapptempsync' && { version: 1 }), messages: syncAnswers[type] ?? [], done: true,
    };
    sendTo(ws, await serialiseAndSignBroadcast(data));
    syncAnswersSent += 1;
  } catch (e) {
    console.error('Error answering sync request:', e.message);
  }
}

async function handleMessage(ws, received, peerIp) {
  let rawData = received;
  // A frame under a link MAC is taken only when the MAC is the node's and its
  // number is past the last taken.
  if (rawData[0] === 0x4d) {
    const link = links.get(ws);
    const opened = link?.recvKey ? linkCrypto.openFrame(link.recvKey, rawData.toString()) : null;
    if (opened === null || opened.number <= link.recvNumber) return;
    link.recvNumber = opened.number;
    rawData = Buffer.from(opened.frame);
  }
  if (ARCANE_LINK && peerCodec.isLinkFrame(rawData)) {
    const msg = peerCodec.decodeLinkFrame(rawData);
    if (msg?.data.type === linkCrypto.NONCE_TYPE) await handleLinkNonce(ws, msg);
    else if (msg) handleLinkConfirm(ws, msg);
    return;
  }
  // Binary frames are the peer protocol's own encoding - hash traffic and the
  // app-state sync requests. This stub speaks the second only when asked to,
  // and a JSON parse error per incoming request is noise rather than a finding.
  if (rawData[0] === peerCodec.MSG_TYPE.HASH_REQUEST && rawData.length === 21) {
    hashRequests.push({ timestamp: Date.now(), from: peerIp, hash: peerCodec.decodeHashRequest(rawData).hash });
    return;
  }
  if (rawData[0] !== 0x7b) {
    if (UNVERIFIABLE_APP_STATE_SYNC) await handleSyncRequest(ws, rawData);
    else if (ANSWERING_APP_STATE_SYNC) await answerSyncRequest(ws, rawData);
    return;
  }
  try {
    const msg = JSON.parse(rawData);
    const { data } = msg;

    if (typeof msg.requestMessageHash === 'string') {
      hashRequests.push({ timestamp: Date.now(), from: peerIp, hash: msg.requestMessageHash });
      return;
    }

    // A node telling its peers what it adopted. Counted and not answered: an announcement
    // asks for nothing.
    if (data && data.type === 'fluxpolicyseq') {
      policyAnnouncementsReceived += 1;
      return;
    }

    if (data && data.type === 'fluxpolicyrequest' && policyAnswer.answers) {
      // Echoed so the asker can tell which of its asks this settles, and marked an answer
      // so its filter does not read an identical reply from another peer as a repeat of
      // this one. A real peer does both; a stub that did neither could not show the
      // difference between the two.
      sendTo(ws, await serialiseAndSignBroadcast({
        type: 'fluxpolicyseq',
        version: 1,
        seq: policyAnswer.seq,
        correlationId: data.correlationId,
      }));
      policyAsksAnswered += 1;
      return;
    }

    if (!data || data.type !== 'fluxapprequest') return;

    requestsReceived++;

    let hashes = [];
    if (data.version === 2 && Array.isArray(data.hashes)) {
      ({ hashes } = data);
    } else if (data.version === 1 && typeof data.hash === 'string') {
      hashes = [data.hash];
    }

    let served = 0;
    for (const hash of hashes) {
      const stored = messages.get(hash);
      if (stored && (!servedOnlyTo.has(hash) || servedOnlyTo.get(hash).includes(peerIp))) {
        const response = await serialiseAndSignBroadcast(stored);
        sendTo(ws, response);
        messagesServed++;
        served++;
      }
    }

    requestLog.push({
      timestamp: Date.now(), from: peerIp, hashes, served,
    });
  } catch (e) {
    console.error('Error handling message:', e.message);
  }
}

const wss = new WebSocketServer({ noServer: true });

function ownCapabilities() {
  const answersAppStateSync = SILENT_APP_STATE_SYNC || UNVERIFIABLE_APP_STATE_SYNC || ANSWERING_APP_STATE_SYNC;
  return [
    'peerExchange',
    ...(answersAppStateSync ? ['appStateSync'] : []),
    ...(POLICY_UNAWARE ? [] : ['policyBundle']),
    ...(ARCANE_LINK ? [linkCrypto.CAPABILITY] : []),
  ].join(',');
}

wss.on('headers', (headers) => {
  // peerExchange only. This stub does NOT implement the app-state sync
  // endpoints - apprunning, appinstalling and apperrors are all absent - and a
  // real node picks its sync peers by exactly this capability
  // (FluxPeerManager.getEligibleSyncPeers). Claiming it made stubs eligible,
  // so a node would ask one, get nothing, time out, and never publish
  // SPAWNER_READY - which never starts the spawn loop. A fleet with several
  // stubs then had a real chance of drawing only stubs, and every test needing
  // an app to be spawned waited out its whole budget for a spawner that was
  // never running. Suite 98 lost a gate to it.
  // DELIBERATELY SILENT, when asked for. Claiming appStateSync without
  // implementing it is what cost suite 98 a gate: a node asked a stub, got
  // nothing, timed out and never started its spawner. That is no longer a trap
  // but a case with a name - a peer whose socket is perfectly healthy and which
  // never answers - and the asker is now expected to give up on it and ask
  // someone else. So a suite can ask for exactly that, and gets it only when it
  // does.
  // policyBundle says what this stub SPEAKS: handleMessage answers fluxpolicyrequest, and
  // policyAnswer.answers decides separately whether it replies. That is set once the socket
  // is up, so the header cannot be gated on it - a stub left at answers:false is a peer that
  // speaks the protocol and says nothing, like the silent appStateSync peer above.
  //
  // POLICY_UNAWARE is the peer that predates the protocol, which is every peer on the first
  // day of a rollout. A node does not ask it and does not announce to it, and a node whose
  // peers are all this must still reach the published source.
  headers.push(`X-Flux-Capabilities: ${ownCapabilities()}`);
  headers.push('X-Flux-Version: 8.0.0');
  headers.push('X-Flux-Uptime: 1000');
});

// One connection with a node, whichever end dialled it.
function adoptConnection(ws, peerIp, capabilitiesHeader) {
  // Only a node that speaks the link protocol opens a handshake.
  const nodeCapabilities = String(capabilitiesHeader || '').split(',').map((c) => c.trim());
  if (ARCANE_LINK && nodeCapabilities.includes(linkCrypto.CAPABILITY)) {
    links.set(ws, freshLink(peerIp));
  }
  linkLog(links.get(ws) ?? { peerIp }, `connected (${links.has(ws) ? 'speaks the link protocol' : 'no link protocol'})`);
  connectedNodes.add(ws);
  ws.on('close', (code) => {
    connectedNodes.delete(ws);
    closes.push({ ip: peerIp, code, at: Date.now() });
    const link = links.get(ws);
    if (link) linkLog(link, `closed ${code} (${link.authenticated ? 'authenticated' : 'not authenticated'})`);
  });
  ws.on('message', (data) => handleMessage(ws, data, peerIp));
  ws.on('error', () => {});
}

wss.on('connection', (ws, req) => {
  connectionsReceived++;
  adoptConnection(ws, (req.socket.remoteAddress || '').replace('::ffff:', ''), req.headers['x-flux-capabilities']);
});

// Dials `target` (ip:port) as a machine reaching a node does, and carries the
// connection as one the node had dialled. Answers once it is open.
function dialNode(target) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${target}/ws/flux/${WS_PORT}`, { headers: { 'X-Flux-Capabilities': ownCapabilities() } });
    ws.once('upgrade', (res) => adoptConnection(ws, target.split(':')[0], res.headers['x-flux-capabilities']));
    ws.once('open', resolve);
    ws.once('error', reject);
  });
}

// Whether a TCP connection to the asker's port completes. A timeout answers for
// a port that is filtered rather than refused - to the node asking, both mean
// the same thing.
// Reads what a port replies, capped, the way a node on current code does.
function portRead(ip, port, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: ip, port });
    let received = '';
    let settled = false;
    const done = (answer) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      socket.write(`GET / HTTP/1.1\r\nHost: ${ip}:${port}\r\nConnection: close\r\n\r\n`);
    });
    socket.on('data', (chunk) => {
      received += chunk.toString('utf8');
      if (received.length >= 256) done(received.slice(0, 256));
    });
    socket.once('end', () => done(received || null));
    socket.once('timeout', () => done(received || null));
    socket.once('error', () => done(null));
  });
}

function portAnswers(ip, port, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: ip, port });
    const done = (reachable) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(reachable);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/**
 * Whether a node answers as FluxOS at ip:port the way a real node judges it for
 * /flux/checkfluxavailability: its api, its home port one below, and its
 * syncthing port two above.
 * @param {string} ip
 * @param {number} port
 * @returns {Promise<boolean>}
 */
async function fluxAnswers(ip, port) {
  try {
    const version = await fetch(`http://${ip}:${port}/flux/version`, { signal: AbortSignal.timeout(5000) });
    if ((await version.json()).status !== 'success') return false;
    const home = await (await fetch(`http://${ip}:${port - 1}/health`, { signal: AbortSignal.timeout(5000) })).text();
    if (home !== 'OK' && !home.includes('<title>')) return false;
  } catch {
    return false;
  }
  return portAnswers(ip, port + 2);
}

const wsServer = http.createServer(async (req, res) => {
  // The handler awaits, so a request that fails while being read rejects rather
  // than throwing, and an unhandled rejection takes the process with it. Every
  // path answers.
  try {
    if (req.method === 'POST' && req.url === '/flux/checkappavailability') {
      // Before installing, a node opens its ports and asks a RANDOM peer to
      // confirm they answer from outside; it aborts the install if no peer
      // confirms within its attempts. A stub that 404s here is a peer that can
      // never confirm, so every node that draws one burns an attempt, and a fleet
      // carrying several of them fails installs with nothing wrong.
      //
      // Really connected rather than answered blind: the asker opens those ports
      // for this check alone, and a stub that always said yes would mask the exact
      // failure the check exists to find.
      portProbesAsked += 1;
      if (portProbesDropped) {
        req.socket.destroy();
        return;
      }
      const body = await readBody(req);
      let asked;
      try {
        asked = JSON.parse(body);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', data: { message: 'Unparseable request' } }));
        return;
      }
      // Probed together rather than in turn: the asker gives this whole exchange
      // one timeout, and a serial walk of several ports spends that budget before
      // it can answer.
      const ports = Array.isArray(asked.ports) ? asked.ports : [];
      if (portProbeRefused) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', data: { code: 401, name: 'Unauthorized', message: 'Unauthorized. Access denied.' } }));
        return;
      }
      if (portProbeAnswersBlind) {
        // Passed without connecting: see portProbeAnswersBlind.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'success', data: { message: 'Ports are available' } }));
        return;
      }
      // A requester asking for proof gets what each port actually said. One that
      // is not - an older node - gets the reachability answer it always got, and
      // no `answered` field, which is how the asker knows this peer cannot prove
      // anything either way.
      if (asked.echo && !portProbeAnswersBlind) {
        const answered = {};
        for (const port of ports) {
          // eslint-disable-next-line no-await-in-loop
          const reply = portProbeAnswersForeign
            ? 'HTTP/1.1 200 OK\r\n\r\n{"status":"success","data":{"token":"a-neighbours-application"}}'
            : await portRead(asked.ip, port);
          if (reply === null) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'error', data: { message: `Failed port: ${port}` } }));
            return;
          }
          answered[port] = reply;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'success',
          data: { message: 'Ports are available', answered },
        }));
        return;
      }
      const reachable = await Promise.all(ports.map((port) => portAnswers(asked.ip, port)));
      const failedAt = reachable.indexOf(false);
      if (failedAt !== -1) {
        // Named, because the asker reads the number back out of this message to
        // decide which port to retest.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', data: { message: `Failed port: ${ports[failedAt]}` } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'success', data: { message: 'Ports are available' } }));
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/flux/checkfluxavailability')) {
      // A node asks a random peer whether it can reach the node, and puts itself
      // out of service when the answer is no. Asked what a real node asks: the
      // asker's api answers, its home port answers, and its syncthing port is
      // open. Not whether the list holds the asker, which this stub does not keep.
      const asked = new URL(req.url, 'http://stub').searchParams;
      const ip = asked.get('ip');
      const port = Number(asked.get('port') || 16127);
      availabilityAsks += 1;
      if (availabilityDropsLeft > 0) {
        availabilityDropsLeft -= 1;
        req.socket.destroy();
        return;
      }
      const available = Boolean(ip) && await fluxAnswers(ip, port);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(available
        ? { status: 'success', data: { message: 'Asking Flux is available' } }
        : { status: 'error', data: { message: 'Asking Flux is not available' } }));
      return;
    }
    if (req.url === '/flux/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'success', data: '8.0.0' }));
      return;
    }
    if (req.url === '/syncthing/deviceid') {
      // Every real node answers this, however old - the endpoint long predates
      // /apps/promotedfolders, which is the only version distinction this stub
      // models. Nodes cache the answer to name this peer in queries against
      // their own syncthing, so a stub that 404s here starves that cache and
      // silently disables every check built on it. The answer is a device ID
      // syncthing accepts: a node writes it into its syncthing configuration.
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'success', data: 'PEERSTU-BAAAAAT-AAAAAAA-AAAAAAA-AAAAAAA-AAAAAAA-AAAAAAA-AAAAAAA' }));
      return;
    }
    if (messageLog && req.url.startsWith('/apps/permanentmessagesbyheight')) {
      const asked = new URL(req.url, 'http://peer').searchParams;
      const fromHeight = Number(asked.get('fromHeight'));
      const toHeight = Number(asked.get('toHeight'));
      const lines = messageLog.lines.filter((line) => {
        let height;
        try {
          ({ height } = JSON.parse(line));
        } catch {
          return true;
        }
        return typeof height !== 'number' || (height >= fromHeight && height <= toHeight);
      });
      messageLogRequests.push({
        at: Date.now(), route: 'byHeight', fromHeight, toHeight, lines: lines.length,
      });
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const closing = messageLog.closing ? `${JSON.stringify({ status: 'success', data: { count: lines.length } })}\n` : '';
      res.end(lines.map((line) => `${line}\n`).join('') + closing);
      return;
    }
    if (messageLog && req.url === '/apps/permanentmessages') {
      messageLogRequests.push({ at: Date.now(), route: 'wholeLog', lines: messageLog.lines.length });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(`{"status":"success","data":[${messageLog.lines.join(',')}]}`);
      return;
    }
    if (req.url === '/apps/promotedfolders') {
      // Recorded before the status is applied: a peer that answers 404 was still
      // asked, and a suite proving the asker kept asking needs to see that.
      promotedFolderRequests.push(Date.now());
      if (promotedFoldersRefuse) {
        // Destroyed rather than answered, so the asker sees the transport fail
        // exactly as it does against a node whose FluxOS is not listening.
        req.socket.destroy();
        return;
      }
      if (promotedFoldersStatus !== 200) {
        res.writeHead(promotedFoldersStatus);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'success', data: promotedFolders }));
      return;
    }
    res.writeHead(404);
    res.end();
  } catch (e) {
    console.error(`peer stub: ${req.method} ${req.url} failed: ${e.message}`);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
    if (!res.writableEnded) res.end(JSON.stringify({ status: 'error', data: { message: e.message } }));
  }
});

// A peer connection at /ws/flux/<port> or /ws/flux, the two paths a node serves it on.
wsServer.on('upgrade', (req, socket, head) => {
  if (/^\/ws\/flux(\/|$)/.test(req.url)) {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  } else {
    socket.destroy();
  }
});

wsServer.listen(WS_PORT, () => {
  console.log(`Peer stub ${NODE_IP} WS server listening on port ${WS_PORT}`);
  if (DIAL_TARGETS.length) askToBeDialled();
});

// ASK THE NODES TO DIAL US, because nothing else will.
//
// The mesh forms by reciprocity: a node asks a peer to add it as an outgoing
// peer, and the PEER dials back. A stub is a server with no client, so it can
// never dial back, which is why discovery reaches a stub and gives up - the
// node's request fails and it records a failed connection. Doing what a real
// node does over plain HTTP is the whole of what was missing.
//
// Only when a suite asked for it, so every stub that came before behaves
// exactly as it did: acquiring connections a suite did not ask for would change
// peer counts under fleets that were written against the old behaviour.
function askToBeDialled() {
  const ask = (target) => {
    const req = http.get(
      `http://${target}/flux/addoutgoingpeer/${NODE_IP}:${WS_PORT}`,
      { timeout: 5000 },
      (res) => { res.resume(); },
    );
    req.on('timeout', () => req.destroy());
    // A node that is not up yet refuses; the next pass finds it.
    req.on('error', () => {});
  };
  const round = () => DIAL_TARGETS.forEach(ask);
  round();
  const timer = setInterval(round, 5000);
  timer.unref();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

const controlServer = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', ip: NODE_IP }));
      return;
    }

    if (req.method === 'GET' && req.url === '/stats') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        connectionsReceived,
        connectionsOpen: connectedNodes.size,
        linksAuthenticated,
        linksAuthenticatedOpen: [...connectedNodes].filter((ws) => links.get(ws)?.authenticated).length,
        // the open connections whose node speaks the link protocol
        linksOpen: [...connectedNodes].filter((ws) => links.has(ws)).length,
        // each open link: the node it is with, and the handshakes its socket has run
        links: [...connectedNodes].filter((ws) => links.has(ws)).map((ws) => {
          const link = links.get(ws);
          return {
            peerIp: link.peerIp, handshakes: link.handshakes, authenticated: link.authenticated, gaveUp: link.gaveUp,
          };
        }),
        requestsReceived,
        messagesServed,
        unverifiableResponsesSent,
        syncAnswersSent,
        closes,
        messagesLoaded: messages.size,
        requestLog,
        hashRequests,
        promotedFolderRequests,
        broadcastsSent,
        policyAsksAnswered,
        policyAnnouncementsReceived,
        connectedNodes: connectedNodes.size,
        availabilityAsks,
      }));
      return;
    }

    // Opens one connection to a node per path port, as a caller that claims the
    // link protocol and never answers its handshake, holds them for holdMs, and
    // answers how each ended: { port, closeCode, closedAfterMs } (null while open).
    if (req.method === 'POST' && req.url === '/dial-and-hold') {
      const { target, ports, holdMs = 3000, capabilities = linkCrypto.CAPABILITY } = JSON.parse(await readBody(req));
      const started = Date.now();
      const results = ports.map((port) => ({ port, closeCode: null, closedAfterMs: null }));
      const sockets = ports.map((port, i) => {
        const ws = new WebSocket(`ws://${target}/ws/flux/${port}`, { headers: { 'X-Flux-Capabilities': capabilities } });
        ws.on('close', (code) => {
          if (results[i].closeCode === null) Object.assign(results[i], { closeCode: code, closedAfterMs: Date.now() - started });
        });
        ws.on('error', () => {});
        return ws;
      });
      await new Promise((resolve) => { setTimeout(resolve, holdMs); });
      sockets.forEach((ws) => { try { ws.terminate(); } catch (e) { /* closed */ } });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', results }));
      return;
    }

    // Dials every node in `targets` (ip:port) and holds the connections, each
    // speaking this peer's link protocol.
    if (req.method === 'POST' && req.url === '/dial-links') {
      const { targets } = JSON.parse(await readBody(req));
      await Promise.all(targets.map(dialNode));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', dialled: targets.length }));
      return;
    }

    // Closes every connection this peer holds with a node, as a peer restarting
    // does; a node this peer asks to dial dials again at the next ask.
    if (req.method === 'POST' && req.url === '/close-links') {
      const closed = connectedNodes.size;
      connectedNodes.forEach((ws) => { try { ws.close(1000, 'closed by the harness'); } catch (e) { /* closed */ } });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', closed }));
      return;
    }

    // The events this peer answers each sync request type with: { <response type>: [events] }.
    if (req.method === 'POST' && req.url === '/sync-answers') {
      syncAnswers = JSON.parse(await readBody(req));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', types: Object.keys(syncAnswers) }));
      return;
    }

    // The message log this peer serves: { lines: [text], closing = true } (see messageLog).
    if (req.method === 'POST' && req.url === '/message-log') {
      const { lines, closing = true } = JSON.parse(await readBody(req));
      if (!Array.isArray(lines) || lines.some((line) => typeof line !== 'string' || line.includes('\n'))) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', data: { message: 'lines must be an array of strings, each one line' } }));
        return;
      }
      messageLog = { lines, closing: Boolean(closing) };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', lines: lines.length }));
      return;
    }

    if (req.method === 'GET' && req.url === '/message-log') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ lines: messageLog?.lines.length ?? null, requests: messageLogRequests }));
      return;
    }

    if (req.method === 'POST' && req.url === '/availability-drops') {
      const body = await readBody(req);
      availabilityDropsLeft = Math.max(0, Number(JSON.parse(body).count) || 0);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', availabilityDropsLeft, availabilityAsks }));
      return;
    }

    // Say something to every node connected right now, signed with this peer's
    // own key and framed exactly as a real broadcast - so the receiving node
    // validates it, stores it and acts on it through the path it uses for any
    // other peer. The caller supplies the whole message, because what makes a
    // message interesting to a suite is usually the field a real peer would
    // never get wrong.
    if (req.method === 'POST' && req.url === '/broadcast') {
      const body = await readBody(req);
      const data = JSON.parse(body);
      const wire = await serialiseAndSignBroadcast(data);
      let sent = 0;
      for (const ws of connectedNodes) {
        if (ws.readyState === 1) {
          const link = links.get(ws);
          if (link) linkLog(link, `broadcast ${data?.hash ?? data?.type ?? ''} ${link.authenticated ? 'sealed' : 'NOT sealed'}`);
          sendTo(ws, wire);
          sent++;
        }
      }
      broadcastsSent += sent;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', sent, connected: connectedNodes.size }));
      return;
    }

    // Put frames on every node's socket exactly as given - unsigned, unframed,
    // text the receiver has to cope with whatever it is. What a peer that speaks
    // the protocol wrongly, or not at all, sends.
    if (req.method === 'POST' && req.url === '/send-raw') {
      const { frames } = JSON.parse(await readBody(req));
      let sent = 0;
      for (const ws of connectedNodes) {
        if (ws.readyState === 1) {
          frames.forEach((frame) => ws.send(frame));
          sent++;
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', sent, connected: connectedNodes.size }));
      return;
    }

    // A broadcast whose signature does not cover what it carries, as a peer
    // forging a message by its content would send it. Sent to every connected node.
    if (req.method === 'POST' && req.url === '/forge-broadcast') {
      const data = JSON.parse(await readBody(req));
      const wire = JSON.parse(await serialiseAndSignBroadcast(data));
      wire.signature = await signBtcMessage('forged', PRIVATE_KEY);
      let sent = 0;
      for (const ws of connectedNodes) {
        if (ws.readyState === 1) {
          sendTo(ws, JSON.stringify(wire));
          sent++;
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', sent }));
      return;
    }

    // Send each connected node, again and as it was, the last frame this stub
    // sealed to it: a replay on its link.
    if (req.method === 'POST' && req.url === '/replay-last-frame') {
      let sent = 0;
      for (const ws of connectedNodes) {
        const link = links.get(ws);
        if (ws.readyState === 1 && link?.lastSealed) {
          linkLog(link, 'replayed its last sealed frame');
          ws.send(link.lastSealed);
          sent++;
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', sent }));
      return;
    }

    if (req.method === 'POST' && req.url === '/promoted-folders') {
      const body = await readBody(req);
      const wanted = JSON.parse(body);
      promotedFolders = {
        ready: wanted.ready !== false,
        folders: Array.isArray(wanted.folders) ? wanted.folders : [],
      };
      // Reset the arrival log HERE, in the same request that states the claim,
      // because /clear does both and a caller that wants a fresh log without
      // dropping the claim has to make two calls. Between them this peer claims
      // to hold nothing, and a node polling in that gap sees the folder free,
      // promotes, and stops asking - which is the measurement suite 79 exists
      // to take, ruined by the act of starting it.
      if (wanted.resetRequests) promotedFolderRequests.length = 0;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', promotedFolders }));
      return;
    }

    if (req.method === 'POST' && req.url === '/promoted-folders-status') {
      const body = await readBody(req);
      const wanted = JSON.parse(body);
      promotedFoldersStatus = Number(wanted.status) || 200;
      promotedFoldersRefuse = false;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', promotedFoldersStatus }));
      return;
    }

    if (req.method === 'POST' && req.url === '/promoted-folders-refuse') {
      const body = await readBody(req);
      promotedFoldersRefuse = JSON.parse(body).refuse !== false;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', promotedFoldersRefuse }));
      return;
    }

    if (req.method === 'POST' && req.url === '/port-probe-foreign') {
      const body = await readBody(req);
      portProbeAnswersForeign = JSON.parse(body).foreign !== false;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', portProbeAnswersForeign }));
      return;
    }

    if (req.method === 'POST' && req.url === '/port-probe-refuse') {
      const body = await readBody(req);
      portProbeRefused = JSON.parse(body).refuse !== false;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', portProbeRefused }));
      return;
    }

    if (req.method === 'POST' && req.url === '/port-probe-drops') {
      const body = await readBody(req);
      portProbesDropped = JSON.parse(body).drop !== false;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', portProbesDropped, asked: portProbesAsked }));
      return;
    }

    if (req.method === 'GET' && req.url === '/port-probe-drops') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', portProbesDropped, asked: portProbesAsked }));
      return;
    }

    if (req.method === 'POST' && req.url === '/port-probe-blind') {
      const body = await readBody(req);
      portProbeAnswersBlind = JSON.parse(body).blind !== false;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', portProbeAnswersBlind }));
      return;
    }

    if (req.method === 'POST' && req.url === '/load-message') {
      const body = await readBody(req);
      const msg = JSON.parse(body);
      messages.set(msg.hash, {
        type: msg.type,
        version: msg.version,
        appSpecifications: msg.appSpecifications,
        hash: msg.hash,
        timestamp: msg.timestamp,
        signature: msg.signature,
        arcaneSender: msg.arcaneSender ?? true,
      });
      if (Array.isArray(msg.servedOnlyTo)) servedOnlyTo.set(msg.hash, msg.servedOnlyTo);
      else servedOnlyTo.delete(msg.hash);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', hash: msg.hash }));
      return;
    }

    if (req.method === 'POST' && req.url === '/answer-policy') {
      const body = await readBody(req);
      const parsed = body ? JSON.parse(body) : {};
      policyAnswer = {
        answers: parsed.answers !== false,
        seq: parsed.seq === undefined ? null : parsed.seq,
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', policyAnswer }));
      return;
    }

    if (req.method === 'POST' && req.url === '/clear') {
      messages.clear();
      requestLog.length = 0;
      hashRequests.length = 0;
      connectionsReceived = 0;
      requestsReceived = 0;
      messagesServed = 0;
      promotedFolderRequests.length = 0;
      promotedFolders = { ready: true, folders: [] };
      promotedFoldersStatus = 200;
      promotedFoldersRefuse = false;
      portProbeAnswersBlind = false;
      portProbeAnswersForeign = false;
      portProbeRefused = false;
      portProbesDropped = false;
      broadcastsSent = 0;
      policyAnswer = { answers: false, seq: null };
      policyAsksAnswered = 0;
      policyAnnouncementsReceived = 0;
      messageLog = null;
      messageLogRequests.length = 0;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    res.writeHead(404);
    res.end();
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'error', message: e.message }));
  }
});

controlServer.listen(CONTROL_PORT, () => {
  console.log(`Peer stub ${NODE_IP} control API listening on port ${CONTROL_PORT}`);
});
