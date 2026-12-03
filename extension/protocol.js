// Pure protocol helpers. Classic script: importScripts() in the service worker, <script> in the popup,
// require() in tests (guarded module.exports; no "type":"module" anywhere in the extension).
const DEFAULT_PORT = 47891;

// Integer 1024-65535 (number or digit string), else null.
function parsePort(v) {
  const s = String(v ?? '').trim();
  if (!/^\d{1,5}$/.test(s)) return null;
  const n = Number(s);
  return n >= 1024 && n <= 65535 ? n : null;
}

const wsUrl = (port) => `ws://127.0.0.1:${parsePort(port) ?? DEFAULT_PORT}/ext`;

// Compatible = same major.minor (patch may differ). Same rule as src/ext.ts.
function compatible(a, b) {
  const mm = (v) => /^(\d+)\.(\d+)(?:\.|$)/.exec(String(v ?? ''))?.slice(1, 3).join('.');
  return !!mm(a) && mm(a) === mm(b);
}

// Reconnect delay after the n-th failed attempt in a row (0-based): fast while the service restarts, then backoff.
const retryDelay = (n) => [1000, 2000, 5000, 10000, 20000][n] ?? 30000;

// ---- pairing + mutual challenge-response (see SPEC.md "Pairing") ----
// Transcript `label|port|extNonce|svcNonce`: fresh nonces from both sides stop replay; the port binds the proof to
// the socket, so a listener on another port cannot relay a real handshake. Labels keep the two directions apart.
const NONCE_RE = /^[0-9a-f]{32}$/;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I: 16 chars = 80 bits
function normCode(v) {
  const c = String(v ?? '').toUpperCase().replace(/[\s-]/g, '');
  return c.length === 16 && [...c].every((ch) => CODE_ALPHABET.includes(ch)) ? c : null;
}
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (s) => (typeof s === 'string' && /^(?:[0-9a-f]{2})+$/.test(s) ? Uint8Array.from(s.match(/../g), (h) => parseInt(h, 16)) : null);
const newNonce = () => hex(crypto.getRandomValues(new Uint8Array(16)));
const hmacKey = (k) => crypto.subtle.importKey('raw', new TextEncoder().encode(k), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
const transcript = (label, st, ns) => new TextEncoder().encode(`${label}|${st.port}|${st.nonce}|${ns}`);
const mac = async (k, label, st, ns) => hex(await crypto.subtle.sign('HMAC', await hmacKey(k), transcript(label, st, ns)));
// subtle.verify compares in constant time.
async function macOk(k, label, st, ns, got) {
  const sig = unhex(got);
  return !!sig && sig.length === 32 && crypto.subtle.verify('HMAC', await hmacKey(k), sig, transcript(label, st, ns));
}

const helloMsg = (st, extensionId) => ({ type: 'hello', version: st.version, extensionId, nonce: st.nonce });

// What the extension does with one message from the service. Pure apart from crypto: background.js applies the effects.
// st = { version, port, nonce, secret, code, ns, trusted, authed, blocked } for this socket.
//   trusted = the service proved the secret (or the pairing code); authed = trusted and the service accepted our proof.
// Effects: { send?, set?, remove?, badge?, state?, run?, reload?, consumeCode? }; storage keys are prefixed robber_.
async function onServerMessage(msg, st) {
  switch (msg?.type) {
    case 'ping':
      return { send: { type: 'pong' } };
    case 'hello':
    case 'reject': {
      const ok = msg.type === 'hello' && compatible(st.version, msg.version);
      const sv = (msg.type === 'hello' ? msg.version : msg.serverVersion) ?? null;
      const ns = NONCE_RE.test(msg.nonce ?? '') ? msg.nonce : null;
      const fx = { set: { robber_serverVersion: sv }, state: { blocked: !ok, trusted: false, authed: false, ns } };
      if (ok) fx.remove = ['robber_rejected'];
      else fx.set.robber_rejected = { reason: msg.reason ?? 'version_mismatch', serverVersion: sv };
      let auth;
      if (!ns) auth = 'no_proof';
      else if (st.code && ok) { auth = 'pairing'; fx.send = { type: 'pair', proof: await mac(st.code, 'pair-ext', st, ns) }; }
      else if (!msg.paired) auth = 'service_unpaired';
      else if (!st.secret) auth = 'not_paired';
      else if (await macOk(st.secret, 'svc', st, ns, msg.proof)) {
        fx.state.trusted = true;
        auth = ok ? 'proving' : 'mismatch';
        if (ok) fx.send = { type: 'auth', proof: await mac(st.secret, 'ext', st, ns) };
      } else auth = 'bad_service'; // never prove ourselves to a service that could not prove itself
      fx.set.robber_auth = auth;
      fx.badge = !ok || auth === 'bad_service' || auth === 'no_proof' ? '!' : '';
      return fx;
    }
    case 'ready':
      return st.trusted ? { state: { authed: true }, set: { robber_auth: 'ok' }, badge: 'on' } : {};
    case 'authFailed':
      return { state: { authed: false }, set: { robber_auth: 'rejected' }, badge: '!' };
    case 'pairFailed':
      return { consumeCode: true, state: { code: null }, set: { robber_auth: 'pair_failed', robber_pairError: String(msg.reason ?? '') }, badge: '!' };
    case 'paired': {
      if (!st.code || !st.ns) return {};
      const bad = { consumeCode: true, state: { code: null }, set: { robber_auth: 'bad_service' }, badge: '!' };
      const box = unhex(msg.box);
      // encrypt-then-MAC: the proof covers the box, so a relay cannot swap or corrupt the secret
      if (!box || box.length !== 32 || !(await macOk(st.code, 'pair-svc', st, `${st.ns}|${msg.box}`, msg.proof))) return bad;
      const ks = unhex(await mac(st.code, 'pair-key', st, st.ns));
      const secret = hex(box.map((b, i) => b ^ ks[i]));
      return { consumeCode: true, state: { code: null, secret, trusted: true, authed: true }, set: { robber_secret: secret, robber_auth: 'ok' }, remove: ['robber_pairError'], badge: 'on' };
    }
    case 'resume':
      return st.trusted ? { remove: ['robber_halted', 'robber_blocked'] } : {};
    case 'reload':
      return st.trusted ? { reload: true } : {};
    default:
      if (msg?.id === undefined) return {};
      if (!st.authed || st.blocked) return { send: { id: msg.id, error: st.blocked ? 'version_mismatch' : 'not_authenticated' } };
      return { run: { id: msg.id, tool: msg.tool, args: msg.args ?? {} } };
  }
}

// One tool at a time for the whole service-worker lifetime, across sockets. A dropped socket (closed, replaced,
// revoked) never gets its not-yet-started calls run, nor an answer for one that was running.
function toolQueue(runTool, send) {
  let chain = Promise.resolve();
  const dead = new Set(); // ponytail: grows by one entry per closed socket; fine for a worker that lives minutes to hours
  return {
    push(sock, call) {
      chain = chain.then(async () => {
        if (dead.has(sock)) return;
        const r = await runTool(call);
        if (!dead.has(sock)) send(sock, r);
      }).catch(() => {});
    },
    drop(sock) { dead.add(sock); },
  };
}

if (typeof module !== 'undefined') module.exports = { DEFAULT_PORT, parsePort, wsUrl, retryDelay, compatible, normCode, newNonce, helloMsg, onServerMessage, toolQueue };
