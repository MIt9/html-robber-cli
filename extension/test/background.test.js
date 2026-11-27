import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function setup(overrides = {}) {
  const state = {}, updates = [], removed = [];
  const tab = { id: 7, groupId: -1, windowId: 1 };
  const chrome = {
    runtime: { getManifest: () => ({ version: '1.0' }) }, action: { setBadgeText: async () => {} },
    storage: { local: { get: async (key) => ({ [key]: state[key] }), set: async (v) => Object.assign(state, v), remove: async (key) => { delete state[key]; } } },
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

test('failed grouping removes the newly created tab', async () => {
  const x = setup({ group: async () => { throw new Error('group failed'); } });
  await expect(x.tools.open({ url: 'https://example.test/' })).rejects.toMatchObject({ code: 'NO_TAB' });
  expect(x.removed).toEqual([7]);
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
