import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function setup(overrides = {}, state = {}) {
  const updates = [], removed = [];
  const tab = { id: 7, groupId: -1, windowId: 1 };
  const chrome = {
    runtime: { getManifest: () => ({ version: '1.0' }) }, action: { setBadgeText: async () => {} },
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} }, session: { get: async (key) => ({ [key]: state[key] }), set: async (v) => Object.assign(state, v), remove: async (key) => { delete state[key]; } } },
    tabs: { query: async () => [tab], get: async () => tab, create: async () => tab, update: async (...a) => updates.push(a), remove: async (id) => removed.push(id), group: async () => 3, onUpdated: { addListener() {}, removeListener() {} }, ...overrides },
    tabGroups: { get: async () => null, query: async () => [], update: async () => {} },
    scripting: { executeScript: async () => [{ result: { title: 'existing' } }] },
  };
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8').split("chrome.alarms.create(")[0];
  const api = runInNewContext(source + '\n({ tools: TOOLS, groupTab })', { chrome, importScripts() {}, toolQueue: () => ({}), snapshotPage() {}, setTimeout, clearTimeout, URL });
  return { ...api, state, updates, removed, chrome };
}

test('active tab is attached without navigation', async () => {
  const x = setup();
  expect(await x.tools.open({ url: 'https://different.test/', tab: 'active' })).toEqual({ title: 'existing' });
  expect(x.updates).toEqual([]);
  expect(x.state.robber_tabId).toBe(7);
});

test('tab identity survives service worker wake-up within the same browser session', async () => {
  const session = {};
  const first = setup({}, session);
  await first.tools.open({ url: 'https://example.test/', tab: 'active' });
  const awakened = setup({}, session);
  expect(await awakened.tools.snap({})).toEqual({ title: 'existing' });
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
