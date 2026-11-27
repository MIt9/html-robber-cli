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

// What the extension does with one message from the service. Pure: background.js applies the effects.
//   { reply?, set?, remove?, badge?, block?, reload?, dispatch? }   storage keys are prefixed robber_
function onServerMessage(msg, extVersion) {
  switch (msg?.type) {
    case 'ping':
      return { reply: { type: 'pong' } };
    case 'hello':
      return compatible(extVersion, msg.version)
        ? { set: { robber_serverVersion: msg.version }, remove: ['robber_rejected'] }
        : { set: { robber_serverVersion: msg.version, robber_rejected: { reason: 'version_mismatch', serverVersion: msg.version } }, badge: '!', block: true };
    case 'reject':
      return { set: { robber_serverVersion: msg.serverVersion ?? null, robber_rejected: { reason: msg.reason, serverVersion: msg.serverVersion ?? null } }, badge: '!', block: true };
    case 'resume':
      return { remove: ['robber_halted'] };
    case 'reload':
      return { reload: true };
    default:
      return { dispatch: true }; // a call {id, tool, args}: handlers arrive with ticket 03
  }
}

if (typeof module !== 'undefined') module.exports = { DEFAULT_PORT, parsePort, wsUrl, compatible, onServerMessage };
