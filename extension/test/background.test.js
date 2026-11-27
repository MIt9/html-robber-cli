import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext as runVm } from 'node:vm';

function runInNewContext(source, context) {
  const event = () => ({ listeners: [], addListener(fn) { this.listeners.push(fn); }, removeListener() {} });
  context.chrome.webRequest ??= { onBeforeRequest: event(), onCompleted: event(), onErrorOccurred: event() };
  context.chrome.tabs ??= {};
  context.chrome.tabs.onRemoved ??= event();
  return runVm(source, context);
}

function setup(overrides = {}, state = {}) {
  const updates = [], removed = [];
  const tab = { id: 7, groupId: -1, windowId: 1 };
  const chrome = {
    runtime: { getManifest: () => ({ version: '1.0' }) }, action: { setBadgeText: async () => {} },
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} }, session: { get: async (key) => ({ [key]: state[key] }), set: async (v) => Object.assign(state, v), remove: async (key) => { delete state[key]; } } },
    tabs: { query: async () => [tab], get: async () => tab, create: async () => tab, update: async (...a) => updates.push(a), remove: async (id) => removed.push(id), group: async () => 3, onUpdated: { addListener() {}, removeListener() {} }, ...overrides },
    tabGroups: { get: async () => null, query: async () => [], update: async () => {} },
    scripting: overrides.scripting ?? { executeScript: async () => [{ result: { title: 'existing' } }] },
  };
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8').split("chrome.alarms.create(")[0];
  const api = runInNewContext(source + '\n({ tools: TOOLS, groupTab })', { chrome, importScripts() {}, toolQueue: () => ({}), snapshotPage() {}, readPageGlobals() {}, detectBlocker() {}, checkWaitPage() {}, setTimeout, clearTimeout, URL, TextEncoder });
  return { ...api, state, updates, removed, chrome };
}

test('active tab is attached without navigation', async () => {
  const x = setup();
  expect(await x.tools.open({ url: 'https://different.test/', tab: 'active' })).toEqual({ title: 'existing', embedded: [] });
  expect(x.updates).toEqual([]);
  expect(x.state.robber_tabId).toBe(7);
});

test('data-only tool returns the selected block without building a snapshot', async () => {
  const x = setup({ scripting: { executeScript: async () => [{ result: { data: { note: 'x'.repeat(200) }, embedded: [{ name: '__NEXT_DATA__', bytes: 211 }] } }] } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  const result = await x.tools.data({ name: '__NEXT_DATA__', maxBytes: 50 });
  expect(result.name).toBe('__NEXT_DATA__');
  expect(result.bytes).toBeUndefined();
  expect(result.data.note).toBe('x'.repeat(200));
});

test('snap and data include globals already installed in the page MAIN world', async () => {
  const globals = [{ name: '__NUXT__', bytes: 24, data: { data: [{ sku: 'N1' }] } }, { name: '__APOLLO_STATE__', bytes: 26, data: { ROOT_QUERY: { sku: 'A1' } } }];
  const x = setup({ scripting: { executeScript: async ({ world, args }) => world === 'MAIN'
    ? [{ result: args[0].name ? globals.find((block) => block.name === args[0].name) : globals.map(({ name, bytes }) => ({ name, bytes })) }]
    : [{ result: { title: 'page', embedded: [], dataError: `no embedded data block named ${args[0]?.dataName}` } }] } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  expect((await x.tools.snap({})).embedded).toEqual(globals.map(({ name, bytes }) => ({ name, bytes })));
  expect((await x.tools.data({ name: '__NUXT__' })).data).toEqual({ data: [{ sku: 'N1' }] });
});

test('MAIN-world payload size is recomputed in the background and oversized data is rejected', async () => {
  const x = setup({ scripting: { executeScript: async ({ world, args }) => world === 'MAIN'
    ? [{ result: { name: '__NUXT__', bytes: 1, data: { large: 'x'.repeat(1_000_001) } } }]
    : [{ result: { dataError: 'no embedded data block named __NUXT__', embedded: [] } }] } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  await expect(x.tools.data({ name: '__NUXT__' })).rejects.toMatchObject({ code: 'CANNOT_ACCESS', message: 'global data exceeds the 1000000 byte read limit' });
});

test('cyclic MAIN-world payloads report an unreadable global instead of NOT_FOUND', async () => {
  const data = {}; data.self = data;
  const x = setup({ scripting: { executeScript: async ({ world }) => world === 'MAIN'
    ? [{ result: { name: '__NUXT__', bytes: 1, data } }]
    : [{ result: { dataError: 'no embedded data block named __NUXT__', embedded: [] } }] } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  await expect(x.tools.data({ name: '__NUXT__' })).rejects.toMatchObject({ code: 'CANNOT_ACCESS', message: 'global data is cyclic or cannot be serialized' });
});

test('invalid DOM candidate and global fallback have matching snapshot/list/read bytes', async () => {
  const data = { value: 'from-global' }, bytes = JSON.stringify(data).length;
  const x = setup({ scripting: { executeScript: async ({ world, args }) => world === 'MAIN'
    ? [{ result: args[0].name ? { name: '__NUXT__', bytes: 1, data } : [{ name: '__NUXT__', bytes }] }]
    : [{ result: { embedded: [{ name: '__NUXT__', bytes: 15, parseError: true }], ...(args[0]?.dataOnly && { dataError: 'embedded data block __NUXT__ is not valid JSON', parseError: true }) } }] } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  expect((await x.tools.snap({})).embedded).toEqual([{ name: '__NUXT__', bytes }]);
  expect(await x.tools.data({ name: '__NUXT__' })).toMatchObject({ name: '__NUXT__', bytes, data });
});

test('unvalidated DOM JSON uses global summary and global bytes on named reads', async () => {
  const data = { value: 'global-state' }, bytes = JSON.stringify(data).length;
  const x = setup({ scripting: { executeScript: async ({ world, args }) => world === 'MAIN'
    ? [{ result: args[0].name ? { name: '__NUXT__', bytes: 999, data } : [{ name: '__NUXT__', bytes }] }]
    : [{ result: args[0]?.dataOnly
      ? { name: '__NUXT__', bytes: 65_550, data: { value: 'dom-state' }, unvalidated: true, embedded: [{ name: '__NUXT__', bytes: 65_550, unvalidated: true }] }
      : { embedded: [{ name: '__NUXT__', bytes: 65_550, unvalidated: true }] } }] } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  expect((await x.tools.snap({})).embedded).toEqual([{ name: '__NUXT__', bytes }]);
  expect(await x.tools.data({ name: '__NUXT__' })).toMatchObject({ name: '__NUXT__', bytes, data });
});

test('invalid JSON-LD and invalid NEXT_DATA report CANNOT_ACCESS rather than NOT_FOUND', async () => {
  const calls = [];
  const x = setup({ scripting: { executeScript: async ({ world, args }) => {
    calls.push(world || 'ISOLATED');
    return [{ result: { dataError: `embedded data block ${args[0].dataName} is not valid JSON`, parseError: true, bytes: 10 } }];
  } } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  await expect(x.tools.data({ name: 'json-ld' })).rejects.toMatchObject({ code: 'CANNOT_ACCESS' });
  await expect(x.tools.data({ name: '__NEXT_DATA__' })).rejects.toMatchObject({ code: 'CANNOT_ACCESS' });
});

test('over-budget inline candidate missing from DOM uses global listing and read bytes', async () => {
  const data = { value: 'from-global' }, bytes = JSON.stringify(data).length;
  const x = setup({ scripting: { executeScript: async ({ world, args }) => world === 'MAIN'
    ? [{ result: args[0].name ? { name: '__NUXT__', bytes: 999, data } : [{ name: '__NUXT__', bytes }] }]
    : [{ result: args[0]?.dataOnly ? { dataError: 'no embedded data block named __NUXT__', embedded: [] } : { embedded: [] } }] } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  expect((await x.tools.data({})).embedded).toEqual([{ name: '__NUXT__', bytes }]);
  expect(await x.tools.data({ name: '__NUXT__' })).toMatchObject({ name: '__NUXT__', bytes, data });
});

test('invalid DOM JSON falls back to a valid global and reports that source byte size', async () => {
  const globalData = { value: 'global' };
  const globalBytes = JSON.stringify(globalData).length;
  const x = setup({ scripting: { executeScript: async ({ world, args }) => world === 'MAIN'
    ? [{ result: { name: '__INITIAL_STATE__', bytes: 999, data: globalData } }]
    : [{ result: args[0]?.dataOnly
      ? { dataError: 'embedded data block __INITIAL_STATE__ is not valid JSON', parseError: true, bytes: 14, embedded: [{ name: '__INITIAL_STATE__', bytes: 14, parseError: true }] }
      : { embedded: [{ name: '__INITIAL_STATE__', bytes: 14 }] } }] } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  const result = await x.tools.data({ name: '__INITIAL_STATE__' });
  expect(result).toMatchObject({ name: '__INITIAL_STATE__', bytes: globalBytes, data: globalData });
});

test('DOM blocks keep the same source and byte count when a global has the same name', async () => {
  const calls = [];
  const x = setup({ scripting: { executeScript: async ({ world, args }) => {
    calls.push(world || 'ISOLATED');
    return world === 'MAIN'
      ? [{ result: args[0].name ? { name: '__NUXT__', bytes: 200, data: { source: 'global' } } : [{ name: '__NUXT__', bytes: 200 }] }]
      : [{ result: args[0]?.dataOnly ? { name: '__NUXT__', bytes: 10, data: { source: 'dom' }, embedded: [{ name: '__NUXT__', bytes: 10 }] } : { embedded: [{ name: '__NUXT__', bytes: 10 }] } }];
  } } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  expect((await x.tools.snap({})).embedded).toEqual([{ name: '__NUXT__', bytes: 10 }]);
  const mainCallsBeforeData = calls.filter((world) => world === 'MAIN').length;
  const block = await x.tools.data({ name: '__NUXT__' });
  expect(block).toMatchObject({ name: '__NUXT__', bytes: 10, data: { source: 'dom' } });
  expect(calls.filter((world) => world === 'MAIN')).toHaveLength(mainCallsBeforeData);
});

test('page global results are filtered, validated, and deduplicated', async () => {
  const x = setup({ scripting: { executeScript: async ({ world }) => world === 'MAIN' ? [{ result: [
    { name: '__NUXT__', bytes: '5', data: { sku: 'bad' } }, { name: '__NUXT__', bytes: 99, data: { sku: 'N2' } },
    { name: 'json-ld', bytes: 200, data: { fake: true } }, { name: '__APOLLO_STATE__', bytes: '12', data: { bad: true } },
    { name: '__INITIAL_STATE__', bytes: 8, data: 'x' },
  ] }] : [{ result: { title: 'page', embedded: [] } }] } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  const snap = await x.tools.snap({});
  expect(snap.embedded).toEqual([{ name: '__NUXT__', bytes: 99 }, { name: '__INITIAL_STATE__', bytes: 8 }]);
});

test('data checks blockers before reading embedded blocks', async () => {
  const calls = [];
  const x = setup({ scripting: { executeScript: async ({ func }) => {
    calls.push(func.name);
    return [{ result: func.name === 'detectBlocker' ? { kind: 'captcha', reason: 'verification' } : { embedded: [] } }];
  } } }, { robber_tabId: 7 });
  await expect(x.tools.data({})).rejects.toMatchObject({ code: 'HALT' });
  expect(calls).toEqual(['detectBlocker']);
});

test('tab identity survives service worker wake-up within the same browser session', async () => {
  const session = {};
  const first = setup({}, session);
  await first.tools.open({ url: 'https://example.test/', tab: 'active' });
  const awakened = setup({}, session);
  expect(await awakened.tools.snap({})).toEqual({ title: 'existing', embedded: [] });
});

test('browser startup clears persisted tab identities before reconnecting', async () => {
  const state = { robber_tabId: 7, robber_ownedTabId: 7, robber_secret: 'keep' };
  let startup;
  const event = { addListener() {} };
  const chrome = {
    runtime: { getManifest: () => ({ version: '1.0' }), onStartup: { addListener: (fn) => { startup = fn; } }, onInstalled: event, onMessage: event },
    alarms: { create() {}, onAlarm: event }, action: { setBadgeText: async () => {} },
    storage: { session: { get: async () => ({}), set: async () => {}, remove: async () => {} }, local: {
      get: async (keys) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((key) => [key, state[key]])),
      set: async (v) => Object.assign(state, v),
      remove: async (keys) => { for (const key of Array.isArray(keys) ? keys : [keys]) delete state[key]; },
    } },
  };
  class Socket { constructor() { this.readyState = 0; } }
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8').replace(/\nconnect\(\);\s*$/, '\n');
  runInNewContext(source, { chrome, importScripts() {}, toolQueue: () => ({}), snapshotPage() {}, setTimeout, clearTimeout, URL, WebSocket: Socket, parsePort: () => 1234, wsUrl: () => 'ws://localhost', newNonce: () => 'nonce' });
  await startup();
  expect(state.robber_tabId).toBeUndefined();
  expect(state.robber_ownedTabId).toBeUndefined();
  expect(state.robber_secret).toBe('keep');
});

test('browser startup cleanup does not close an already active socket', async () => {
  let startup, socket;
  const event = { addListener() {} };
  const chrome = {
    runtime: { getManifest: () => ({ version: '1.0' }), onStartup: { addListener: (fn) => { startup = fn; } }, onInstalled: event, onMessage: event },
    alarms: { create() {}, onAlarm: event }, action: { setBadgeText: async () => {} },
    storage: {
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    },
  };
  class Socket { static OPEN = 1; constructor() { socket = this; this.readyState = 1; this.closed = false; } close() { this.closed = true; } }
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  runInNewContext(source, { chrome, importScripts() {}, toolQueue: () => ({ drop() {} }), snapshotPage() {}, setTimeout, clearTimeout, URL, WebSocket: Socket, parsePort: () => 1234, wsUrl: () => 'ws://localhost', newNonce: () => 'nonce' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const existing = socket;
  expect(existing).toBeDefined();
  await startup();
  expect(existing.closed).toBe(false);
  expect(socket).toBe(existing);
});

test('a job arriving during browser startup cannot read a stale tab before cleanup', async () => {
  const state = { robber_tabId: 7, robber_ownedTabId: 7 }, session = {};
  let startup, release, reads = 0;
  const pending = new Promise((resolve) => { release = resolve; });
  const event = { addListener() {} };
  const chrome = {
    runtime: { getManifest: () => ({ version: '1.0' }), onStartup: { addListener: (fn) => { startup = fn; } }, onInstalled: event, onMessage: event },
    alarms: { create() {}, onAlarm: event }, action: { setBadgeText: async () => {} },
    tabs: { get: async () => ({ id: 7 }) },
    scripting: { executeScript: async () => { reads++; return [{ result: { title: 'unrelated tab' } }]; } },
    storage: {
      local: {
        get: async (keys) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((key) => [key, state[key]])),
        set: async (v) => Object.assign(state, v),
        remove: async (keys) => { await pending; for (const key of Array.isArray(keys) ? keys : [keys]) delete state[key]; },
      },
      session: {
        get: async (keys) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((key) => [key, session[key]])),
        set: async (v) => Object.assign(session, v),
        remove: async (keys) => { for (const key of Array.isArray(keys) ? keys : [keys]) delete session[key]; },
      },
    },
  };
  class Socket { constructor() { this.readyState = 0; } }
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8').replace(/\nconnect\(\);\s*$/, '\n');
  const api = runInNewContext(source + '\n({ runTool })', { chrome, importScripts() {}, toolQueue: () => ({}), snapshotPage() {}, setTimeout, clearTimeout, URL, WebSocket: Socket, parsePort: () => 1234, wsUrl: () => 'ws://localhost', newNonce: () => 'nonce' });
  const started = startup();
  const result = api.runTool({ id: 1, tool: 'snap', args: {} });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const prematureReads = reads;
  release();
  await started;
  const reply = await result;
  expect(prematureReads).toBe(0);
  expect(reply.code).toBe('NO_TAB');
});

test('closing a tab during navigation fails promptly and removes listeners', async () => {
  const x = setup();
  const updated = new Set(), removed = new Set();
  x.chrome.tabs.onUpdated = { addListener: (fn) => updated.add(fn), removeListener: (fn) => updated.delete(fn) };
  x.chrome.tabs.onRemoved = { addListener: (fn) => removed.add(fn), removeListener: (fn) => removed.delete(fn) };
  x.chrome.tabs.update = async (id) => { for (const fn of removed) fn(id, {}); };
  const result = await Promise.race([
    x.tools.open({ url: 'https://example.test/' }).then(() => 'success', (e) => e.code),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 50)),
  ]);
  expect(result).toBe('NO_TAB');
  expect(updated.size).toBe(0);
  expect(removed.size).toBe(0);
});

test('failed tab navigation removes its listeners', async () => {
  const x = setup();
  const updated = new Set(), removed = new Set();
  x.chrome.tabs.onUpdated = { addListener: (fn) => updated.add(fn), removeListener: (fn) => updated.delete(fn) };
  x.chrome.tabs.onRemoved = { addListener: (fn) => removed.add(fn), removeListener: (fn) => removed.delete(fn) };
  x.chrome.tabs.update = async () => { throw Error('navigation failed'); };
  await expect(x.tools.open({ url: 'https://example.test/' })).rejects.toThrow('navigation failed');
  expect(updated.size).toBe(0);
  expect(removed.size).toBe(0);
});

test('navigation failure after the tab closed reports NO_TAB', async () => {
  const x = setup();
  let closed = false;
  x.chrome.tabs.get = async () => { if (closed) throw Error('tab closed'); return { id: 7, groupId: -1, windowId: 1 }; };
  x.chrome.tabs.update = async () => { closed = true; throw Error('No tab with id: 7'); };
  await expect(x.tools.open({ url: 'https://example.test/' })).rejects.toMatchObject({ code: 'NO_TAB' });
});

test('active tab in a group named robber is never reused as an owned tab', async () => {
  const userTab = { id: 7, groupId: 3, windowId: 1 };
  const ownTab = { id: 8, groupId: -1, windowId: 1 };
  const x = setup({ query: async () => [userTab], get: async (id) => id === 7 ? userTab : ownTab, create: async () => ownTab });
  x.chrome.tabGroups.get = async () => ({ id: 3, title: 'robber' });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  const tab = await x.groupTab();
  expect(tab.id).toBe(8);
  expect(x.state.robber_ownedTabId).toBe(8);
  expect(x.updates).toEqual([]);
});

test('failed grouping removes the newly created tab', async () => {
  const x = setup({ group: async () => { throw new Error('group failed'); } });
  await expect(x.tools.open({ url: 'https://example.test/' })).rejects.toMatchObject({ code: 'NO_TAB' });
  expect(x.removed).toEqual([7]);
});

test('failed regrouping does not close an existing owned tab', async () => {
  const x = setup({ group: async () => { throw new Error('group failed'); } });
  x.state.robber_ownedTabId = 7;
  await expect(x.groupTab()).rejects.toMatchObject({ code: 'NO_TAB' });
  expect(x.removed).toEqual([]);
});

test('closed tab during snapshot returns NO_TAB', async () => {
  const x = setup();
  x.chrome.scripting.executeScript = async () => { x.chrome.tabs.get = async () => { throw Error('closed'); }; throw Error('closed'); };
  await expect(x.tools.open({ url: 'https://example.test/', tab: 'active' })).rejects.toMatchObject({ code: 'NO_TAB' });
});

test('resumes grouping an owned tab left after interruption', async () => {
  let creates = 0;
  const x = setup({ create: async () => { creates++; throw Error('unexpected tab'); } });
  x.state.robber_ownedTabId = 7;
  expect((await x.groupTab()).id).toBe(7);
  expect(creates).toBe(0);
});

test('wait times out when a condition matches only after its deadline', async () => {
  const x = setup({}, { robber_tabId: 7 });
  x.chrome.scripting.executeScript = async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    return [{ result: { matched: true, resCount: 0, url: 'https://example.test/' } }];
  };
  await expect(x.tools.wait({ text: 'ready', timeoutMs: 10 })).rejects.toMatchObject({ code: 'TIMEOUT' });
});

test('network idle waits for in-flight requests and a quiet period', async () => {
  const x = setup({ get: async () => ({ id: 7, status: 'complete' }) }, { robber_tabId: 7 });
  x.chrome.scripting.executeScript = async () => [{ result: { matched: true, url: 'https://example.test/' } }];
  const request = { tabId: 7, requestId: 'request-1' };
  x.chrome.webRequest.onBeforeRequest.listeners[0](request);
  await expect(x.tools.wait({ netIdle: true, timeoutMs: 650 })).rejects.toMatchObject({ code: 'TIMEOUT' });
  x.chrome.webRequest.onCompleted.listeners[0](request);
  const result = await x.tools.wait({ netIdle: true, timeoutMs: 1200 });
  expect(result.elapsedMs).toBeGreaterThanOrEqual(500);
});
