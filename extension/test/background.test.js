import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext as runVm } from 'node:vm';

function runInNewContext(source, context) {
  const event = () => ({ listeners: [], addListener(fn) { this.listeners.push(fn); }, removeListener() {} });
  context.chrome.webRequest ??= { onBeforeRequest: event(), onCompleted: event(), onErrorOccurred: event() };
  context.chrome.debugger ??= { onEvent: event(), onDetach: event(), attach: async () => {}, detach: async () => {}, sendCommand: async () => ({}) };
  context.chrome.tabs ??= {};
  context.chrome.tabs.onRemoved ??= event();
  return runVm(source, context);
}

function setup(overrides = {}, state = {}) {
  const updates = [], removed = [];
  const alarmListeners = [], scheduledAlarms = new Map();
  const alarms = overrides.alarms ?? {
    onAlarm: { addListener(fn) { alarmListeners.push(fn); }, removeListener() {} },
    create(name, info) { scheduledAlarms.set(name, info); },
    async clear(name) { return scheduledAlarms.delete(name); },
  };
  const tab = { id: 7, groupId: -1, windowId: 1, url: 'https://example.test/' };
  const chrome = {
    runtime: { getManifest: () => ({ version: '1.0' }) }, action: { setBadgeText: async () => {} },
    alarms,
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} }, session: { get: async (key) => ({ [key]: state[key] }), set: async (v) => Object.assign(state, v), remove: async (key) => { delete state[key]; } } },
    debugger: overrides.debugger ?? { onEvent: { addListener() {}, removeListener() {} }, onDetach: { addListener() {}, removeListener() {} }, attach: async () => {}, detach: async () => {}, sendCommand: async () => ({}) },
    tabs: { query: async () => [tab], get: async () => tab, create: async () => tab, update: async (...a) => updates.push(a), remove: async (id) => removed.push(id), group: async () => 3, onUpdated: { addListener() {}, removeListener() {} }, ...overrides },
    tabGroups: { get: async () => null, query: async () => [], update: async () => {} },
    scripting: overrides.scripting ?? { executeScript: async () => [{ result: { title: 'existing' } }] },
  };
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8').split("chrome.alarms.create(")[0];
  const api = runInNewContext(source + '\n({ tools: TOOLS, groupTab })', { chrome, importScripts() {}, toolQueue: () => ({}), snapshotPage() {}, readPageGlobals() {}, detectBlocker() {}, checkWaitPage() {}, actPage() {}, afterActPage() {}, setTimeout, clearTimeout, URL, TextEncoder, crypto: { randomUUID: () => 'test-uuid' } });
  return { ...api, state, updates, removed, chrome, alarms, alarmListeners, scheduledAlarms };
}

test('active tab is attached without navigation', async () => {
  const x = setup();
  expect(await x.tools.open({ url: 'https://different.test/', tab: 'active' })).toEqual({ title: 'existing', embedded: [] });
  expect(x.updates).toEqual([]);
  expect(x.state.robber_tabId).toBe(7);
});

test('network recording attaches only for the recording lifetime and filters captured requests', async () => {
  const events = { listeners: [], addListener(fn) { this.listeners.push(fn); }, removeListener(fn) { this.listeners = this.listeners.filter((x) => x !== fn); } };
  const calls = [];
  const x = setup({ debugger: {
    onEvent: events, onDetach: { addListener() {}, removeListener() {} },
    attach: async (...args) => calls.push(['attach', ...args]),
    detach: async (...args) => calls.push(['detach', ...args]),
    sendCommand: async (target, method, params) => { calls.push(['command', method]); return method === 'Network.getResponseBody' ? { body: '{"ok":true}', base64Encoded: false } : {}; },
  } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  const started = await x.tools.netRecordStart({ filter: ['xhr'] });
  expect(started.recordingId).toMatch(/^rec-/);
  expect(calls).toContainEqual(['command', 'Network.enable']);
  const emit = (method, params) => events.listeners[0]({ tabId: 7 }, method, params);
  emit('Network.requestWillBeSent', { requestId: 'ignored', type: 'Document', request: { method: 'GET', url: 'https://example.test/page' } });
  emit('Network.requestWillBeSent', { requestId: 'r1', type: 'XHR', request: { method: 'POST', url: 'https://example.test/api', headers: { Authorization: 'Bearer secret' }, postData: 'x=1' } });
  emit('Network.responseReceived', { requestId: 'r1', response: { status: 200, headers: { 'Content-Type': 'application/json' } } });
  emit('Network.loadingFinished', { requestId: 'r1' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const stopped = await x.tools.netRecordStop({});
  expect(stopped).toMatchObject({ recordingId: started.recordingId, requests: 1 });
  expect(calls).toContainEqual(['detach', { tabId: 7 }]);
  expect((await x.tools.netShow({ id: started.recordingId })).requests).toMatchObject([{ method: 'POST', status: 200, responseBody: '{"ok":true}' }]);
});

test('failed debugger attach does not leave a recording active', async () => {
  let attachCount = 0;
  const calls = [];
  const x = setup({ debugger: {
    onEvent: { addListener() {}, removeListener() {} }, onDetach: { addListener() {}, removeListener() {} },
    attach: async () => { if (++attachCount === 1) throw new Error('busy'); },
    detach: async (...args) => calls.push(args), sendCommand: async () => ({}),
  } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  await expect(x.tools.netRecordStart({})).rejects.toMatchObject({ code: 'CANNOT_ACT' });
  expect(await x.tools.netRecordStart({})).toHaveProperty('recordingId');
  expect(calls).toEqual([]);
});

test('stop waits for response capture, follows the active recording after tab switch, and merges CDP extra info', async () => {
  const events = { listeners: [], addListener(fn) { this.listeners.push(fn); }, removeListener() {} };
  let resolveBody, detached = false;
  const x = setup({ debugger: {
    onEvent: events, onDetach: { addListener() {}, removeListener() {} },
    attach: async () => {}, detach: async () => { detached = true; },
    sendCommand: async (_target, method) => method === 'Network.getResponseBody'
      ? new Promise((resolve) => { resolveBody = resolve; }) : {},
  } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  const started = await x.tools.netRecordStart({});
  const emit = (method, params) => events.listeners[0]({ tabId: 7 }, method, params);
  emit('Network.requestWillBeSentExtraInfo', { requestId: 'r1', headers: { Cookie: 'session=secret' } });
  emit('Network.requestWillBeSent', { requestId: 'r1', type: 'XHR', request: { method: 'GET', url: 'https://example.test/api', headers: {} } });
  emit('Network.responseReceived', { requestId: 'r1', response: { status: 200, headers: {} } });
  emit('Network.responseReceivedExtraInfo', { requestId: 'r1', headers: { 'Set-Cookie': 'a=secretA; Path=/\nb=secretB; Path=/' } });
  emit('Network.loadingFinished', { requestId: 'r1' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  x.state.robber_tabId = 99;
  const stoppedPromise = x.tools.netRecordStop({});
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(detached).toBe(false);
  resolveBody({ body: 'ok', base64Encoded: false });
  expect(await stoppedPromise).toMatchObject({ recordingId: started.recordingId, requests: 1 });
  expect(detached).toBe(true);
  const captured = (await x.tools.netShow({ id: started.recordingId })).requests[0];
  expect(captured.requestHeaders.Cookie).toBe('session=secret');
  expect(captured.responseHeaders['Set-Cookie']).toContain('secretB');
  expect(captured.responseBody).toBe('ok');
});

test('filters before requesting response bodies and marks capped bodies truncated', async () => {
  const events = { listeners: [], addListener(fn) { this.listeners.push(fn); }, removeListener() {} };
  const bodyCalls = [];
  const x = setup({ debugger: {
    onEvent: events, onDetach: { addListener() {}, removeListener() {} }, attach: async () => {}, detach: async () => {},
    sendCommand: async (_target, method) => { bodyCalls.push(method); return { body: 'x'.repeat(5000) }; },
  } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  const started = await x.tools.netRecordStart({ filter: ['xhr'] });
  const emit = (method, params) => events.listeners[0]({ tabId: 7 }, method, params);
  emit('Network.requestWillBeSent', { requestId: 'doc', type: 'Document', request: { url: 'https://example.test/' } });
  emit('Network.loadingFinished', { requestId: 'doc' });
  emit('Network.requestWillBeSent', { requestId: 'xhr', type: 'XHR', request: { url: 'https://example.test/api', postData: 'p'.repeat(5000), headers: { 'X-Long': 'j'.repeat(600) } } });
  emit('Network.loadingFinished', { requestId: 'xhr' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await x.tools.netRecordStop({});
  expect(bodyCalls.filter((name) => name === 'Network.getResponseBody')).toHaveLength(1);
  const record = (await x.tools.netShow({ id: started.recordingId })).requests[0];
  expect(record.responseBody).toHaveLength(4096);
  expect(record.responseBodyTruncated).toBe(true);
  expect(record.requestBody).toHaveLength(4096);
  expect(record.requestBodyTruncated).toBe(true);
  expect(record.requestHeaders['X-Long']).toBe('[TRUNCATED]');
});

test('upload does not detach a recording debugger and only detaches an owned successful attach', async () => {
  const calls = [];
  const x = setup({ debugger: {
    onEvent: { addListener() {}, removeListener() {} }, onDetach: { addListener() {}, removeListener() {} },
    attach: async (...args) => calls.push(['attach', ...args]), detach: async (...args) => calls.push(['detach', ...args]), sendCommand: async () => ({}),
  } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  await x.tools.netRecordStart({});
  await expect(x.tools.upload({ debugger: true, id: 'e1', paths: [] })).rejects.toMatchObject({ code: 'CANNOT_ACT' });
  expect(calls).toEqual([['attach', { tabId: 7 }, '1.3']]);
});

test('upload does not detach when its own debugger attach fails', async () => {
  const calls = [];
  const x = setup({
    debugger: {
      onEvent: { addListener() {}, removeListener() {} }, onDetach: { addListener() {}, removeListener() {} },
      attach: async (...args) => { calls.push(['attach', ...args]); throw new Error('busy'); },
      detach: async (...args) => calls.push(['detach', ...args]), sendCommand: async () => ({}),
    },
    scripting: { executeScript: async () => [{ result: {} }] },
  });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  await expect(x.tools.upload({ debugger: true, id: 'e1', paths: [] })).rejects.toMatchObject({ code: 'CANNOT_ACT' });
  expect(calls).toEqual([['attach', { tabId: 7 }, '1.3']]);
});

test('recording can be stopped by id independent of the current robber tab', async () => {
  const calls = [];
  const x = setup({ debugger: {
    onEvent: { addListener() {}, removeListener() {} }, onDetach: { addListener() {}, removeListener() {} },
    attach: async () => {}, detach: async (...args) => calls.push(args), sendCommand: async () => ({}),
  } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  const started = await x.tools.netRecordStart({});
  x.state.robber_tabId = 99;
  expect(await x.tools.netRecordStop({ id: started.recordingId })).toEqual({ recordingId: started.recordingId, requests: 0 });
  expect(calls).toEqual([[{ tabId: 7 }]]);
});

test('recording expiry alarm detaches the saved tab after a worker restart', async () => {
  const state = {};
  const first = setup({}, state);
  await first.tools.open({ url: 'https://example.test/', tab: 'active' });
  const started = await first.tools.netRecordStart({});
  const alarmName = `robber-net-recording-${started.recordingId}`;
  expect(first.scheduledAlarms.get(alarmName).when).toBeGreaterThan(Date.now());
  expect(state[`robber_net_recording_${started.recordingId}`]).toBe(7);

  const detached = [];
  setup({ alarms: first.alarms, debugger: {
    onEvent: { addListener() {}, removeListener() {} }, onDetach: { addListener() {}, removeListener() {} },
    attach: async () => {}, detach: async (target) => detached.push(target), sendCommand: async () => ({}),
  } }, state);
  first.alarmListeners[1]({ name: alarmName });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(detached).toEqual([{ tabId: 7 }]);
  expect(state[`robber_net_recording_${started.recordingId}`]).toBeUndefined();
  await first.tools.netRecordStop({ id: started.recordingId });
});

test('redirects retain each request step in the recording', async () => {
  const events = { listeners: [], addListener(fn) { this.listeners.push(fn); }, removeListener() {} };
  const x = setup({ debugger: {
    onEvent: events, onDetach: { addListener() {}, removeListener() {} }, attach: async () => {}, detach: async () => {},
    sendCommand: async () => ({ body: '', base64Encoded: false }),
  } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  const started = await x.tools.netRecordStart({});
  const emit = (method, params) => events.listeners[0]({ tabId: 7 }, method, params);
  emit('Network.requestWillBeSent', { requestId: 'redirect', type: 'XHR', request: { method: 'GET', url: 'https://example.test/old' } });
  emit('Network.requestWillBeSent', { requestId: 'redirect', type: 'XHR', redirectResponse: { status: 302, headers: { Location: 'https://example.test/new' } }, request: { method: 'GET', url: 'https://example.test/new' } });
  emit('Network.loadingFinished', { requestId: 'redirect' });
  await x.tools.netRecordStop({});
  expect((await x.tools.netShow({ id: started.recordingId })).requests).toMatchObject([
    { url: 'https://example.test/old', status: 302 },
    { url: 'https://example.test/new' },
  ]);
});

test('response ExtraInfo before responseReceived remains merged into that response', async () => {
  const events = { listeners: [], addListener(fn) { this.listeners.push(fn); }, removeListener() {} };
  const x = setup({ debugger: {
    onEvent: events, onDetach: { addListener() {}, removeListener() {} }, attach: async () => {}, detach: async () => {},
    sendCommand: async () => ({ body: '', base64Encoded: false }),
  } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  const started = await x.tools.netRecordStart({});
  const emit = (method, params) => events.listeners[0]({ tabId: 7 }, method, params);
  emit('Network.requestWillBeSent', { requestId: 'r1', type: 'XHR', request: { url: 'https://example.test/api' } });
  emit('Network.responseReceivedExtraInfo', { requestId: 'r1', headers: { 'Set-Cookie': 'sid=early; Path=/' } });
  emit('Network.responseReceived', { requestId: 'r1', response: { status: 200, hasExtraInfo: true, headers: { 'Content-Type': 'application/json' } } });
  emit('Network.loadingFinished', { requestId: 'r1' });
  await x.tools.netRecordStop({});
  const request = (await x.tools.netShow({ id: started.recordingId })).requests[0];
  expect(request.responseHeaders['Set-Cookie']).toContain('sid=early');
  expect(request.responseExtraHeaders).toBeUndefined();
  expect(request.responseExtraSeen).toBeUndefined();
});

test('redirect hop ExtraInfo is attributed to the correct hop in either event order', async () => {
  const events = { listeners: [], addListener(fn) { this.listeners.push(fn); }, removeListener() {} };
  const x = setup({ debugger: {
    onEvent: events, onDetach: { addListener() {}, removeListener() {} }, attach: async () => {}, detach: async () => {},
    sendCommand: async () => ({ body: '', base64Encoded: false }),
  } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  const started = await x.tools.netRecordStart({});
  const emit = (method, params) => events.listeners[0]({ tabId: 7 }, method, params);
  emit('Network.requestWillBeSent', { requestId: 'redirect', type: 'XHR', request: { url: 'https://example.test/old', headers: { Cookie: 'old=1' } } });
  emit('Network.responseReceivedExtraInfo', { requestId: 'redirect', headers: { 'Set-Cookie': 'redirect=old-hop; Path=/' } });
  emit('Network.requestWillBeSentExtraInfo', { requestId: 'redirect', headers: { Cookie: 'next=2' } });
  emit('Network.requestWillBeSent', { requestId: 'redirect', type: 'XHR', redirectHasExtraInfo: true,
    redirectResponse: { status: 302, headers: { Location: 'https://example.test/new' } },
    request: { url: 'https://example.test/new', headers: {} } });
  emit('Network.responseReceived', { requestId: 'redirect', response: { status: 200, hasExtraInfo: true, headers: {} } });
  emit('Network.responseReceivedExtraInfo', { requestId: 'redirect', headers: { 'Set-Cookie': 'new=next-hop; Path=/' } });
  emit('Network.loadingFinished', { requestId: 'redirect' });
  await x.tools.netRecordStop({});
  const requests = (await x.tools.netShow({ id: started.recordingId })).requests;
  expect(requests[0]).toMatchObject({ url: 'https://example.test/old', status: 302 });
  expect(requests[0].requestHeaders.Cookie).toBe('old=1');
  expect(requests[0].responseHeaders['Set-Cookie']).toContain('old-hop');
  expect(requests[0].responseExtraHeaders).toBeUndefined();
  expect(requests[0].responseExtraSeen).toBeUndefined();
  expect(requests[1].url).toBe('https://example.test/new');
  expect(requests[1].requestHeaders.Cookie).toBe('next=2');
  expect(requests[1].responseHeaders['Set-Cookie']).toContain('next-hop');
});

test('redirect at the record cap finalizes the captured hop and ignores later-hop events', async () => {
  const events = { listeners: [], addListener(fn) { this.listeners.push(fn); }, removeListener() {} };
  const x = setup({ debugger: {
    onEvent: events, onDetach: { addListener() {}, removeListener() {} }, attach: async () => {}, detach: async () => {}, sendCommand: async () => ({}),
  } });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  const started = await x.tools.netRecordStart({});
  const emit = (method, params) => events.listeners[0]({ tabId: 7 }, method, params);
  for (let i = 0; i < 199; i++) {
    emit('Network.requestWillBeSent', { requestId: `done-${i}`, type: 'XHR', request: { url: `https://example.test/${i}` } });
    emit('Network.loadingFailed', { requestId: `done-${i}` });
  }
  emit('Network.requestWillBeSent', { requestId: 'last', type: 'XHR', request: { url: 'https://example.test/last' } });
  emit('Network.requestWillBeSent', { requestId: 'last', type: 'XHR', redirectResponse: { status: 302 }, request: { url: 'https://example.test/ignored' } });
  emit('Network.responseReceived', { requestId: 'last', response: { status: 200 } });
  emit('Network.loadingFinished', { requestId: 'last' });
  await x.tools.netRecordStop({});
  const requests = (await x.tools.netShow({ id: started.recordingId })).requests;
  expect(requests).toHaveLength(200);
  expect(requests.at(-1)).toMatchObject({ url: 'https://example.test/last', status: 302 });
});

test('successful upload detaches its own debugger session', async () => {
  const calls = [];
  const x = setup({
    debugger: {
      onEvent: { addListener() {}, removeListener() {} }, onDetach: { addListener() {}, removeListener() {} },
      attach: async (...args) => calls.push(['attach', ...args]), detach: async (...args) => calls.push(['detach', ...args]),
      sendCommand: async (_target, method) => method === 'DOM.getDocument' ? { root: { nodeId: 1 } } : method === 'DOM.querySelector' ? { nodeId: 2 } : {},
    },
    scripting: { executeScript: async ({ func, world }) => world === 'MAIN' ? [{ result: [] }]
      : func.name === 'snapshotPage' ? [{ result: { title: 'page', embedded: [] } }]
        : [{ result: {} }] },
  });
  await x.tools.open({ url: 'https://example.test/', tab: 'active' });
  await x.tools.upload({ debugger: true, id: 'e1', paths: [], snap: true });
  expect(calls).toEqual([['attach', { tabId: 7 }, '1.3'], ['detach', { tabId: 7 }]]);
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

test('a failed tool call is kept for the popup, newest first, five at most', async () => {
  const local = {};
  const chrome = {
    runtime: { getManifest: () => ({ version: '1.0' }) },
    storage: { local: { get: async (k) => ({ [k]: local[k] }), set: async (v) => Object.assign(local, v) }, session: { get: async () => ({}) } },
    tabs: { get: async () => null },
  };
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8').split('chrome.alarms.create(')[0];
  const api = runInNewContext(source + '\n({ runTool })', { chrome, importScripts() {}, toolQueue: () => ({}), setTimeout, clearTimeout, URL });
  for (let id = 0; id < 7; id++) expect((await api.runTool({ id, tool: 'snap', args: {} })).code).toBe('NO_TAB');
  expect(local.robber_problems).toHaveLength(5);
  expect(local.robber_problems[0]).toMatchObject({ tool: 'snap', code: 'NO_TAB' });
});

test('shot captures through the debugger without switching tabs and detaches', async () => {
  const calls = [];
  const x = setup({
    get: async () => ({ id: 7, windowId: 1, active: false }),
    debugger: {
      onEvent: { addListener() {}, removeListener() {} }, onDetach: { addListener() {}, removeListener() {} },
      attach: async (t) => { calls.push(['attach', t.tabId]); },
      sendCommand: async (t, m, p) => { calls.push(['send', t.tabId, m, p]); return { data: 'AAAA' }; },
      detach: async (t) => { calls.push(['detach', t.tabId]); },
    },
  }, { robber_tabId: 7 });
  expect(await x.tools.shot()).toEqual({ dataUrl: 'data:image/png;base64,AAAA' });
  expect(calls).toEqual([['attach', 7], ['send', 7, 'Page.captureScreenshot', { format: 'png' }], ['detach', 7]]);
});

test('shot reports CANNOT_ACCESS and still detaches when capture fails', async () => {
  const calls = [];
  const x = setup({
    get: async () => ({ id: 7, windowId: 1, active: false }),
    debugger: {
      onEvent: { addListener() {}, removeListener() {} }, onDetach: { addListener() {}, removeListener() {} },
      attach: async () => {},
      sendCommand: async () => { throw new Error('boom'); },
      detach: async (t) => { calls.push(['detach', t.tabId]); },
    },
  }, { robber_tabId: 7 });
  await expect(x.tools.shot()).rejects.toMatchObject({ code: 'CANNOT_ACCESS' });
  expect(calls).toEqual([['detach', 7]]);
});

test('focus activates the robber tab and focuses its window', async () => {
  const calls = [];
  const x = setup({ get: async () => ({ id: 7, windowId: 4, url: 'https://web.telegram.org/k/' }), update: async (...a) => calls.push(['tab', ...a]) }, { robber_tabId: 7 });
  x.chrome.windows = { update: async (...a) => calls.push(['win', ...a]) };
  expect(await x.tools.focus()).toEqual({ focused: true, tabId: 7, url: 'https://web.telegram.org/k/' });
  expect(calls).toEqual([['tab', 7, { active: true }], ['win', 4, { focused: true }]]);
});

function focusSetup(url, { throwOn } = {}) {
  const calls = [];
  const x = setup({ get: async () => ({ id: 7, groupId: -1, windowId: 4, url }), update: async (id, p) => { calls.push(['tab', id, p]); if (throwOn === 'tab' && p.active) throw new Error('boom'); } });
  x.chrome.windows = { update: async (...a) => { calls.push(['win', ...a]); if (throwOn === 'win') throw new Error('boom'); } };
  x.chrome.tabs.onUpdated = { addListener: (fn) => setTimeout(() => { fn(7, { status: 'loading' }); fn(7, { status: 'complete' }); }, 0), removeListener() {} };
  return { x, calls };
}

test('open on web.telegram.org only activates the tab, never focuses the window, and returns the snapshot', async () => {
  const { x, calls } = focusSetup('https://web.telegram.org/k/');
  expect(await x.tools.open({ url: 'https://web.telegram.org/k/' })).toEqual({ title: 'existing', embedded: [] });
  expect(calls).toContainEqual(['tab', 7, { active: true }]);
  expect(calls.some((c) => c[0] === 'win')).toBe(false);
});

test('open does not activate lookalike hosts', async () => {
  const { x, calls } = focusSetup('https://web.telegram.org.evil.com/');
  await x.tools.open({ url: 'https://web.telegram.org.evil.com/' });
  expect(calls.some((c) => c[1] === 7 && c[2]?.active)).toBe(false);
});

for (const throwOn of ['tab', 'win']) {
  test(`open succeeds when ${throwOn} focus throws`, async () => {
    const { x } = focusSetup('https://web.telegram.org/k/', { throwOn });
    expect(await x.tools.open({ url: 'https://web.telegram.org/k/', focus: true })).toEqual({ title: 'existing', embedded: [] });
  });
}

test('explicit open --focus calls both tabs.update and windows.update', async () => {
  const { x, calls } = focusSetup('https://example.test/');
  await x.tools.open({ url: 'https://example.test/', focus: true });
  expect(calls).toContainEqual(['tab', 7, { active: true }]);
  expect(calls).toContainEqual(['win', 4, { focused: true }]);
});

test('focus returns NO_TAB when the tab closes before the update', async () => {
  let closed = false;
  const x = setup({ get: async () => { if (closed) throw new Error('closed'); return { id: 7, windowId: 4 }; }, update: async () => { closed = true; throw new Error('No tab with id: 7'); } }, { robber_tabId: 7 });
  x.chrome.windows = { update: async () => {} };
  await expect(x.tools.focus()).rejects.toMatchObject({ code: 'NO_TAB' });
});

test('focus without a robber tab is NO_TAB', async () => {
  const x = setup();
  await expect(x.tools.focus()).rejects.toMatchObject({ code: 'NO_TAB' });
});
