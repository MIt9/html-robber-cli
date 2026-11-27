// robber bridge: classic MV3 service worker. Connects to the local robber service over ws://127.0.0.1:<port>/ext.
importScripts('protocol.js');

const VERSION = chrome.runtime.getManifest().version; // equals package.json "version"; bumped together
let ws = null, connecting = false;

const setBadge = (text) => chrome.action.setBadgeText({ text }).catch(() => {});

// Port is read on every attempt, so a changed robber_port applies on the next (re)connect.
async function connect() {
  if (connecting || (ws && ws.readyState <= WebSocket.OPEN)) return;
  connecting = true;
  let url;
  try { url = wsUrl((await chrome.storage.local.get('robber_port')).robber_port); } finally { connecting = false; }
  if (ws && ws.readyState <= WebSocket.OPEN) return;
  const sock = (ws = new WebSocket(url));
  let blocked = false, ready = false; // calls run only after a compatible service hello, never after reject
  sock.onopen = () => {
    chrome.storage.local.set({ robber_connected: true, robber_url: url });
    sock.send(JSON.stringify({ type: 'hello', version: VERSION, extensionId: chrome.runtime.id }));
  };
  sock.onmessage = async ({ data }) => {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    const fx = onServerMessage(msg, VERSION);
    if (fx.reload) return chrome.runtime.reload();
    if (fx.reply) return sock.send(JSON.stringify(fx.reply));
    if (fx.block) blocked = true;
    else if (msg.type === 'hello') ready = true;
    if (fx.set) await chrome.storage.local.set(fx.set);
    if (fx.remove) await chrome.storage.local.remove(fx.remove);
    if (fx.set || fx.remove) return setBadge(blocked ? '!' : 'on');
    if (fx.dispatch && msg.id !== undefined) sock.send(JSON.stringify({ id: msg.id, error: blocked ? 'version_mismatch' : !ready ? 'no_handshake' : `Unknown tool: ${msg.tool}` }));
  };
  sock.onclose = () => {
    if (ws !== sock) return; // a replaced socket must not clear the new one's state
    ws = null;
    chrome.storage.local.set({ robber_connected: false });
    setBadge('');
  };
}

chrome.alarms.create('robber_keepalive', { periodInMinutes: 0.5 }); // reconnect loop; the service pings every 20 s while connected
chrome.alarms.onAlarm.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.runtime.onMessage.addListener((msg) => {
  if (msg === 'reconnectNow') { // port changed in the popup: drop the socket, connect to the new URL
    const old = ws; ws = null;
    try { old?.close(); } catch { /* already closed */ }
    connect();
  }
});
connect();
