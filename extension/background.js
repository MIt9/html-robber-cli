// robber bridge: classic MV3 service worker. Connects to the local robber service over ws://127.0.0.1:<port>/ext.
// Handshake, pairing and the "run nothing for an unproven service" gate live in protocol.js (unit-tested).
importScripts('protocol.js');

const VERSION = chrome.runtime.getManifest().version; // equals package.json "version"; bumped together
let ws = null, connecting = false, pendingCode = null; // code from the popup, kept in memory only until used
const tools = toolQueue((call) => runTool(call), (sock, r) => { if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(r)); });

const setBadge = (text) => chrome.action.setBadgeText({ text }).catch(() => {});

const TOOLS = {
  ping: async () => ({ version: VERSION, tabs: (await chrome.tabs.query({})).length }),
};

async function runTool({ id, tool, args }) {
  if (!Object.hasOwn(TOOLS, tool)) return { id, error: `Unknown tool: ${tool}` };
  try { return { id, result: await TOOLS[tool](args) }; } catch (e) { return { id, error: String(e?.message ?? e) }; }
}

// Port is read on every attempt, so a changed robber_port applies on the next (re)connect.
async function connect() {
  if (connecting || (ws && ws.readyState <= WebSocket.OPEN)) return;
  connecting = true;
  let s;
  try { s = await chrome.storage.local.get(['robber_port', 'robber_secret']); } finally { connecting = false; }
  if (ws && ws.readyState <= WebSocket.OPEN) return;
  const port = parsePort(s.robber_port) ?? DEFAULT_PORT, url = wsUrl(port);
  const sock = (ws = new WebSocket(url));
  const st = { version: VERSION, port, nonce: newNonce(), secret: s.robber_secret ?? null, code: pendingCode, ns: null, trusted: false, authed: false, blocked: false };
  let chain = Promise.resolve(); // one message at a time: handlers await crypto and storage
  sock.onopen = () => {
    chrome.storage.local.set({ robber_connected: true, robber_url: url });
    sock.send(JSON.stringify(helloMsg(st, chrome.runtime.id)));
  };
  sock.onmessage = ({ data }) => {
    chain = chain.then(async () => {
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      const fx = await onServerMessage(msg, st);
      Object.assign(st, fx.state ?? {});
      if (fx.consumeCode) pendingCode = null;
      if (fx.set) await chrome.storage.local.set(fx.set);
      if (fx.remove) await chrome.storage.local.remove(fx.remove);
      if (fx.badge !== undefined) setBadge(fx.badge);
      if (fx.send) sock.send(JSON.stringify(fx.send));
      if (fx.reload) return chrome.runtime.reload();
      if (fx.run) tools.push(sock, fx.run);
    }).catch((e) => console.error('robber bridge:', e));
  };
  sock.onclose = () => {
    tools.drop(sock); // closed or revoked (unpair closes it): its waiting calls never run
    if (ws !== sock) return; // a replaced socket must not clear the new one's state
    ws = null;
    chrome.storage.local.set({ robber_connected: false });
    setBadge('');
  };
}

function reconnect() {
  const old = ws; ws = null;
  if (old) tools.drop(old);
  try { old?.close(); } catch { /* already closed */ }
  connect();
}

chrome.alarms.create('robber_keepalive', { periodInMinutes: 0.5 }); // reconnect loop; the service pings every 20 s while connected
chrome.alarms.onAlarm.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (sender.id !== chrome.runtime.id) return;
  if (msg === 'reconnectNow') reconnect(); // port changed in the popup
  else if (msg?.type === 'pair') { // code pasted in the popup: fresh socket, fresh nonces
    pendingCode = normCode(msg.code);
    if (pendingCode) { chrome.storage.local.set({ robber_auth: 'pairing' }); reconnect(); }
  }
});
connect();
