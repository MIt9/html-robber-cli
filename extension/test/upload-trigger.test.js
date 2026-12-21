// upload --trigger: the MAIN-world file capture, the trigger click and the background flow, against happy-dom pages.
import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
const { snapshotPage } = require("../snapshot.js");
const { actPage, afterActPage, diffSnapshots, inspectPage, fileCapturePage, robberKeyInfo } = require("../actions.js");

let wins = [];
afterEach(async () => { for (const w of wins) await w.happyDOM.close(); wins = []; });
function page(html) {
  const w = new Window({ url: "https://chat.test/c/1" });
  wins.push(w);
  w.document.write(html);
  return w;
}
const FILE = { name: "a.txt", type: "text/plain", b64: Buffer.from("hello").toString("base64") };
const cap = (w, phase, extra = {}) => fileCapturePage({ phase, ...extra }, w);

test("an app that creates a detached input and calls input.click() gets the files without any dialog", () => {
  const w = page(`<main><button id="plus">Add files and more</button></main>`);
  const got = [];
  w.document.getElementById("plus").addEventListener("click", () => {
    const input = w.document.createElement("input"); // never attached, like chat apps do
    input.type = "file";
    input.addEventListener("change", () => got.push(...[...input.files].map((f) => f.name)));
    input.click();
  });
  const nativeClick = w.HTMLInputElement.prototype.click;
  expect(cap(w, "arm")).toMatchObject({ ok: true });
  snapshotPage({}, w);
  expect(actPage({ action: "trigger", id: "e1" }, w)).toMatchObject({ ok: true });
  expect(cap(w, "find")).toEqual({ found: true, how: "captured", existing: 0 });
  expect(cap(w, "fill", { files: [FILE] })).toMatchObject({ ok: true, how: "captured", files: 1, detached: true });
  expect(got).toEqual(["a.txt"]);
  cap(w, "disarm");
  expect(w.HTMLInputElement.prototype.click).toBe(nativeClick); // hook removed
  expect(cap(w, "find")).toMatchObject({ error: "File capture is not armed." });
});

test("an input the app appends (display:none) after the trigger click is found as 'appeared'", () => {
  const w = page(`<main><button id="plus">Plus</button><input type="file" id="old" style="display:none"></main>`);
  w.document.getElementById("plus").addEventListener("click", () => {
    const i = w.document.createElement("input"); i.type = "file"; i.id = "new"; i.style.display = "none"; i.multiple = true;
    w.document.body.append(i);
  });
  snapshotPage({}, w);
  cap(w, "arm");
  expect(cap(w, "find")).toMatchObject({ found: true, how: "existing" }); // sole input before the click
  actPage({ action: "trigger", id: "e1" }, w);
  expect(cap(w, "find")).toMatchObject({ found: true, how: "appeared", existing: 2 });
  expect(cap(w, "fill", { files: [FILE, FILE] })).toMatchObject({ ok: true, files: 2, multiple: true, detached: false });
  expect(w.document.getElementById("new").files.length).toBe(2);
  expect(w.document.getElementById("old").files.length).toBe(0);
});

test("an input inside an open shadow root is found; several untouched inputs are ambiguous; multiple files need 'multiple'", () => {
  const w = page(`<main><button>Plus</button><div id="host"></div></main>`);
  const root = w.document.getElementById("host").attachShadow({ mode: "open" });
  root.innerHTML = `<input type="file" style="display:none">`;
  snapshotPage({}, w);
  cap(w, "arm");
  expect(cap(w, "find")).toMatchObject({ found: true, how: "existing" });
  expect(cap(w, "fill", { files: [FILE, FILE] })).toMatchObject({ code: "CANNOT_ACT", error: expect.stringContaining("multiple") });
  expect(cap(w, "fill", { files: [FILE] })).toMatchObject({ ok: true, files: 1 });
  cap(w, "disarm");
  w.document.body.insertAdjacentHTML("beforeend", `<input type="file" style="display:none">`);
  cap(w, "arm");
  expect(cap(w, "find")).toEqual({ found: false, how: "", existing: 2 });
});

test("trigger click sends the pointer sequence, refuses links, and never submits a form", () => {
  const w = page(`<main><form id="f"><button id="plus">Plus</button></form><a href="/x" id="l">Go</a></main>`);
  const seen = [];
  const plus = w.document.getElementById("plus");
  for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) plus.addEventListener(t, () => seen.push(t));
  let submitted = 0;
  w.document.getElementById("f").addEventListener("submit", () => submitted++);
  snapshotPage({}, w);
  expect(actPage({ action: "trigger", id: "e1" }, w)).toMatchObject({ ok: true });
  expect(seen).toEqual(["pointerdown", "mousedown", "pointerup", "mouseup", "click"]);
  expect(submitted).toBe(0);
  expect(actPage({ action: "trigger", id: "e2" }, w)).toMatchObject({ code: "CANNOT_ACT", error: expect.stringContaining("link") });
});

// ---- the background tool, with the real page functions running on a happy-dom window ----
function background(w, { pageReady = true } = {}) {
  const calls = [];
  const tab = { id: 7, groupId: -1, windowId: 1, url: "https://chat.test/c/1" };
  const ev = () => ({ addListener() {}, removeListener() {} });
  const chrome = {
    runtime: { getManifest: () => ({ version: "1.0" }) }, action: { setBadgeText: async () => {} },
    alarms: { onAlarm: ev(), create() {}, async clear() {} },
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} }, session: { get: async (k) => ({ [k]: { robber_tabId: 7 }[k] }), set: async () => {}, remove: async () => {} } },
    debugger: { onEvent: ev(), onDetach: ev(), attach: async () => { calls.push("debugger"); }, detach: async () => {}, sendCommand: async () => ({}) },
    webRequest: { onBeforeRequest: ev(), onCompleted: ev(), onErrorOccurred: ev() },
    tabs: { query: async () => [tab], get: async () => tab, create: async () => tab, update: async () => {}, remove: async () => {}, group: async () => 3, onUpdated: ev(), onRemoved: ev() },
    tabGroups: { get: async () => null, query: async () => [], update: async () => {} },
    scripting: { executeScript: async ({ func, world, args }) => { calls.push(`${world ?? "ISOLATED"}:${func.name}${args?.[0]?.phase ? `:${args[0].phase}` : args?.[0]?.action ? `:${args[0].action}` : ""}`); return [{ result: func(args?.[0], w) }]; } },
  };
  const source = readFileSync(new URL("../background.js", import.meta.url), "utf8").split("chrome.alarms.create(")[0];
  const api = runInNewContext(source + "\n({ tools: TOOLS })", { chrome, importScripts() {}, toolQueue: () => ({}), snapshotPage, actPage, afterActPage, diffSnapshots, inspectPage, fileCapturePage, robberKeyInfo, readPageGlobals: () => [], detectBlocker: () => null, checkWaitPage() {}, setTimeout, clearTimeout, URL, TextEncoder, crypto: { randomUUID: () => "u" } });
  return { ...api, calls };
}

test("upload --trigger: arms the hook, clicks, attaches without a debugger, presses Escape, disarms and reports fileInput", async () => {
  const w = page(`<main><button id="plus">Add files and more</button></main>`);
  const received = [];
  let escaped = 0;
  w.document.addEventListener("keydown", (e) => { if (e.key === "Escape") escaped++; });
  w.document.getElementById("plus").addEventListener("click", () => {
    const input = w.document.createElement("input"); input.type = "file";
    input.addEventListener("change", () => received.push(input.files[0].name));
    input.click();
  });
  const nativeClick = w.HTMLInputElement.prototype.click;
  const x = background(w);
  await x.tools.snap({}); // ids e1.. for the trigger
  const out = await x.tools.upload({ trigger: "e1", files: [FILE] });
  expect(out.fileInput).toMatchObject({ ok: true, how: "captured", files: 1 });
  expect(received).toEqual(["a.txt"]);
  expect(escaped).toBe(1);
  expect(x.calls).not.toContain("debugger");
  const i = (s) => x.calls.indexOf(s);
  expect(i("MAIN:fileCapturePage:arm")).toBeLessThan(i("ISOLATED:actPage:trigger"));
  expect(i("ISOLATED:actPage:trigger")).toBeLessThan(i("MAIN:fileCapturePage:fill"));
  expect(i("MAIN:fileCapturePage:fill")).toBeLessThan(i("ISOLATED:actPage:key"));
  expect(i("MAIN:fileCapturePage:disarm")).toBeGreaterThan(i("MAIN:fileCapturePage:fill"));
  expect(w.HTMLInputElement.prototype.click).toBe(nativeClick); // hook gone
});

test("upload --trigger: no input revealed -> NOT_FOUND, hook removed and Escape still sent", async () => {
  const w = page(`<main><button>Plus</button></main>`);
  const x = background(w);
  await x.tools.snap({});
  await expect(x.tools.upload({ trigger: "e1", files: [FILE] })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(x.calls).toContain("MAIN:fileCapturePage:disarm");
  expect(x.calls).toContain("ISOLATED:actPage:key");
  expect(w.__robberFileCap).toBeUndefined();
}, 10000);

test("snap --hidden keeps hidden file inputs listed across later action snapshots", async () => {
  const w = page(`<main><button>Plus</button><input type="file" style="display:none" aria-label="Doc"></main>`);
  const x = background(w);
  const s = await x.tools.snap({ full: true, hidden: true });
  const file = s.elements.find((e) => e.role === "file input");
  expect(file).toMatchObject({ hidden: true });
  const out = await x.tools.upload({ id: file.id, files: [FILE], snap: true });
  expect(out.elements.find((e) => e.id === file.id)).toMatchObject({ role: "file input", files: 1 });
});
