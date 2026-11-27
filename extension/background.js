// robber bridge: classic MV3 service worker. Connects to the local robber service over ws://127.0.0.1:<port>/ext.
// Handshake, pairing and the "run nothing for an unproven service" gate live in protocol.js (unit-tested).
importScripts('protocol.js', 'snapshot.js', 'actions.js', 'halt.js');

const VERSION = chrome.runtime.getManifest().version; // equals package.json "version"; bumped together
let ws = null, connecting = false, pendingCode = null; // code from the popup, kept in memory only until used
let fails = 0, retryTimer = null; // fast reconnect while this worker lives; the alarm below is the fallback
const tools = toolQueue((call) => runTool(call), (sock, r) => { if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(r)); });

const setBadge = (text) => chrome.action.setBadgeText({ text }).catch(() => {});

// ---- tabs: own "robber" tab group by default; `tab: "active"` attaches to the user's tab without moving it ----
const GROUP = 'robber';
const toolError = (code, message) => Object.assign(new Error(message), { code });

async function robberTab() {
  const { robber_tabId: id } = await chrome.storage.session.get('robber_tabId');
  const tab = id != null && await chrome.tabs.get(id).catch(() => null);
  if (!tab) throw toolError('NO_TAB', id == null ? 'robber has no tab yet' : 'the robber tab was closed');
  return tab;
}

// Reuse robber's tab while it sits in the robber group (never a tab attached with --tab active); else a new background
// tab in the focused window, grouped into that window's robber group.
async function groupTab() {
  const { robber_ownedTabId: ownedId } = await chrome.storage.session.get('robber_ownedTabId');
  const cur = ownedId != null ? await chrome.tabs.get(ownedId).catch(() => null) : null;
  const g = cur && cur.groupId !== -1 && await chrome.tabGroups.get(cur.groupId).catch(() => null);
  if (g?.title === GROUP) return cur;
  let tab, created = false;
  try {
    if (cur && ownedId === cur.id && cur.groupId === -1) tab = cur;
    else { tab = await chrome.tabs.create({ url: 'about:blank', active: false }); created = true; }
    await chrome.storage.session.set({ robber_ownedTabId: tab.id });
    const [own] = await chrome.tabGroups.query({ title: GROUP, windowId: tab.windowId });
    if (own) await chrome.tabs.group({ tabIds: tab.id, groupId: own.id });
    else await chrome.tabGroups.update(await chrome.tabs.group({ tabIds: tab.id }), { title: GROUP, color: 'grey' });
    return tab;
  } catch (e) {
    if (created && tab?.id != null) {
      await chrome.tabs.remove(tab.id).catch(() => {});
      await chrome.storage.session.remove('robber_ownedTabId');
    }
    throw toolError('NO_TAB', `cannot create robber tab: ${e?.message ?? e}`);
  }
}

// Resolves on the first 'complete' after a 'loading' (so a stale 'complete' of the previous page does not count), or after ms.
// ponytail: fixed cap + settle; a hash-only navigation waits the full cap. `wait --net-idle` is a later ticket.
function loaded(tabId, ms = 30000) {
  let cancel;
  const promise = new Promise((resolve) => {
    let loading = false;
    const end = (closed = false) => { clearTimeout(t); chrome.tabs.onUpdated.removeListener(on); chrome.tabs.onRemoved?.removeListener(onRemoved); resolve(closed); };
    const on = (id, info) => { if (id !== tabId) return; if (info.status === 'loading') loading = true; else if (info.status === 'complete' && loading) end(); };
    const onRemoved = (id) => { if (id === tabId) end(true); };
    const t = setTimeout(end, ms);
    chrome.tabs.onUpdated.addListener(on);
    chrome.tabs.onRemoved?.addListener(onRemoved);
    cancel = () => end();
  });
  return { promise, cancel };
}

const lastSnap = new Map();
const saveSnap = (tabId, snap) => {
  lastSnap.set(tabId, snap);
  chrome.storage.session?.set?.({ [`robber_snap_${tabId}`]: snap }).catch?.(() => {});
};
const loadSnap = async (tabId) => {
  if (lastSnap.has(tabId)) return lastSnap.get(tabId);
  const k = `robber_snap_${tabId}`;
  const s = await chrome.storage.session?.get?.(k).catch?.(() => null);
  return s?.[k] ?? null;
};

async function checkBlocker(tabId) {
  try {
    const [b] = await chrome.scripting.executeScript({ target: { tabId }, func: detectBlocker });
    if (b?.result?.kind) throw toolError('HALT', `${b.result.kind}: ${b.result.reason}`);
  } catch (e) {
    if (e?.code === 'HALT') throw e;
  }
}

async function snapTab(tabId, full, preserveIds = false) {
  await checkBlocker(tabId);
  let r;
  try { [r] = await chrome.scripting.executeScript({ target: { tabId }, func: snapshotPage, args: [{ full: !!full, preserveIds: !!preserveIds }] }); } catch (e) {
    if (!await chrome.tabs.get(tabId).catch(() => null)) throw toolError('NO_TAB', 'the robber tab was closed');
    throw toolError('CANNOT_ACCESS', `cannot read this page: ${e?.message ?? e}`);
  }
  if (!r || r.result == null) throw toolError('CANNOT_ACCESS', 'the snapshot script returned nothing (page still loading or blocked)');
  if (r.result.error) throw toolError('CANNOT_ACCESS', `cannot read this page: ${r.result.error}`);
  saveSnap(tabId, r.result);
  return r.result;
}

// Waits briefly to see if an action starts a full navigation; if it does, waits for 'complete'.
// SPA pushState/hash changes emit info.url without status:'loading' and must settle quickly, not wait maxMs.
function waitMaybeNav(tabId, settleMs = 300, maxMs = 20000) {
  let cancel;
  const promise = new Promise((resolve) => {
    let loading = false, done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      clearTimeout(maxT);
      chrome.tabs.onUpdated.removeListener(on);
      chrome.tabs.onRemoved?.removeListener(onRemoved);
      resolve(res);
    };
    const on = (id, info) => {
      if (id !== tabId) return;
      if (info.status === 'loading') { loading = true; clearTimeout(t); }
      else if (info.status === 'complete' && loading) finish({ navigated: true, closed: false });
    };
    const onRemoved = (id) => { if (id === tabId) finish({ navigated: loading, closed: true }); };
    const t = setTimeout(() => { if (!loading) finish({ navigated: false, closed: false }); }, settleMs);
    const maxT = setTimeout(() => finish({ navigated: loading, closed: false }), maxMs);
    chrome.tabs.onUpdated.addListener(on);
    chrome.tabs.onRemoved?.addListener(onRemoved);
    cancel = () => finish({ navigated: false, closed: false });
  });
  return { promise, cancel };
}

async function runAction(action, args) {
  const tab = await robberTab();
  const before = await loadSnap(tab.id);
  const settleMs = action === 'follow' || action === 'submit' ? 2000 : (action === 'fill' || action === 'fillForm') ? 150 : 400;
  const maxMs = action === 'follow' || action === 'submit' ? 25000 : 15000;
  const nav = waitMaybeNav(tab.id, settleMs, maxMs);
  const payload = {
    action,
    ...(action === 'fillForm' ? { items: args.items } : { id: args.id }),
    ...(action === 'fill' && { text: args.text }),
    ...(action === 'upload' && { files: args.files }),
    ...(args.expectedGen != null && { expectedGen: args.expectedGen }),
  };
  let r;
  try {
    [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: actPage, args: [payload] });
  } catch (e) {
    nav.cancel();
    if (!await chrome.tabs.get(tab.id).catch(() => null)) throw toolError('NO_TAB', 'the robber tab was closed');
    throw toolError('CANNOT_ACCESS', `cannot act on this page: ${e?.message ?? e}`);
  }
  if (!r || r.result == null) {
    nav.cancel();
    throw toolError('CANNOT_ACCESS', 'the action script returned nothing');
  }
  if (r.result.error) {
    nav.cancel();
    throw toolError(r.result.code || 'CANNOT_ACT', r.result.error);
  }
  const navRes = await nav.promise;
  if (navRes.closed) throw toolError('NO_TAB', 'the robber tab was closed');
  if (navRes.navigated) await new Promise((res) => setTimeout(res, 400));

  const wantSnap = !!args.snap;
  const after = await snapTab(tab.id, wantSnap, !wantSnap);
  if (wantSnap) return after;

  let meta = { validation: [], requests: [] };
  try {
    const [m] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: afterActPage,
      args: [{ perfBefore: navRes.navigated ? 0 : (r.result.perfBefore ?? 0) }],
    });
    if (m?.result) meta = m.result;
  } catch { /* best-effort meta */ }
  return diffSnapshots(before, after, meta);
}

const TOOLS = {
  ping: async () => ({ version: VERSION, tabs: (await chrome.tabs.query({})).length }),
  open: async ({ url, tab: mode, full }) => {
    if (!/^https?:\/\/[^/]/i.test(String(url ?? ''))) throw toolError('BAD_URL', 'only http(s) urls'); // the CLI checks too
    let tab;
    if (mode === 'active') {
      [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab) throw toolError('NO_TAB', 'no active tab');
      await chrome.storage.session.set({ robber_tabId: tab.id });
      return snapTab(tab.id, full);
    } else tab = await groupTab();
    await chrome.storage.session.set({ robber_tabId: tab.id });
    const wait = loaded(tab.id);
    try { await chrome.tabs.update(tab.id, { url }); } catch (e) {
      wait.cancel();
      if (!await chrome.tabs.get(tab.id).catch(() => null)) throw toolError('NO_TAB', 'the robber tab was closed');
      throw e;
    }
    if (await wait.promise) throw toolError('NO_TAB', 'the robber tab was closed');
    await new Promise((r) => setTimeout(r, 500)); // let SPAs render
    return snapTab(tab.id, full);
  },
  snap: async ({ full }) => snapTab((await robberTab()).id, full),
  inspect: async (args) => {
    const tab = await robberTab();
    let r;
    try {
      [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: inspectPage, args: [{ action: args.action, id: args.id }] });
    } catch (e) {
      if (!await chrome.tabs.get(tab.id).catch(() => null)) throw toolError('NO_TAB', 'the robber tab was closed');
      throw toolError('CANNOT_ACCESS', `cannot inspect this page: ${e?.message ?? e}`);
    }
    if (!r || r.result == null) throw toolError('CANNOT_ACCESS', 'the inspect script returned nothing');
    if (r.result.error) throw toolError(r.result.code || 'CANNOT_ACT', r.result.error);
    return r.result;
  },
  follow: async (args) => runAction('follow', args),
  click: async (args) => runAction('click', args),
  fill: async (args) => runAction('fill', args),
  fillForm: async (args) => runAction('fillForm', args),
  upload: async (args) => {
    if (!args.debugger) return runAction('upload', args);
    const tab = await robberTab();
    const before = await loadSnap(tab.id);
    const marker = crypto.randomUUID();
    const [markRes] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: actPage,
      args: [{ action: 'markUpload', id: args.id, marker, fileCount: args.paths?.length ?? 0, ...(args.expectedGen != null && { expectedGen: args.expectedGen }) }],
    });
    if (markRes?.result?.error) throw toolError(markRes.result.code || 'CANNOT_ACT', markRes.result.error);
    try {
      try { await chrome.debugger.attach({ tabId: tab.id }, '1.3'); } catch (e) {
        throw toolError('CANNOT_ACT', `cannot attach debugger: ${e?.message ?? e}`);
      }
      await chrome.debugger.sendCommand({ tabId: tab.id }, 'DOM.enable');
      const { root } = await chrome.debugger.sendCommand({ tabId: tab.id }, 'DOM.getDocument', { depth: -1, pierce: true });
      const { nodeId } = await chrome.debugger.sendCommand({ tabId: tab.id }, 'DOM.querySelector', {
        nodeId: root.nodeId,
        selector: `[data-robber-upload="${marker}"]`,
      });
      if (!nodeId) throw toolError('STALE_REF', `Element ${args.id} could not be resolved for upload.`);
      await chrome.debugger.sendCommand({ tabId: tab.id }, 'DOM.setFileInputFiles', { nodeId, files: args.paths });
    } finally {
      await chrome.debugger.detach({ tabId: tab.id }).catch(() => {});
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: actPage,
        args: [{ action: 'markUpload', id: args.id, clear: true }],
      }).catch(() => {});
    }
    const wantSnap = !!args.snap;
    const after = await snapTab(tab.id, wantSnap, !wantSnap);
    if (wantSnap) return after;
    let meta = { validation: [], requests: [] };
    try {
      const [m] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: afterActPage, args: [{ perfBefore: markRes?.result?.perfBefore ?? 0 }] });
      if (m?.result) meta = m.result;
    } catch { /* best-effort */ }
    return diffSnapshots(before, after, meta);
  },
  submit: async (args) => runAction('submit', args),
};

async function runTool({ id, tool, args }) {
  if (!Object.hasOwn(TOOLS, tool)) return { id, error: `Unknown tool: ${tool}` };
  try { return { id, result: await TOOLS[tool](args) }; } catch (e) { return { id, error: String(e?.message ?? e), ...(e?.code && { code: e.code }) }; }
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
    fails = 0;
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
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, retryDelay(fails++));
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
chrome.runtime.onStartup.addListener(async () => {
  // Remove legacy persistent IDs; session storage already clears live tab IDs at browser restart.
  await chrome.storage.local.remove(['robber_tabId', 'robber_ownedTabId']);
  connect();
});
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
