// robber: classic MV3 service worker. Connects to the local robber service over ws://127.0.0.1:<port>/ext.
// Handshake, pairing and the "run nothing for an unproven service" gate live in protocol.js (unit-tested).
importScripts('protocol.js', 'snapshot.js', 'actions.js', 'halt.js', 'wait.js', 'kit.js');

const VERSION = chrome.runtime.getManifest().version; // equals package.json "version"; bumped together
let ws = null, connecting = false, pendingCode = null; // code from the popup, kept in memory only until used
let fails = 0, retryTimer = null; // fast reconnect while this worker lives; the alarm below is the fallback
const tools = toolQueue((call) => runTool(call), (sock, r) => { if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(r)); });

const setBadge = (text) => chrome.action.setBadgeText({ text }).catch(() => {});

// Track requests from worker startup so waits also see requests already in flight.
const network = new Map();
function networkState(tabId) {
  if (!network.has(tabId)) network.set(tabId, { active: new Set(), changed: Date.now() });
  return network.get(tabId);
}
chrome.webRequest.onBeforeRequest.addListener(({ tabId, requestId }) => {
  if (tabId < 0) return;
  const state = networkState(tabId);
  state.active.add(requestId);
  state.changed = Date.now();
}, { urls: ['<all_urls>'] });
const requestFinished = ({ tabId, requestId }) => {
  if (tabId < 0) return;
  const state = networkState(tabId);
  state.active.delete(requestId);
  state.changed = Date.now();
};
chrome.webRequest.onCompleted.addListener(requestFinished, { urls: ['<all_urls>'] });
chrome.webRequest.onErrorOccurred.addListener(requestFinished, { urls: ['<all_urls>'] });
chrome.tabs.onRemoved.addListener((tabId) => network.delete(tabId));

// Network recordings stay in worker memory only; netShow never persists request or response bodies.
const recordings = new Map();
const activeRecordings = new Map();
let recordingSeq = 0;
const MAX_RECORDINGS = 10, MAX_RECORDS = 200, MAX_BODY_CHARS = 4_096, MAX_RECORDING_MS = 5 * 60_000;
const RECORDING_ALARM_PREFIX = 'robber-net-recording-';
chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (!alarm?.name?.startsWith(RECORDING_ALARM_PREFIX)) return;
  const id = alarm.name.slice(RECORDING_ALARM_PREFIX.length);
  const rec = recordings.get(id);
  if (rec) { void closeRecording(rec); return; }
  const storageKey = `robber_net_recording_${id}`;
  void chrome.storage.session.get(storageKey).then(async (values) => {
    const tabId = values?.[storageKey];
    if (tabId != null) await chrome.debugger.detach({ tabId }).catch(() => {});
    await chrome.storage.session.remove(storageKey).catch(() => {});
    await chrome.alarms?.clear?.(alarm.name);
  }).catch(() => {});
});
const capBody = (value) => typeof value === 'string'
  ? { value: value.slice(0, MAX_BODY_CHARS), ...(value.length > MAX_BODY_CHARS && { truncated: true }) }
  : {};
const capHeaderValue = (k, v) => {
  const value = String(k).toLowerCase() === 'set-cookie' && Array.isArray(v) ? v.join('\n') : String(v);
  return value.length > 512 ? '[TRUNCATED]' : value;
};
const capHeaders = (headers) => Object.fromEntries(Object.entries(headers || {}).slice(0, 50).map(([k, v]) => [
  String(k).slice(0, 100),
  capHeaderValue(k, v),
]));
const mergeHeaders = (a, b) => capHeaders({ ...(a || {}), ...(b || {}) });
function matchingRecording(tabId, resourceType) {
  const rec = activeRecordings.get(tabId);
  if (!rec || rec.stopping) return null;
  const type = String(resourceType || '').toLowerCase();
  const category = type === 'document' ? 'doc' : type === 'xhr' ? 'xhr' : type === 'fetch' ? 'fetch' : type;
  return !rec.filter || rec.filter.includes(category) ? rec : null;
}
function queueExtra(rec, map, requestId, headers) {
  const queue = map.get(requestId) || [];
  if (rec.extraCount < MAX_RECORDS && queue.length < MAX_RECORDS) {
    queue.push(capHeaders(headers));
    rec.extraCount++;
  }
  if (queue.length) map.set(requestId, queue);
}
function takeExtra(rec, map, requestId) {
  const queue = map.get(requestId);
  if (!queue?.length) return undefined;
  const headers = queue.shift();
  rec.extraCount--;
  if (!queue.length) map.delete(requestId);
  return headers;
}
function clearExtra(rec, map, requestId) {
  const queue = map.get(requestId);
  if (queue) rec.extraCount -= queue.length;
  map.delete(requestId);
}
function holdLateResponseExtra(rec, requestId, request) {
  const queue = rec.responseExtraPending.get(requestId) || [];
  if (queue.length < MAX_RECORDS) queue.push(request);
  if (queue.length) rec.responseExtraPending.set(requestId, queue);
}
async function finishCaptured(rec, requestId, responseBody) {
  const request = rec.pending.get(requestId);
  if (!request || rec.stopped) return;
  rec.pending.delete(requestId);
  if (request.responseExtraHeaders && Object.keys(request.responseExtraHeaders).length) {
    request.responseHeaders = mergeHeaders(request.responseHeaders, request.responseExtraHeaders);
  }
  delete request.responseExtraHeaders;
  delete request.responseExtraSeen;
  if (responseBody !== undefined) {
    const body = capBody(responseBody);
    Object.assign(request, { responseBody: body.value, ...(body.truncated && { responseBodyTruncated: true }) });
  }
  if (rec.requests.length < MAX_RECORDS) rec.requests.push(request);
}
chrome.debugger.onEvent.addListener((source, method, params) => {
  const rec = activeRecordings.get(source.tabId);
  if (!rec) return;
  if (method === 'Network.requestWillBeSent') {
    const redirected = rec.pending.get(params.requestId);
    if (redirected && params.redirectResponse) {
      redirected.status = Number(params.redirectResponse.status) || undefined;
      redirected.responseHeaders = mergeHeaders(params.redirectResponse.headers, redirected.responseExtraHeaders);
      if (params.redirectHasExtraInfo && !redirected.responseExtraSeen) holdLateResponseExtra(rec, params.requestId, redirected);
      void finishCaptured(rec, params.requestId);
    }
    if (!matchingRecording(source.tabId, params?.type) || rec.requests.length + rec.pending.size >= MAX_RECORDS) {
      if (rec.ignored.size < MAX_RECORDS * 2) rec.ignored.add(params.requestId);
      clearExtra(rec, rec.requestExtra, params.requestId);
      clearExtra(rec, rec.responseExtra, params.requestId);
      return;
    }
    const r = params.request || {};
    const earlyResponseExtra = takeExtra(rec, rec.responseExtra, params.requestId);
    const request = {
      method: String(r.method || 'GET').slice(0, 20), url: String(r.url || '').slice(0, 4096),
      requestHeaders: mergeHeaders(r.headers, takeExtra(rec, rec.requestExtra, params.requestId)),
      responseExtraHeaders: earlyResponseExtra || {},
      responseExtraSeen: !!earlyResponseExtra,
    };
    if (typeof r.postData === 'string') {
      const body = capBody(r.postData);
      request.requestBody = body.value;
      if (body.truncated) request.requestBodyTruncated = true;
    }
    rec.pending.set(params.requestId, request);
  } else if (method === 'Network.requestWillBeSentExtraInfo') {
    if (rec.ignored.has(params.requestId)) return;
    queueExtra(rec, rec.requestExtra, params.requestId, params.headers);
  } else if (method === 'Network.responseReceived') {
    if (rec.ignored.has(params.requestId)) return;
    const request = rec.pending.get(params.requestId);
    if (request) {
      request.requestHeaders = mergeHeaders(request.requestHeaders, takeExtra(rec, rec.requestExtra, params.requestId));
      request.status = Number(params.response?.status) || undefined;
      request.responseHeaders = mergeHeaders(params.response?.headers, request.responseExtraHeaders);
      delete request.responseExtraHeaders;
      if (params.response?.hasExtraInfo && !request.responseExtraSeen) holdLateResponseExtra(rec, params.requestId, request);
      delete request.responseExtraSeen;
    }
  } else if (method === 'Network.responseReceivedExtraInfo') {
    if (rec.ignored.has(params.requestId)) return;
    const lateQueue = rec.responseExtraPending.get(params.requestId);
    if (lateQueue?.length) {
      const request = lateQueue.shift();
      request.responseHeaders = mergeHeaders(request.responseHeaders, params.headers);
      if (!lateQueue.length) rec.responseExtraPending.delete(params.requestId);
    } else {
      const request = rec.pending.get(params.requestId);
      if (request) {
        if (request.status == null) request.responseExtraHeaders = mergeHeaders(request.responseExtraHeaders, params.headers);
        else request.responseHeaders = mergeHeaders(request.responseHeaders, params.headers);
        request.responseExtraSeen = true;
      } else queueExtra(rec, rec.responseExtra, params.requestId, params.headers);
    }
  } else if (method === 'Network.loadingFinished') {
    if (rec.ignored.delete(params.requestId)) return;
    const request = rec.pending.get(params.requestId);
    if (!request) return;
    request.requestHeaders = mergeHeaders(request.requestHeaders, takeExtra(rec, rec.requestExtra, params.requestId));
    const task = chrome.debugger.sendCommand({ tabId: source.tabId }, 'Network.getResponseBody', { requestId: params.requestId })
      .then((body) => finishCaptured(rec, params.requestId, body?.base64Encoded ? undefined : body?.body))
      .catch(() => finishCaptured(rec, params.requestId));
    rec.pendingTasks.add(task);
    task.finally(() => rec.pendingTasks.delete(task));
  } else if (method === 'Network.loadingFailed') {
    if (rec.ignored.delete(params.requestId)) return;
    finishCaptured(rec, params.requestId);
  }
});
chrome.debugger.onDetach.addListener((source) => {
  const rec = activeRecordings.get(source.tabId);
  if (rec) void closeRecording(rec, false);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  const rec = activeRecordings.get(tabId);
  if (rec) void closeRecording(rec, false);
});
async function closeRecording(rec, detach = true) {
  if (rec.stopping) return;
  rec.stopping = true;
  activeRecordings.delete(rec.tabId);
  clearTimeout(rec.expiryTimer);
  if (rec.alarmName) await Promise.resolve(chrome.alarms?.clear?.(rec.alarmName)).catch(() => {});
  if (rec.storageKey) await chrome.storage.session.remove(rec.storageKey).catch(() => {});
  let timeout;
  await Promise.race([
    Promise.allSettled([...rec.pendingTasks]),
    new Promise((resolve) => { timeout = setTimeout(resolve, 2_000); }),
  ]);
  clearTimeout(timeout);
  if (detach) await chrome.debugger.detach({ tabId: rec.tabId }).catch(() => {});
  for (const requestId of [...rec.pending.keys()]) await finishCaptured(rec, requestId);
  rec.requestExtra.clear();
  rec.responseExtra.clear();
  rec.extraCount = 0;
  rec.responseExtraPending.clear();
  rec.ignored.clear();
  rec.stopped = true;
}

// ---- tabs: own "robber" tab group by default; `tab: "active"` attaches to the user's tab without moving it ----
const GROUP = 'robber';
const toolError = (code, message) => Object.assign(new Error(message), { code });
function maskWorkerUrl(u, pattern) {
  try {
    const x = new URL(String(u));
    const sp = new URLSearchParams(x.search);
    for (const [k, v] of [...sp]) if (/token|code|state|session|sid|sig|key|auth|pass|pwd|post_login/i.test(k) || /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/.test(v)) sp.set(k, '***');
    x.search = sp.toString();
    if (pattern) { try { x.pathname = x.pathname.replace(new RegExp(pattern, 'gi'), '{session}'); } catch {} }
    if (x.password) x.password = '***';
    return x.href.replace(/%7Bsession%7D/gi, '{session}');
  } catch { return '[invalid URL]'; }
}
function hostOk(host, patterns) {
  return (Array.isArray(patterns) ? patterns : []).some((raw) => {
    const p = String(raw).toLowerCase();
    if (!p.includes('*')) return p === String(host).toLowerCase();
    try { return new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$').test(String(host).toLowerCase()); } catch { return false; }
  });
}
async function kitInject(tabId, name, args) {
  let r;
  try {
    // kit.js helpers are shared by the page functions. executeScript serialises a
    // single function and drops that closure, so inject the whole module first and
    // call it inside the page instead of passing kitPage[name] as `func`.
    await chrome.scripting.executeScript({ target: { tabId }, files: ['kit.js'] });
    [r] = await chrome.scripting.executeScript({
      target: { tabId },
      func: async (n, a) => {
        const api = self.robberKitPage;
        if (!api || typeof api[n] !== 'function') return { error: `kit ${n} unavailable`, code: 'CANNOT_ACCESS' };
        return await api[n](a);
      },
      args: [name, args],
    });
  }
  catch (e) {
    if (!await chrome.tabs.get(tabId).catch(() => null)) throw toolError('NO_TAB', 'the robber tab was closed');
    throw toolError('CANNOT_ACCESS', `cannot run ${name}: ${e?.message ?? e}`);
  }
  if (!r || r.result == null) throw toolError('CANNOT_ACCESS', `the ${name} script returned nothing`);
  if (r.result.error) throw toolError(r.result.code || 'CANNOT_ACT', r.result.error);
  return r.result;
}

async function robberTab() {
  const { robber_tabId: id } = await chrome.storage.session.get('robber_tabId');
  const tab = id != null && await chrome.tabs.get(id).catch(() => null);
  if (!tab) throw toolError('NO_TAB', id == null ? 'robber has no tab yet' : 'the robber tab was closed');
  return tab;
}

// Raise a tab: make it the active one in its window and focus that window (some SPAs, e.g. Telegram Web K, render only while visible).
// With windowToo=false only the tab is activated (no OS-level focus steal); explicit focus passes true.
async function focusTab(id, windowToo = true) {
  try {
    const tab = await chrome.tabs.get(id);
    await chrome.tabs.update(id, { active: true });
    if (windowToo) await chrome.windows.update(tab.windowId, { focused: true });
    return { focused: true, tabId: id, url: tab.url };
  } catch (e) {
    if (!await chrome.tabs.get(id).catch(() => null)) throw toolError('NO_TAB', 'the robber tab was closed');
    throw e;
  }
}
const NEEDS_FOCUS = /^https?:\/\/web\.telegram\.org(\/|$)/i; // anchored: not web.telegram.org.evil.com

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
// ponytail: fixed cap + settle; a hash-only navigation waits the full cap.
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

// Downloads are kept in worker memory only: metadata, no file contents or local paths leave the browser.
const downloads = new Map();
chrome.downloads?.onCreated?.addListener((d) => {
  if (!d?.id) return;
  downloads.set(d.id, { id: d.id, url: d.url || '', filename: d.filename || '', state: d.state || 'in_progress', bytesReceived: 0, totalBytes: 0 });
});
chrome.downloads?.onChanged?.addListener((d) => {
  const cur = d?.id != null ? downloads.get(d.id) : null;
  if (cur) Object.assign(cur, {
    ...(d.filename && { filename: d.filename }),
    ...(d.state && { state: d.state }),
    ...(d.bytesReceived != null && { bytesReceived: d.bytesReceived }),
    ...(d.totalBytes != null && { totalBytes: d.totalBytes }),
    ...(d.error && { error: String(d.error).slice(0, 200) }),
  });
});

const lastSnap = new Map();
const saveSnap = (tabId, snap) => {
  lastSnap.set(tabId, snap);
  chrome.storage.session?.set?.({ [`robber_snap_${tabId}`]: snap }).catch?.(() => {});
};
// A `snap --hidden` listed file inputs: later snapshots of the tab keep listing them, so ids and diffs stay consistent.
const keepsHidden = (snap) => !!snap?.elements?.some((e) => e.role === 'file input');
const loadSnap = async (tabId) => {
  if (lastSnap.has(tabId)) return lastSnap.get(tabId);
  const k = `robber_snap_${tabId}`;
  const s = await chrome.storage.session?.get?.(k).catch?.(() => null);
  return s?.[k] ?? null;
};

// A blocked tab stays as it is for the user to solve: robber lets go of it, so the next `open` uses a new tab.
async function markBlocked(tabId, reason) {
  try {
    const host = new URL((await chrome.tabs.get(tabId)).url).host;
    const { robber_blocked: blocked = {} } = await chrome.storage.local.get('robber_blocked');
    await chrome.storage.local.set({ robber_blocked: { ...blocked, [host]: { tabId, reason, at: Date.now() } } });
    const { robber_ownedTabId: owned } = await chrome.storage.session.get('robber_ownedTabId');
    if (owned === tabId) await chrome.storage.session.remove('robber_ownedTabId');
    return host;
  } catch { return ''; } // unknown host: the service halts everything, as before
}

async function resumeHost(host) {
  const { robber_blocked: blocked = {} } = await chrome.storage.local.get('robber_blocked');
  delete blocked[host];
  await chrome.storage.local.set({ robber_blocked: blocked });
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'resume', host }));
}

async function checkBlocker(tabId) {
  try {
    const [b] = await chrome.scripting.executeScript({ target: { tabId }, func: detectBlocker });
    if (b?.result?.kind) {
      const reason = `${b.result.kind}: ${b.result.reason}`;
      const host = await markBlocked(tabId, reason);
      throw Object.assign(toolError('HALT', host ? `${reason} on ${host}` : reason), host && { host });
    }
  } catch (e) {
    if (e?.code === 'HALT') throw e;
  }
}

async function snapTab(tabId, full, preserveIds = false, hidden = false) {
  await checkBlocker(tabId);
  let r;
  try { [r] = await chrome.scripting.executeScript({ target: { tabId }, func: snapshotPage, args: [{ full: !!full, preserveIds: !!preserveIds, ...(hidden && { hidden: true }) }] }); } catch (e) {
    if (!await chrome.tabs.get(tabId).catch(() => null)) throw toolError('NO_TAB', 'the robber tab was closed');
    throw toolError('CANNOT_ACCESS', `cannot read this page: ${e?.message ?? e}`);
  }
  if (!r || r.result == null) throw toolError('CANNOT_ACCESS', 'the snapshot script returned nothing (page still loading or blocked)');
  if (r.result.error) throw toolError('CANNOT_ACCESS', `cannot read this page: ${r.result.error}`);
  const merged = mergeEmbedded(r.result.embedded || [], await pageGlobals(tabId), !!r.result.embeddedTruncated);
  r.result.embedded = merged.embedded;
  if (merged.truncated) r.result.embeddedTruncated = true;
  saveSnap(tabId, r.result);
  return r.result;
}

async function pageGlobals(tabId, opts = {}) {
  const allowed = ['__NUXT__', '__APOLLO_STATE__', '__INITIAL_STATE__'];
  const missing = (name) => ({ dataError: `no embedded data block named ${name}` });
  const measure = (block) => {
    if (!block || !allowed.includes(block.name) || !Number.isSafeInteger(block.bytes) || block.bytes < 0 || !Object.hasOwn(block, 'data')) return null;
    try {
      const json = JSON.stringify(block.data);
      if (typeof json !== 'string') return null;
      const bytes = new TextEncoder().encode(json).length;
      return bytes <= 1_000_000 ? { name: block.name, bytes, data: block.data } : { dataError: 'global data exceeds the 1000000 byte read limit' };
    } catch { return { dataError: 'global data is cyclic or cannot be serialized' }; }
  };
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: readPageGlobals, args: [opts] });
    const result = r?.result;
    if (opts.name) {
      if (!allowed.includes(opts.name)) return missing(opts.name);
      if (result?.dataError) return { dataError: String(result.dataError).slice(0, 160) };
      if (result?.name !== opts.name) return missing(opts.name);
      const measured = measure(result);
      return measured?.dataError ? measured : measured ? { ...measured, bytes: measured.bytes } : { dataError: 'global data is unreadable or not valid JSON' };
    }
    if (!Array.isArray(result)) return [];
    const seen = new Set(), blocks = [];
    for (let i = 0; i < result.length && i < 100; i++) {
      const block = result[i];
      if (!block || !allowed.includes(block.name) || seen.has(block.name)) continue;
      let summary;
      if (block.dataError) summary = { name: block.name, bytes: null };
      else if (Number.isSafeInteger(block.bytes) && block.bytes >= 0 && block.bytes <= 1_000_000) summary = { name: block.name, bytes: block.bytes };
      if (summary) {
        seen.add(block.name);
        blocks.push(summary);
      }
    }
    return blocks;
  } catch {
    return opts.name ? { dataError: `no readable embedded data block named ${opts.name}` } : [];
  }
}

function mergeEmbedded(domBlocks, globals, alreadyTruncated = false) {
  const merged = [...domBlocks];
  let truncated = alreadyTruncated;
  for (let i = 0; Array.isArray(globals) && i < globals.length; i++) {
    const block = globals[i];
    const summary = { name: block.name, bytes: block.bytes };
    const existing = merged.findIndex((current) => current.name === block.name);
    if (existing >= 0) {
      if (merged[existing].parseError || merged[existing].unvalidated) merged[existing] = summary;
    } else if (merged.length < 100) merged.push(summary);
    else truncated = true;
  }
  return { embedded: merged.map(({ name, bytes }) => ({ name, bytes })), truncated };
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

// Sends keys to the focused element: trusted CDP key events when the debugger can attach (or is already attached
// for network recording), else synthetic DOM events. Returns which path was used.
async function sendKeys(tabId, args) {
  const infos = (args.keys || []).map(robberKeyInfo);
  const bad = infos.findIndex((i) => !i);
  if (bad >= 0) throw toolError('CANNOT_ACT', `unknown key ${JSON.stringify(args.keys[bad])}`);
  const delay = Math.max(0, Number(args.delay) || 0);
  const pause = (i) => (delay && i < infos.length - 1 ? new Promise((r) => setTimeout(r, delay)) : null);
  const own = !activeRecordings.has(tabId);
  let trusted = !args.synthetic;
  if (trusted && own) {
    try { await chrome.debugger.attach({ tabId }, '1.3'); } catch { trusted = false; }
  }
  if (trusted) {
    try {
      const send = (m, p) => chrome.debugger.sendCommand({ tabId }, m, p);
      await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
      for (let i = 0; i < infos.length; i++) {
        const k = infos[i];
        const p = { key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode };
        await send('Input.dispatchKeyEvent', { ...p, type: k.text ? 'keyDown' : 'rawKeyDown', ...(k.text && { text: k.text, unmodifiedText: k.text }) });
        await send('Input.dispatchKeyEvent', { ...p, type: 'keyUp' });
        await pause(i);
      }
    } finally {
      if (own) await chrome.debugger.detach({ tabId }).catch(() => {});
    }
    return 'trusted';
  }
  for (let i = 0; i < infos.length; i++) {
    const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: actPage, args: [{ action: 'key', key: infos[i] }] });
    if (r?.result?.error) throw toolError(r.result.code || 'CANNOT_ACT', r.result.error);
    await pause(i);
  }
  return 'synthetic';
}

async function runAction(action, args) {
  const tab = await robberTab();
  const before = await loadSnap(tab.id);
  const keys = action === 'press' || action === 'type';
  const settleMs = action === 'follow' || action === 'submit' ? 2000 : (action === 'fill' || action === 'fillForm' || action === 'type') ? 150 : action === 'press' ? 800 : 400;
  const maxMs = action === 'follow' || action === 'submit' ? 25000 : 15000;
  const nav = waitMaybeNav(tab.id, settleMs, maxMs);
  const payload = {
    action: keys ? 'focus' : action,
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
  let input;
  if (keys) {
    try { input = await sendKeys(tab.id, args); } catch (e) { nav.cancel(); throw e; }
  }
  const navRes = await nav.promise;
  if (navRes.closed) throw toolError('NO_TAB', 'the robber tab was closed');
  if (navRes.navigated) await new Promise((res) => setTimeout(res, 400));

  const wantSnap = !!args.snap;
  const after = await snapTab(tab.id, wantSnap, !wantSnap, keepsHidden(before));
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
  const diff = diffSnapshots(before, after, meta);
  return input ? { ...diff, input } : diff;
}

// upload --trigger: click a button so the app creates/reveals its file input, take that input WITHOUT the native file dialog
// (input.click() is swallowed in the page), set the files, then close any menu the click opened. Never submits.
async function uploadViaTrigger(args) {
  const tab = await robberTab();
  const before = await loadSnap(tab.id);
  const exec = async (world, func, a) => {
    let r;
    try { [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, ...(world && { world }), func, args: [a] }); } catch (e) {
      if (!await chrome.tabs.get(tab.id).catch(() => null)) throw toolError('NO_TAB', 'the robber tab was closed');
      throw toolError('CANNOT_ACCESS', `cannot act on this page: ${e?.message ?? e}`);
    }
    if (!r || r.result == null) throw toolError('CANNOT_ACCESS', 'the upload script returned nothing');
    if (r.result.error) throw toolError(r.result.code || 'CANNOT_ACT', r.result.error);
    return r.result;
  };
  const main = (a) => exec('MAIN', fileCapturePage, a);
  const wait = (ms) => new Promise((res) => setTimeout(res, ms));
  let filled, clicked = false, meta = { validation: [], requests: [] };
  await main({ phase: 'arm' });
  try {
    const t = await exec(null, actPage, { action: 'trigger', id: args.trigger, ...(args.expectedGen != null && { expectedGen: args.expectedGen }) });
    clicked = true;
    let found = await main({ phase: 'find' });
    for (let i = 0; !found.found && i < 20; i++) { await wait(150); found = await main({ phase: 'find' }); }
    if (!found.found) {
      throw toolError('NOT_FOUND', found.existing
        ? `The trigger revealed no file input and the page has ${found.existing} of them; run \`robber snap --hidden\` and upload by id.`
        : 'The trigger revealed no file input; the app may need a menu item clicked first.');
    }
    filled = await main({ phase: 'fill', files: args.files });
    meta.perfBefore = t.perfBefore;
  } finally {
    await main({ phase: 'disarm' }).catch(() => {});
    if (clicked) { // close the menu/popover the trigger opened
      await exec(null, actPage, { action: 'key', key: robberKeyInfo('Escape') }).catch(() => {});
      await wait(200);
    }
  }
  const wantSnap = !!args.snap;
  const after = await snapTab(tab.id, wantSnap, !wantSnap, keepsHidden(before));
  if (wantSnap) return { ...after, fileInput: filled };
  try {
    const [m] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: afterActPage, args: [{ perfBefore: meta.perfBefore ?? 0 }] });
    if (m?.result) meta = m.result;
  } catch { /* best-effort */ }
  return { ...diffSnapshots(before, after, meta), fileInput: filled };
}

const TOOLS = {
  ping: async () => ({ version: VERSION, tabs: (await chrome.tabs.query({})).length }),
  open: async ({ url, tab: mode, full, focus, hidden }) => {
    if (!/^https?:\/\/[^/]/i.test(String(url ?? ''))) throw toolError('BAD_URL', 'only http(s) urls'); // the CLI checks too
    let tab;
    if (mode === 'active') {
      [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab) throw toolError('NO_TAB', 'no active tab');
      await chrome.storage.session.set({ robber_tabId: tab.id });
      return snapTab(tab.id, full, false, hidden);
    } else tab = await groupTab();
    await chrome.storage.session.set({ robber_tabId: tab.id });
    const wait = loaded(tab.id);
    try { await chrome.tabs.update(tab.id, { url }); } catch (e) {
      wait.cancel();
      if (!await chrome.tabs.get(tab.id).catch(() => null)) throw toolError('NO_TAB', 'the robber tab was closed');
      throw e;
    }
    if (await wait.promise) throw toolError('NO_TAB', 'the robber tab was closed');
    // best effort. --focus raises the window too; hosts that render only while visible (Telegram, judged by the final url) only get the tab activated, never OS focus.
    const finalUrl = (await chrome.tabs.get(tab.id).catch(() => null))?.url ?? url;
    if (focus) await focusTab(tab.id).catch(() => {});
    else if (NEEDS_FOCUS.test(finalUrl)) await focusTab(tab.id, false).catch(() => {});
    await new Promise((r) => setTimeout(r, 500)); // let SPAs render
    return snapTab(tab.id, full, false, hidden);
  },
  focus: async () => focusTab((await robberTab()).id),
  snap: async ({ full, hidden }) => snapTab((await robberTab()).id, full, false, hidden),
  data: async ({ name }) => {
    const tab = await robberTab();
    await checkBlocker(tab.id);
    let r;
    try { [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: snapshotPage, args: [{ dataOnly: true, ...(name && { dataName: name }) }] }); }
    catch (e) {
      if (!await chrome.tabs.get(tab.id).catch(() => null)) throw toolError('NO_TAB', 'the robber tab was closed');
      throw toolError('CANNOT_ACCESS', `cannot read this page: ${e?.message ?? e}`);
    }
    if (!r?.result || r.result.error) throw toolError('CANNOT_ACCESS', r?.result?.error || 'the data script returned nothing');
    if (!name) {
      const merged = mergeEmbedded(r.result.embedded || [], await pageGlobals(tab.id), !!r.result.embeddedTruncated);
      return { embedded: merged.embedded, ...(merged.truncated && { embeddedTruncated: true }) };
    }
    let data = r.result.data;
    if (r.result.dataError) {
      const globalNames = ['__NUXT__', '__APOLLO_STATE__', '__INITIAL_STATE__'];
      const missing = r.result.dataError.startsWith('no embedded data block named ');
      const parseError = r.result.parseError === true;
      if (!missing && !parseError) throw toolError('CANNOT_ACCESS', r.result.dataError);
      if (!globalNames.includes(name)) {
        if (parseError) throw toolError('CANNOT_ACCESS', r.result.dataError);
        throw toolError('NOT_FOUND', r.result.dataError);
      }
      const globalResult = await pageGlobals(tab.id, { name });
      if (globalResult?.dataError) {
        if (globalResult.dataError.startsWith('no embedded data block named ')) {
          if (parseError) throw toolError('CANNOT_ACCESS', r.result.dataError);
          throw toolError('NOT_FOUND', globalResult.dataError);
        }
        throw toolError('CANNOT_ACCESS', globalResult.dataError);
      }
      data = globalResult.data;
      r.result.bytes = globalResult.bytes;
    }
    if (r.result.unvalidated && ['__NUXT__', '__APOLLO_STATE__', '__INITIAL_STATE__'].includes(name)) {
      const globalResult = await pageGlobals(tab.id, { name });
      if (!globalResult?.dataError) {
        data = globalResult.data;
        r.result.bytes = globalResult.bytes;
      }
    }
    return { name, bytes: r.result.bytes, data };
  },
  // PNG of robber's tab through chrome.debugger (Page.captureScreenshot): works on a background tab and needs no extra permission.
  shot: async () => {
    const tab = await robberTab();
    const own = !activeRecordings.has(tab.id);
    try {
      if (own) await chrome.debugger.attach({ tabId: tab.id }, '1.3');
      const r = await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.captureScreenshot', { format: 'png' });
      if (!r?.data) throw new Error('no image data');
      return { dataUrl: `data:image/png;base64,${r.data}` };
    } catch (e) {
      throw toolError('CANNOT_ACCESS', `cannot capture the tab: ${e?.message ?? e}`);
    } finally {
      if (own) await chrome.debugger.detach({ tabId: tab.id }).catch(() => {});
    }
  },
  netRecordStart: async ({ filter }) => {
    let tab = await robberTab();
    // An active-tab attach is not in robber's group; Chrome may refuse to attach
    // the debugger there. When the tab metadata has no HTTPS URL, fall back to
    // robber's own grouped tab. Never navigate an authenticated URL from a CLI
    // argument: reuse only tab metadata already read in the browser.
    if (typeof tab.url !== 'string' || !/^https:\/\//.test(tab.url)) {
      // A tab attached with --tab active lives outside robber's group and may
      // be a chrome-extension:// page. Use robber's own grouped tab, if any.
      const { robber_ownedTabId: ownedId } = await chrome.storage.session.get('robber_ownedTabId');
      const owned = ownedId != null ? await chrome.tabs.get(ownedId).catch(() => null) : null;
      const g = owned && owned.groupId !== -1 && await chrome.tabGroups.get(owned.groupId).catch(() => null);
      if (owned && g?.title === GROUP && /^https:\/\//.test(owned.url || '')) tab = owned;
      else throw toolError('CANNOT_ACT', 'network recording needs an HTTPS tab; open the page with `robber open <url>` first');
    }
    if (activeRecordings.has(tab.id)) throw toolError('CANNOT_ACT', 'network recording is already active for this tab');
    const allowed = ['xhr', 'fetch', 'doc'];
    if (filter !== undefined && (!Array.isArray(filter) || !filter.length || filter.some((x) => !allowed.includes(x)) || new Set(filter).size !== filter.length)) {
      throw toolError('BAD_ARGS', 'filter must contain xhr, fetch, and/or doc');
    }
    const rec = { id: `rec-${Date.now().toString(36)}-${(++recordingSeq).toString(36)}`, tabId: tab.id, filter: filter || null, requests: [], pending: new Map(), pendingTasks: new Set(), requestExtra: new Map(), responseExtra: new Map(), responseExtraPending: new Map(), extraCount: 0, ignored: new Set(), stopping: false, stopped: false };
    let attached = false;
    try {
      await chrome.debugger.attach({ tabId: tab.id }, '1.3');
      attached = true;
      activeRecordings.set(tab.id, rec);
      await chrome.debugger.sendCommand({ tabId: tab.id }, 'Network.enable', { maxTotalBufferSize: 4_000_000, maxResourceBufferSize: 65_536 });
    } catch (e) {
      activeRecordings.delete(tab.id);
      if (attached) await chrome.debugger.detach({ tabId: tab.id }).catch(() => {});
      throw toolError('CANNOT_ACT', `cannot start network recording: ${e?.message ?? e}`);
    }
    recordings.set(rec.id, rec);
    rec.alarmName = RECORDING_ALARM_PREFIX + rec.id;
    rec.storageKey = `robber_net_recording_${rec.id}`;
    rec.expiryTimer = setTimeout(() => void closeRecording(rec), MAX_RECORDING_MS);
    try {
      await chrome.storage.session.set({ [rec.storageKey]: tab.id });
      await chrome.alarms?.create?.(rec.alarmName, { when: Date.now() + MAX_RECORDING_MS });
    } catch (e) {
      await closeRecording(rec);
      throw toolError('CANNOT_ACT', `cannot schedule network recording cleanup: ${e?.message ?? e}`);
    }
    while (recordings.size > MAX_RECORDINGS) {
      const oldest = recordings.keys().next().value;
      if (oldest === rec.id) break;
      if (recordings.get(oldest)?.stopped) recordings.delete(oldest); else break;
    }
    return { recordingId: rec.id, ...(filter && { filter }) };
  },
  netRecordStop: async ({ id } = {}) => {
    const rec = id ? recordings.get(id) : [...activeRecordings.values()].at(-1);
    if (!rec || rec.stopped || rec.stopping) throw toolError('NOT_FOUND', id ? `network recording ${id} is not active` : 'no network recording is active');
    await closeRecording(rec);
    return { recordingId: rec.id, requests: rec.requests.length };
  },
  netShow: async ({ id }) => {
    let rec = id ? recordings.get(id) : [...recordings.values()].at(-1);
    if (!rec) throw toolError('NOT_FOUND', id ? `no network recording named ${id}` : 'no network recording is available');
    return { recordingId: rec.id, requests: [...rec.requests, ...rec.pending.values()] };
  },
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
  press: async (args) => runAction('press', { ...args, keys: [args.key] }),
  type: async (args) => runAction('type', { ...args, keys: Array.from(String(args.text ?? '')) }),
  fillForm: async (args) => runAction('fillForm', args),
  upload: async (args) => {
    if (args.trigger) return uploadViaTrigger(args);
    if (!args.debugger) return runAction('upload', args);
    const tab = await robberTab();
    if (activeRecordings.has(tab.id)) throw toolError('CANNOT_ACT', 'cannot use upload debugger while network recording is active');
    const before = await loadSnap(tab.id);
    const marker = crypto.randomUUID();
    const [markRes] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: actPage,
      args: [{ action: 'markUpload', id: args.id, marker, fileCount: args.paths?.length ?? 0, ...(args.expectedGen != null && { expectedGen: args.expectedGen }) }],
    });
    if (markRes?.result?.error) throw toolError(markRes.result.code || 'CANNOT_ACT', markRes.result.error);
    let attached = false;
    try {
      try { await chrome.debugger.attach({ tabId: tab.id }, '1.3'); } catch (e) {
        throw toolError('CANNOT_ACT', `cannot attach debugger: ${e?.message ?? e}`);
      }
      attached = true;
      await chrome.debugger.sendCommand({ tabId: tab.id }, 'DOM.enable');
      const { root } = await chrome.debugger.sendCommand({ tabId: tab.id }, 'DOM.getDocument', { depth: -1, pierce: true });
      const { nodeId } = await chrome.debugger.sendCommand({ tabId: tab.id }, 'DOM.querySelector', {
        nodeId: root.nodeId,
        selector: `[data-robber-upload="${marker}"]`,
      });
      if (!nodeId) throw toolError('STALE_REF', `Element ${args.id} could not be resolved for upload.`);
      await chrome.debugger.sendCommand({ tabId: tab.id }, 'DOM.setFileInputFiles', { nodeId, files: args.paths });
    } finally {
      if (attached) await chrome.debugger.detach({ tabId: tab.id }).catch(() => {});
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: actPage,
        args: [{ action: 'markUpload', id: args.id, clear: true }],
      }).catch(() => {});
    }
    const wantSnap = !!args.snap;
    const after = await snapTab(tab.id, wantSnap, !wantSnap, keepsHidden(before));
    if (wantSnap) return after;
    let meta = { validation: [], requests: [] };
    try {
      const [m] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: afterActPage, args: [{ perfBefore: markRes?.result?.perfBefore ?? 0 }] });
      if (m?.result) meta = m.result;
    } catch { /* best-effort */ }
    return diffSnapshots(before, after, meta);
  },
  submit: async (args) => runAction('submit', args),
  wait: async (args) => {
    const tab = await robberTab();
    const timeoutMs = Number(args.timeoutMs) || 15000;
    const start = Date.now();
    const deadline = start + timeoutMs;
    const matched = [
      ...(args.url ? ['url'] : []),
      ...(args.text ? ['text'] : []),
      ...(args.el ? ['el'] : []),
      ...(args.netIdle ? ['net-idle'] : []),
    ];
    let lastObs = {};
    const net = args.netIdle ? networkState(tab.id) : null;
    const idleStart = Date.now();
    while (true) {
      const curTab = await chrome.tabs.get(tab.id).catch(() => null);
      if (!curTab) throw toolError('NO_TAB', 'the robber tab was closed');
      await checkBlocker(tab.id);
      let obs = { matched: false, url: '', title: '' };
      try {
        const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: checkWaitPage, args: [args] });
        if (r?.result) obs = r.result;
      } catch { /* page may be mid-navigation */ }
      lastObs = obs;
      const netOk = !net || (curTab.status === 'complete' && net.active.size === 0 && Date.now() - Math.max(idleStart, net.changed) >= 500);
      if (Date.now() >= deadline) {
        const elapsed = Date.now() - start;
        throw toolError('TIMEOUT', `Wait timed out after ${elapsed}ms; last observed url=${lastObs.url || '[unavailable]'}${lastObs.title ? ` title=${JSON.stringify(lastObs.title)}` : ''}`);
      }
      if (obs.matched && netOk) {
        return { ok: true, matched, elapsedMs: Date.now() - start, url: obs.url || '[unavailable]' };
      }
      await new Promise((res) => setTimeout(res, 150));
    }
  },
  tabsList: async ({ sessionPattern } = {}) => {
    const tabs = await chrome.tabs.query({});
    return {
      tabs: tabs.slice(0, 200).map((t) => {
        let host = '';
        try { host = new URL(t.url || '').host; } catch {}
        return {
          id: t.id, windowId: t.windowId, active: !!t.active, status: String(t.status || ''),
          host, title: String(t.title || '').slice(0, 300), url: maskWorkerUrl(t.url || '', sessionPattern),
        };
      }),
    };
  },
  selectTab: async (args = {}) => {
    const id = Number(args.id);
    const tab = id > 0 ? await chrome.tabs.get(id).catch(() => null) : null;
    if (!tab) throw toolError('NOT_FOUND', `tab ${args.id} was not found`);
    let host = '';
    try { host = new URL(tab.url || '').host; } catch {}
    if (!hostOk(host, args.hostPatterns)) throw toolError('CANNOT_ACT', `tab host ${host || '[unknown]'} is not allowed for this profile`);
    const page = await kitInject(tab.id, 'selectPage', args);
    if (!page.pageMatched || !page.textMatched) throw toolError('CANNOT_ACT', `tab does not match the expected page${page.title ? `: ${page.title}` : ''}`);
    await chrome.storage.session.set({
      robber_tabId: tab.id,
      robber_selectedTab: { id: tab.id, host, url: maskWorkerUrl(tab.url || '', args.sessionPattern), documentId: tab.documentId ?? null },
    });
    return { tabId: tab.id, host, title: page.title, url: page.url, verified: true };
  },
  sessionCheck: async (args = {}) => {
    const tab = await robberTab();
    const probe = await kitInject(tab.id, 'sessionProbe', args);
    return { ...probe, tabId: tab.id };
  },
  inventory: async (args = {}) => kitInject((await robberTab()).id, 'inventory', args),
  downloadList: async ({ sessionPattern } = {}) => {
    const items = [...downloads.values()].slice(-50).reverse().map((d) => ({
      id: d.id, filename: String(d.filename || '').split(/[\\/]/).pop() || '',
      url: maskWorkerUrl(d.url || '', sessionPattern), state: d.state || 'unknown',
      bytesReceived: Number(d.bytesReceived) || 0, totalBytes: Number(d.totalBytes) || 0,
      ...(d.error && { error: String(d.error).slice(0, 200) }),
    }));
    return { downloads: items };
  },
  tableRead: async (args = {}) => kitInject((await robberTab()).id, 'tableRead', args),
  formInspect: async (args = {}) => kitInject((await robberTab()).id, 'formInspect', args),
  verify: async (args = {}) => kitInject((await robberTab()).id, 'verify', args),
};

async function runTool({ id, tool, args }) {
  if (!Object.hasOwn(TOOLS, tool)) return { id, error: `Unknown tool: ${tool}` };
  try { return { id, result: await TOOLS[tool](args) }; } catch (e) {
    await noteProblem(tool, e);
    return { id, error: String(e?.message ?? e), ...(e?.code && { code: e.code }), ...(e?.host && { host: e.host }) };
  }
}

// Last failures, shown in the popup. Best effort: the popup must never change a tool's result.
async function noteProblem(tool, e) {
  try {
    const { robber_problems: old = [] } = await chrome.storage.local.get('robber_problems');
    const item = { tool, code: String(e?.code ?? ''), message: String(e?.message ?? e).slice(0, 300), at: Date.now() };
    await chrome.storage.local.set({ robber_problems: [item, ...old].slice(0, 5) });
  } catch { /* storage unavailable */ }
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
    }).catch((e) => console.error('robber:', e));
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
  else if (msg?.type === 'resume' && typeof msg.host === 'string') resumeHost(msg.host);
  else if (msg?.type === 'pair') { // code pasted in the popup: fresh socket, fresh nonces
    pendingCode = normCode(msg.code);
    if (pendingCode) { chrome.storage.local.set({ robber_auth: 'pairing' }); reconnect(); }
  }
});
connect();
