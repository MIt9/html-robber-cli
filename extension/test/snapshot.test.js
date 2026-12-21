// Run by `bun test`. snapshotPage runs injected into the page; here against a happy-dom window.
import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
const { snapshotPage, readPageGlobals } = require("../snapshot.js");

let wins = [];
afterEach(async () => { for (const w of wins) await w.happyDOM.close(); wins = []; });
async function page(html, url = "https://shop.test/login") {
  const w = new Window({ url });
  wins.push(w);
  w.document.write(html);
  await w.happyDOM.waitUntilComplete();
  return w;
}
const byName = (s, name) => s.elements.find((e) => e.name === name);

test("embedded JSON-LD and framework data can be returned from a page", async () => {
  const w = await page('<script type="application/ld+json">{"@type":"Product","name":"Shoe"}</script><script id="__NEXT_DATA__" type="application/json">{"props":{"sku":"S1"}}</script><script id="__NUXT__" type="application/json">{"data":[{"sku":"N1"}]}</script><script id="__APOLLO_STATE__" type="application/json">{"ROOT_QUERY":{"sku":"A1"}}</script><script>window.__INITIAL_STATE__ = {"user":{"name":"Ada"}};</script>');
  const listed = snapshotPage({ dataOnly: true }, w);
  expect(listed.embedded.map(({ name }) => name)).toEqual(["json-ld", "__NEXT_DATA__", "__NUXT__", "__APOLLO_STATE__", "__INITIAL_STATE__"]);
  expect(listed.embedded.every(({ bytes }) => bytes > 0)).toBe(true);
  expect(snapshotPage({ dataOnly: true, dataName: "__NEXT_DATA__" }, w).data).toEqual({ props: { sku: "S1" } });
  expect(snapshotPage({ dataOnly: true, dataName: "__NUXT__" }, w).data).toEqual({ data: [{ sku: "N1" }] });
  expect(snapshotPage({ dataOnly: true, dataName: "__APOLLO_STATE__" }, w).data).toEqual({ ROOT_QUERY: { sku: "A1" } });
  expect(snapshotPage({ dataOnly: true, dataName: "__INITIAL_STATE__" }, w).data).toEqual({ user: { name: "Ada" } });
});

test("oversized embedded blocks are listed without parsing and fail explicitly on read", async () => {
  const w = await page(`<script type="application/ld+json">${"{".repeat(1_000_001)}</script>`);
  const listed = snapshotPage({ dataOnly: true }, w);
  expect(listed.embedded).toEqual([{ name: "json-ld", bytes: null }]);
  expect(snapshotPage({ dataOnly: true, dataName: "json-ld" }, w).dataError).toContain("exceeds the 1000000 byte read limit");
});

test("unvalidated large typed JSON is marked in summaries and reports malformed reads", async () => {
  const source = `{"data":"${"x".repeat(65_537)}",}`;
  const w = await page(`<script id="__NUXT__" type="application/json">${source}</script>`);
  const listed = snapshotPage({ dataOnly: true }, w);
  expect(listed.embedded).toEqual([{ name: "__NUXT__", bytes: new TextEncoder().encode(source).length, unvalidated: true }]);
  expect(snapshotPage({}, w).embedded).toEqual([{ name: "__NUXT__", bytes: new TextEncoder().encode(source).length, unvalidated: true }]);
  expect(snapshotPage({ dataOnly: true, dataName: "__NUXT__" }, w)).toMatchObject({ parseError: true, dataError: "embedded data block __NUXT__ is not valid JSON" });
});

test("UTF-8 oversized unvalidated typed JSON reports an error without returning data", async () => {
  const source = `{"data":"${"漢".repeat(350_000)}"}`;
  expect(source.length).toBeLessThan(1_000_000);
  expect(new TextEncoder().encode(source).length).toBeGreaterThan(1_000_000);
  const w = await page(`<script id="__NUXT__" type="application/json">${source}</script>`);
  expect(snapshotPage({ dataOnly: true }, w).embedded).toEqual([{ name: "__NUXT__", bytes: null }]);
  const read = snapshotPage({ dataOnly: true, dataName: "__NUXT__" }, w);
  expect(read.dataError).toContain("exceeds the 1000000 byte read limit");
  expect(read).not.toHaveProperty("data");
});

test("serialized expansion over 1 MB is rejected while bytes remains the source size", async () => {
  const source = `[${"1e20,".repeat(60_000)}1e20]`;
  const sourceBytes = new TextEncoder().encode(source).length;
  expect(sourceBytes).toBeLessThan(1_000_000);
  expect(new TextEncoder().encode(JSON.stringify(JSON.parse(source))).length).toBeGreaterThan(1_000_000);
  const w = await page(`<script id="__NEXT_DATA__" type="application/json">${source}</script>`);
  expect(snapshotPage({ dataOnly: true }, w).embedded).toEqual([{ name: "__NEXT_DATA__", bytes: sourceBytes, unvalidated: true }]);
  const read = snapshotPage({ dataOnly: true, dataName: "__NEXT_DATA__" }, w);
  expect(read).toMatchObject({ name: "__NEXT_DATA__", bytes: sourceBytes });
  expect(read.dataError).toContain("serialized data exceeds the 1000000 byte read limit");
  expect(read).not.toHaveProperty("data");
});

test("embedded block listing is capped at 100 and marks truncation", async () => {
  const scripts = Array.from({ length: 101 }, (_, i) => `<script type="application/ld+json">{"n":${i}}</script>`).join("");
  const w = await page(scripts);
  const result = snapshotPage({ dataOnly: true }, w);
  expect(result.embedded).toHaveLength(100);
  expect(result.embeddedTruncated).toBe(true);
});

test("over-budget invalid inline Nuxt assignments are omitted so the global can be used", async () => {
  const source = `window.__NUXT__ = { "data": "${"x".repeat(65_537)}", }`;
  const w = await page(`<script>${source}</script>`);
  expect(snapshotPage({ dataOnly: true }, w).embedded).toEqual([]);
});

test("multiple JSON-LD blocks get distinct names and can be selected independently", async () => {
  const w = await page('<script type="application/ld+json">{"@type":"Product","name":"First"}</script><script type="application/ld+json">{"@type":"BreadcrumbList","name":"Second"}</script>');
  const s = snapshotPage({}, w);
  expect(s.embedded.map(({ name }) => name)).toEqual(["json-ld", "json-ld#2"]);
  expect(snapshotPage({ dataOnly: true, dataName: "json-ld#2" }, w).data).toEqual({ "@type": "BreadcrumbList", name: "Second" });
});

test("data-only reads leave the latest element refs and snapshot generation untouched", async () => {
  const w = await page('<button>Keep target</button><script type="application/ld+json">{"@type":"Thing","name":"Shoe"}</script>');
  const before = snapshotPage({}, w);
  const refs = w.__robberRefs;
  const nextId = w.__robberNextId;
  const snapGen = w.__robberSnapGen;
  const data = snapshotPage({ dataOnly: true, dataName: "json-ld" }, w);
  expect(data.data).toEqual({ "@type": "Thing", name: "Shoe" });
  expect(w.__robberRefs).toBe(refs);
  expect(w.__robberNextId).toBe(nextId);
  expect(w.__robberSnapGen).toBe(snapGen);
  expect(before.elements[0].id).toBe("e1");
});

test("already-installed window globals can be listed and read without executing site scripts", () => {
  let getterCalled = false;
  const win = { __NUXT__: { data: [{ sku: "N1" }] }, __APOLLO_STATE__: { ROOT_QUERY: { sku: "A1" } } };
  Object.defineProperty(win, "__INITIAL_STATE__", { get() { getterCalled = true; return { token: "must-not-read" }; } });
  const listed = readPageGlobals({}, win);
  expect([listed[0].name, listed[1].name]).toEqual(["__NUXT__", "__APOLLO_STATE__"]);
  expect(listed[0]).not.toHaveProperty("data");
  expect(Number.isSafeInteger(listed[0].bytes)).toBe(true);
  expect(readPageGlobals({ name: "__NUXT__" }, win).data).toEqual({ data: [{ sku: "N1" }] });
  expect(getterCalled).toBe(false);
});

test("global readers skip circular and over-limit objects", () => {
  const circular = {};
  circular.self = circular;
  const win = { __NUXT__: circular, __APOLLO_STATE__: { value: "x".repeat(1_000_001) } };
  const blocks = readPageGlobals({}, win);
  expect([blocks[0].name, blocks[1].name]).toEqual(["__NUXT__", "__APOLLO_STATE__"]);
});

test("global readers reject sparse arrays above the value limit", () => {
  const win = { __NUXT__: { sparse: Object.assign([], { length: 20_001 }) } };
  expect(readPageGlobals({ name: "__NUXT__" }, win).dataError).toContain("exceeds read limits");
});

test("global traversal budget is shared across globals and bounded per property", () => {
  const tooManyKeys = Object.fromEntries(Array.from({ length: 20_001 }, (_, i) => ["k" + i, i]));
  const win = { __NUXT__: Array(6_000), __APOLLO_STATE__: Array(6_000), __INITIAL_STATE__: tooManyKeys };
  const blocks = readPageGlobals({}, win);
  expect(blocks[0].name).toBe("__NUXT__");
  expect(blocks[1].dataError).toBeUndefined();
  expect(blocks[2].dataError).toContain("read limits");
});

test("global budget counts nested and shared sparse array slots", () => {
  const shared = Array(2);
  const win = { __NUXT__: Array(11_000).fill(shared) };
  expect(readPageGlobals({ name: "__NUXT__" }, win).dataError).toContain("exceeds read limits");
});

test("global readers report circular and oversized globals instead of missing them", () => {
  const circular = {}; circular.self = circular;
  const win = { __NUXT__: circular, __APOLLO_STATE__: { value: "x".repeat(1_000_001) } };
  expect(readPageGlobals({ name: "__NUXT__" }, win).dataError).toContain("circular");
  expect(readPageGlobals({ name: "__APOLLO_STATE__" }, win).dataError).toContain("read limits");
});

test("global readers preserve JSON semantics for undefined and function values", () => {
  const win = { __NUXT__: { omit: undefined, handler() {}, rows: [undefined, () => {}, 2] } };
  expect(readPageGlobals({ name: "__NUXT__" }, win).data).toEqual({ rows: [null, null, 2] });
});

test("global reader does not invoke Array.prototype.toJSON or inherited index setters", () => {
  const result = runInNewContext(`(() => {
    let toJSONCalled = false, setterCalled = false;
    Object.defineProperty(Array.prototype, "toJSON", { configurable: true, value() { toJSONCalled = true; return "changed"; } });
    Object.defineProperty(Array.prototype, "0", { configurable: true, set() { setterCalled = true; } });
    const win = { __NUXT__: { values: ["kept"] } };
    const read = (${readPageGlobals.toString()});
    const data = read({ name: "__NUXT__" }, win).data;
    return { data, toJSONCalled, setterCalled };
  })()`, { TextEncoder });
  expect(result.data.values[0]).toBe("kept");
  expect(result.toJSONCalled).toBe(false);
  expect(result.setterCalled).toBe(false);
});

test("malformed bounded DOM JSON is marked for global fallback", async () => {
  const w = await page(`<script id="__NUXT__" type="application/json">{\"data\":undefined}</script><script>window.__INITIAL_STATE__={user:undefined}</script>`);
  expect(snapshotPage({ dataOnly: true }, w).embedded).toEqual([{ name: "__NUXT__", bytes: 18, parseError: true }, { name: "__INITIAL_STATE__", bytes: 16, parseError: true }]);
});

test("inline assignment scan ignores comparisons, JSON.parse calls and executable Nuxt wrappers", async () => {
  const w = await page('<script>if(window.__INITIAL_STATE__==null){window.__INITIAL_STATE__={"fake":true}}</script><script>window.__INITIAL_STATE__=JSON.parse("{\\"fake\\":true}")</script><script>window.__NUXT__=(function(a){return {data:a}}([1]))</script>');
  const s = snapshotPage({}, w);
  expect(s.embedded).toEqual([]);
});

test("file counts appear only on file inputs", async () => {
  const w = await page('<main><label>Upload <input type="file"></label><button type="file">Continue</button></main>');
  const s = snapshotPage({}, w);
  expect(s.error).toBeUndefined();
  expect(byName(s, "Upload")?.files).toBe(0);
  const button = byName(s, "Continue");
  expect(button).toBeDefined();
  expect(button).not.toHaveProperty("files");
});

test("duplicate links do not exhaust the compact link budget", async () => {
  const repeated = '<a href="/same">Same</a>'.repeat(200);
  const w = await page(`<main>${repeated}<a href="/unique">Unique</a></main>`);
  const s = snapshotPage({}, w);
  expect(s.links.map((link) => link.href)).toContain("https://shop.test/unique");
});

test("API keys and card numbers in named fields never appear in the snapshot", async () => {
  const w = await page('<main><input name="api_key" value="my-api-value-946"><input name="cc_number" value="5555666677778888"></main>');
  const s = snapshotPage({}, w);
  const json = JSON.stringify(s);
  expect(json).not.toContain("my-api-value-946");
  expect(json).not.toContain("5555666677778888");
});

test("credit_card and creditCard field values never appear in snapshot JSON", async () => {
  const w = await page('<main><input name="credit_card" value="private-card-one"><input name="creditCard" value="private-card-two"></main>');
  const s = snapshotPage({ full: true }, w);
  const json = JSON.stringify(s);
  expect(json).not.toContain("private-card-one");
  expect(json).not.toContain("private-card-two");
});

test("prefixed sensitive field names never expose their values", async () => {
  const w = await page('<main><input name="my_api_key" value="private-api-prefixed"><input name="user_credit_card" value="private-card-prefixed"></main>');
  const s = snapshotPage({ full: true }, w);
  expect(s.error).toBeUndefined();
  const json = JSON.stringify(s);
  expect(json).not.toContain("private-api-prefixed");
  expect(json).not.toContain("private-card-prefixed");
});

test("composed key, session, CSRF, auth and PAN names do not expose field values", async () => {
  const w = await page(`<main>
    <input name="stripe_key" value="private-stripe-value">
    <input name="user_session_id" value="private-session-value">
    <input name="csrf_field" value="private-csrf-value">
    <input name="auth_code" value="private-auth-value">
    <input name="card_pan" value="private-pan-value">
  </main>`);
  const s = snapshotPage({ full: true }, w);
  expect(s.error).toBeUndefined();
  const json = JSON.stringify(s);
  for (const value of ["private-stripe-value", "private-session-value", "private-csrf-value", "private-auth-value", "private-pan-value"]) {
    expect(json).not.toContain(value);
  }
});

test("invalid iframe and form URLs never expose secret query values", async () => {
  const w = await page('<main><iframe src="http://[invalid/?token=private-iframe-token"></iframe><form action="http://[invalid/?token=private-form-token"><input name="user"></form></main>');
  const s = snapshotPage({ full: true }, w);
  expect(s.error).toBeUndefined();
  const json = JSON.stringify(s);
  expect(json).not.toContain("private-iframe-token");
  expect(json).not.toContain("private-form-token");
});

test("wrapping label preserves text that overlaps textarea value", async () => {
  const w = await page('<label>highlight <textarea>hi</textarea></label>');
  const s = snapshotPage({}, w);
  const textarea = s.elements.find((element) => element.role === "textbox");
  expect(textarea?.name).toBe("highlight");
});

test("title, url, main text truncated to ~2k unless full", async () => {
  const w = await page(`<title>Shop</title><nav>Menu</nav><main><h1>Welcome</h1><p>${"word ".repeat(1000)}</p></main>`);
  const s = snapshotPage({}, w);
  expect(s.title).toBe("Shop");
  expect(s.url).toBe("https://shop.test/login");
  expect(s.text.startsWith("Welcome")).toBe(true); // <main> preferred over the whole body
  expect(s.text.length).toBeLessThanOrEqual(2001);
  expect(s.textLength).toBeGreaterThan(4000);
  expect(s.truncated).toBe(true);
  const f = snapshotPage({ full: true }, w);
  expect(f.text.length).toBe(f.textLength);
  expect(f.truncated).toBeUndefined();
});

test("interactive elements: id, role, accessible name, type, value, disabled; hidden ones skipped", async () => {
  const w = await page(`
    <button>Sign in</button>
    <button style="display:none">Ghost</button>
    <label for="em">Email</label><input id="em" type="email" value="a@b.c">
    <label>Remember <input type="checkbox" name="r" checked></label>
    <input aria-label="Search" type="search" disabled>
    <span id="lbl">Country</span><select aria-labelledby="lbl"><option>UA</option><option selected>PL</option></select>
    <textarea placeholder="Comment">hi</textarea>
    <div role="button" aria-disabled="true">Fake</div>
    <input type="submit" value="Go">
    <label>Lang <select><option>EN</option><option>UK</option></select></label>`);
  const s = snapshotPage({}, w);
  expect(s.elements.map((e) => e.id)).toEqual(s.elements.map((_, i) => `e${i + 1}`));
  expect(byName(s, "Ghost")).toBeUndefined();
  expect(byName(s, "Sign in")).toMatchObject({ role: "button" });
  expect(byName(s, "Email")).toMatchObject({ role: "textbox", type: "email", value: "a@b.c" });
  expect(byName(s, "Remember")).toMatchObject({ role: "checkbox", checked: true });
  expect(byName(s, "Search")).toMatchObject({ role: "searchbox", disabled: true });
  expect(byName(s, "Country")).toMatchObject({ role: "combobox", value: "PL" });
  expect(byName(s, "Comment")).toMatchObject({ role: "textbox", value: "hi" });
  expect(byName(s, "Fake")).toMatchObject({ role: "button", disabled: true });
  expect(byName(s, "Go")).toMatchObject({ role: "button", type: "submit" });
  expect(byName(s, "Lang")).toMatchObject({ role: "combobox", value: "EN" }); // the wrapping label's text without the options
});

test("password, card and hidden values never returned", async () => {
  const w = await page(`<form action="/login" method="post">
    <input name="user" value="bob"><input type="password" name="pw" value="hunter2"><input type="password" name="pw2">
    <input name="cc" autocomplete="cc-number" value="4111111111111111">
    <input type="hidden" name="csrf" value="SECRETTOKEN"></form>`);
  const s = snapshotPage({}, w);
  const json = JSON.stringify(s);
  for (const secret of ["hunter2", "4111111111111111", "SECRETTOKEN"]) expect(json).not.toContain(secret);
  expect(s.elements.find((e) => e.type === "password" && e.value === "***")).toBeTruthy();
  expect(s.elements.find((e) => e.type === "password" && e.value === "")).toBeTruthy(); // empty stays empty
  expect(s.forms).toEqual([{ id: "f1", action: "https://shop.test/login", method: "post", fields: expect.any(Array), hidden: ["csrf"] }]);
  expect(s.forms[0].fields).toHaveLength(4);
});

test("secret textarea default text is never exposed in snapshot text", async () => {
  const w = await page(`<main>Welcome <textarea name="secret" aria-label="Secret">textarea-sensitive-value</textarea> end</main>`);
  const s = snapshotPage({ full: true }, w);
  expect(byName(s, "Secret").value).toBe("***");
  expect(JSON.stringify(s)).not.toContain("textarea-sensitive-value");
  expect(s.text).toContain("Welcome");
  expect(s.text).toContain("end");
});

test("table cells remain separated in main text when a secret field is present", async () => {
  const w = await page('<main><input type="password" value="private-password"><table><tr><td>First</td><td>Second</td></tr></table></main>');
  const s = snapshotPage({ full: true }, w);
  expect(s.error).toBeUndefined();
  expect(s.text).toMatch(/First\s+Second/);
  expect(JSON.stringify(s)).not.toContain("private-password");
});

test("secret textarea text is not exposed through accessible names", async () => {
  const w = await page(`<main>
    <label id="label">Label <textarea name="secret">private-textarea-content</textarea></label>
    <button aria-labelledby="label">Action</button>
    <button>Nested <textarea name="token">private-nested-content</textarea></button>
  </main>`);
  const s = snapshotPage({ full: true }, w);
  expect(s.error).toBeUndefined();
  expect(JSON.stringify(s)).not.toContain("private-textarea-content");
  expect(JSON.stringify(s)).not.toContain("private-nested-content");
});

test("secret contenteditable text is not exposed in main text or accessible names", async () => {
  const w = await page(`<main><div id="otp" contenteditable="true">private-contenteditable-otp</div><div name="token" id="token" contenteditable="true">private-contenteditable-token</div><button aria-labelledby="otp token">Confirm</button></main>`);
  const s = snapshotPage({ full: true }, w);
  expect(s.error).toBeUndefined();
  expect(JSON.stringify(s)).not.toContain("private-contenteditable-otp");
  expect(JSON.stringify(s)).not.toContain("private-contenteditable-token");
});

test("secret ARIA textbox text is not exposed in main text or accessible names", async () => {
  const w = await page(`<main><div role="textbox" id="otp">private-aria-otp</div><button aria-labelledby="otp">Confirm</button></main>`);
  const s = snapshotPage({ full: true }, w);
  expect(s.error).toBeUndefined();
  expect(JSON.stringify(s)).not.toContain("private-aria-otp");
});

test("secret button text is not exposed when it is the only secret control", async () => {
  const w = await page(`<main><p>Welcome</p><button id="token">private-button-token</button></main>`);
  const s = snapshotPage({ full: true }, w);
  expect(s.error).toBeUndefined();
  expect(s.text).toContain("Welcome");
  expect(JSON.stringify(s)).not.toContain("private-button-token");
});

test("secret submit input value does not appear in accessible name or locator", async () => {
  const w = await page(`<input type="submit" name="token" value="private-submit-value">`);
  const s = snapshotPage({ full: true }, w);
  expect(s.error).toBeUndefined();
  expect(JSON.stringify(s)).not.toContain("private-submit-value");
});

test("aria-labelledby targeting an option inside a secret select does not expose its text", async () => {
  const w = await page(`<select name="secret"><option id="secret-option">private-option-value</option></select><button aria-labelledby="secret-option">Action</button>`);
  const s = snapshotPage({ full: true }, w);
  expect(s.error).toBeUndefined();
  expect(JSON.stringify(s)).not.toContain("private-option-value");
});

test("redacting textarea preserves adjacent inline text boundaries", async () => {
  const w = await page(`<main><span>Before</span><textarea name="secret">private-content</textarea><span>After</span></main>`);
  const s = snapshotPage({ full: true }, w);
  expect(s.text).toContain("Before");
  expect(s.text).toContain("After");
  expect(s.text).not.toContain("private-content");
  expect(s.text).not.toContain("BeforeAfter");
});

test("redacting textarea preserves boundaries between surrounding blocks", async () => {
  const w = await page(`<main><p>First</p><p>Before</p><textarea name="secret">private-content</textarea><p>After</p><p>Last</p></main>`);
  const s = snapshotPage({ full: true }, w);
  expect(s.text).toMatch(/First\s+Before\s+After\s+Last/);
  expect(JSON.stringify(s)).not.toContain("private-content");
});

test("main text includes a visible descendant of a visibility-hidden ancestor when redacting", async () => {
  const w = await page(`<main><div style="visibility:hidden">Hidden<span style="visibility:visible">Restored</span></div><textarea name="secret">private-content</textarea></main>`);
  const s = snapshotPage({ full: true }, w);
  expect(s.text).toContain("Restored");
  expect(s.text).not.toContain("Hidden");
  expect(JSON.stringify(s)).not.toContain("private-content");
});

test("main text preserves CSS text-transform while redacting", async () => {
  const w = await page(`<main><span style="text-transform:uppercase">Important</span><textarea name="secret">private-content</textarea></main>`);
  const s = snapshotPage({ full: true }, w);
  expect(s.text).toContain("IMPORTANT");
  expect(JSON.stringify(s)).not.toContain("private-content");
});

test("capitalize respects word boundaries across inline nodes while redacting", async () => {
  const w = await page(`<main><span style="text-transform:capitalize">hel<span>lo</span></span><textarea name="secret">private-content</textarea></main>`);
  const s = snapshotPage({ full: true }, w);
  expect(s.text).toBe("Hello");
  expect(JSON.stringify(s)).not.toContain("private-content");
});

test("capitalize preserves word boundaries across an empty text node while redacting", async () => {
  const w = await page(`<main><span style="text-transform:capitalize">hel<span>lo</span></span><textarea name="secret">private-content</textarea></main>`);
  const outer = w.document.querySelector("main > span");
  outer.insertBefore(w.document.createTextNode(""), outer.querySelector("span"));
  const s = snapshotPage({ full: true }, w);
  expect(s.text).toBe("Hello");
  expect(JSON.stringify(s)).not.toContain("private-content");
});

test("contenteditable attribute values are case-insensitive", async () => {
  const w = await page('<main><div contenteditable="TRUE" aria-label="Editor">Draft</div></main>');
  const s = snapshotPage({}, w);
  expect(byName(s, "Editor")).toMatchObject({ role: "textbox" });
});

test("links: deduped by href, absolute, with ids; javascript: links are elements", async () => {
  const w = await page(`<a href="/a">A</a><a href="/a">A again</a><a href="https://x.test/">X</a><a href="javascript:void 0">Menu</a>`);
  const s = snapshotPage({}, w);
  expect(s.links).toEqual([
    { id: expect.stringMatching(/^e\d+$/), text: "A", href: "https://shop.test/a", locators: ['role=link[name="A"]', "body > a:nth-of-type(1)"] },
    { id: expect.any(String), text: "X", href: "https://x.test/", locators: ['role=link[name="X"]', "body > a:nth-of-type(3)"] },
  ]);
  expect(byName(s, "Menu")).toMatchObject({ role: "link" });
});

test("locator priority: unique role+name, then data-testid, then id, then CSS path", async () => {
  const w = await page(`<button>Buy</button>
    <button data-testid="del">Delete</button><button>Delete</button>
    <button id="x1">Close</button><button>Close</button>
    <div><span><button>Close</button></span></div>`);
  const s = snapshotPage({}, w);
  expect(byName(s, "Buy").locators).toEqual(['role=button[name="Buy"]', "body > button:nth-of-type(1)"]);
  const dels = s.elements.filter((e) => e.name === "Delete").map((e) => e.locators[0]);
  expect(dels[0]).toBe('[data-testid="del"]');
  expect(s.elements.find((e) => e.name === "Delete").locators).toEqual(['[data-testid="del"]', "body > button:nth-of-type(2)"]); // best first, CSS path last
  const closes = s.elements.filter((e) => e.name === "Close").map((e) => e.locators[0]);
  expect(closes[0]).toBe("#x1");
  expect(closes[2]).toBe("body > div > span > button");
  // the CSS path really points at that element
  expect(w.document.querySelector(closes[2]).textContent).toBe("Close");
});

test("role locator is not offered when a duplicate lies beyond the collection limit", async () => {
  const w = await page(`<button id="first">Repeated</button>${Array.from({ length: 799 }, (_, i) => `<button>Other ${i}</button>`).join("")}<button>Repeated</button>`);
  const s = snapshotPage({}, w);
  expect(byName(s, "Repeated").locators).not.toContain('role=button[name="Repeated"]');
  expect(byName(s, "Repeated").locators[0]).toBe("#first");
});

test("link-heavy pages retain a unique button role locator", async () => {
  const links = Array.from({ length: 201 }, (_, i) => `<a href="/item-${i}">Item ${i}</a>`).join("");
  const w = await page(`<main>${links}<button>Checkout</button></main>`);
  const s = snapshotPage({}, w);
  expect(s.omitted.links).toBeGreaterThan(0);
  expect(byName(s, "Checkout").locators).toContain('role=button[name="Checkout"]');
});

test("button role locator is withheld when a matching button is skipped", async () => {
  const buttons = Array.from({ length: 600 }, (_, i) => `<button>Other ${i}</button>`).join("");
  const w = await page(`<main><button id="first">Checkout</button>${buttons}<button>Checkout</button></main>`);
  const s = snapshotPage({}, w);
  expect(s.omitted.elements).toBeGreaterThan(0);
  expect(byName(s, "Checkout").locators).not.toContain('role=button[name="Checkout"]');
});

test("link role locator is withheld when a matching non-navigation link is skipped", async () => {
  const buttons = Array.from({ length: 600 }, (_, i) => `<button>Other ${i}</button>`).join("");
  const w = await page(`<main><a href="/checkout">Checkout</a>${buttons}<span role="link">Checkout</span></main>`);
  const s = snapshotPage({}, w);
  expect(s.omitted.elements).toBeGreaterThan(0);
  expect(s.links.find((link) => link.text === "Checkout").locators).not.toContain('role=link[name="Checkout"]');
});

test("many links do not hide a later interactive button", async () => {
  const w = await page(`${Array.from({ length: 800 }, (_, i) => `<a href="/p${i}">Link ${i}</a>`).join("")}<button>Checkout</button>`);
  const s = snapshotPage({}, w);
  expect(byName(s, "Checkout")).toMatchObject({ role: "button" });
});

test("many non-navigable links do not hide a later ordinary link", async () => {
  const w = await page(`${Array.from({ length: 200 }, (_, i) => `<a href="javascript:void(0)">Menu ${i}</a>`).join("")}<a href="/checkout">Checkout</a>`);
  const s = snapshotPage({}, w);
  expect(s.links.find((link) => link.text === "Checkout")?.href).toBe("https://shop.test/checkout");
});

test("relative SVG links in a same-origin iframe use that document's base URL", async () => {
  const w = await page(`<iframe srcdoc='<base href="https://shop.test/frame/"><svg><a href="next">Next</a></svg>'></iframe>`);
  const s = snapshotPage({}, w);
  expect(s.links.find((link) => link.text === "Next")?.href).toBe("https://shop.test/frame/next");
});

test("open shadow DOM and same-origin iframes included; cross-origin iframe, canvas, closed shadow are markers", async () => {
  const w = await page(`<div id="host"></div><iframe id="same" srcdoc="<button>Inside frame</button>"></iframe>
    <iframe src="https://other.test/embed"></iframe><canvas width="300" height="150"></canvas><my-widget></my-widget>`);
  w.document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = "<button>In shadow</button>";
  const closed = w.document.querySelector("my-widget");
  const root = closed.attachShadow({ mode: "closed" });
  const s = snapshotPage({}, w, { dom: { openOrClosedShadowRoot: (el) => (el === closed ? root : el.shadowRoot) } });
  expect(byName(s, "In shadow").locators[0]).toBe('role=button[name="In shadow"]');
  expect(byName(s, "Inside frame")).toBeTruthy();
  expect(s.unsupported).toEqual([
    { kind: "cross-origin iframe", src: "https://other.test/embed" },
    { kind: "canvas", size: "300x150" },
    { kind: "closed shadow root", locator: "body > my-widget" },
  ]);
});

test("page keeps id -> node map of the latest snapshot only", async () => {
  const w = await page(`<button>One</button><button>Two</button>`);
  snapshotPage({}, w);
  const s = snapshotPage({}, w);
  const refs = w.__robberRefs;
  expect(refs.size).toBe(s.elements.length);
  expect(refs.get(byName(s, "Two").id).textContent).toBe("Two");
});

test("self-contained: works when rebuilt from its source, as executeScript does", async () => {
  const w = await page(`<button>One</button>`);
  const injected = new Function(`return ${snapshotPage.toString()}`)();
  expect(injected({}, w, undefined).elements[0]).toMatchObject({ id: "e1", name: "One" });
});

// ---- review findings ----
test("control characters and bidi overrides are stripped from every string", async () => {
  const w = await page(`<title>a\x1b]52;c;cHdu\x07b</title><main>t\x1b[31mred\u202Eevil</main>
    <form method="po\x1bst" action="/x"><input type="hidden" name="n\x1b[2J"><input value="v\x1b[2J\x9b"><button type="\x1b[5m">b</button></form>
    <iframe src="https://o.test/\x1b[2J"></iframe>`);
  const json = JSON.stringify(snapshotPage({}, w));
  expect(json).not.toMatch(/\\u001b|\\u0007|\\u009b|\u202E/);
});

test("secret values: card/password autocomplete tokens, password-ish names, file inputs", async () => {
  const cases = [
    `<input autocomplete="billing cc-number" value="S1">`, `<input autocomplete="shipping cc-csc" value="S2">`,
    `<input autocomplete="section-x cc-exp" value="S3">`, `<input type="text" id="pass" name="pass" autocomplete="current-password" value="S4">`,
    `<input autocomplete="new-password" value="S5">`, `<input name="otp" value="S6">`, `<input name="user_pin" value="S7">`,
    `<input name="cvv2" value="S8">`, `<input name="csc" value="S9">`, `<input name="security_code" value="S10">`,
    `<input name="ssn" value="S11">`, `<input name="otpCode" value="S12">`, `<input name="pwd" value="S13">`,
  ];
  const w = await page(cases.join("") + `<input type="file" aria-label="Upload"><input name="spinner" aria-label="Spin" value="visible">`);
  const s = snapshotPage({}, w);
  const json = JSON.stringify(s);
  for (let i = 1; i <= 13; i++) expect(json, `S${i}`).not.toMatch(new RegExp(`"S${i}"`));
  expect(s.elements.filter((e) => e.value === "***")).toHaveLength(13);
  expect(byName(s, "Upload").value).toBeUndefined(); // no C:\fakepath\<name>
  expect(byName(s, "Upload").files).toBe(0);
  expect(byName(s, "Spin").value).toBe("visible"); // "pin" inside a word is not a secret
});

test("urls: secret query/fragment values masked, keys kept, everywhere a url is returned", async () => {
  const w = await page(`<a href="/cb?code=abc123&lang=en">cb</a><a href="/r#access_token=tok123&state=s1">frag</a>
    <a href="/j?x=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl">jwt</a><a href="https://u:pw123@x.test/">ui</a>
    <form action="/act?session=sess123"></form><iframe src="https://pay.test/e?key=key123"></iframe>`, "https://shop.test/p?token=pagetok#id_token=idt");
  const s = snapshotPage({}, w);
  const json = JSON.stringify(s);
  for (const v of ["abc123", "tok123", "s1", "eyJhbGciOiJIUzI1NiJ9", "pw123", "sess123", "key123", "pagetok", "idt"]) expect(json, v).not.toContain(v);
  expect(s.links[0].href).toBe("https://shop.test/cb?code=***&lang=en");
  expect(s.url).toBe("https://shop.test/p?token=***#id_token=***");
});

test("form named-property clobbering does not break or fool the snapshot", async () => {
  const w = await page(`<form action="/real" method="post"><input name="q" aria-label="Q"><input type="hidden" name="action"></form><button>x</button>`);
  const form = w.document.querySelector("form"), input = form.querySelector("input");
  // what <input name="action|method|elements|tagName|..."> does to a real form ([LegacyOverrideBuiltIns]). getAttribute and
  // hasAttribute are left out only because happy-dom's own internals call them; the source check below covers them.
  const keys = ["action", "method", "elements", "tagName", "localName", "children", "shadowRoot", "matches", "querySelectorAll", "id", "hidden", "textContent", "parentNode", "nodeType"];
  for (const k of keys) Object.defineProperty(form, k, { value: input, configurable: true });
  const s = snapshotPage({}, w);
  for (const k of keys) delete form[k]; // happy-dom's teardown needs them
  expect(s.error).toBeUndefined();
  expect(s.forms[0]).toMatchObject({ action: "https://shop.test/real", method: "post", fields: [byName(s, "Q").id], hidden: ["action"] });
  expect(byName(s, "x")).toBeTruthy();
  // no direct property access for names a page can clobber on <form>/document: everything goes through prototype natives
  expect(snapshotPage.toString()).not.toMatch(/\.(getAttribute|hasAttribute|tagName|localName|children|shadowRoot|matches|querySelector(All)?|closest|textContent|parentNode|parentElement|nodeType|action|method|elements|title|URL|documentElement|body)\b(?!')/);
});

test("shadow-root top-level siblings get distinct CSS paths", async () => {
  const w = await page(`<div id="h"></div>`);
  w.document.getElementById("h").attachShadow({ mode: "open" }).innerHTML = "<span><button>A</button></span><span><button>A</button></span>";
  const paths = snapshotPage({}, w).elements.map((e) => e.locators.at(-1));
  expect(new Set(paths).size).toBe(2);
});

test("huge names are capped; no role locator for them; collection stops past the caps", async () => {
  const w = await page(`<div role="button">${"x ".repeat(5000)}</div>` + "<button>b</button>".repeat(2000));
  const s = snapshotPage({}, w);
  expect(s.elements[0].name.length).toBeLessThanOrEqual(80);
  expect(s.elements[0].locators.every((l) => l.length < 100)).toBe(true);
  expect(s.elements.length).toBe(300);
  expect(s.omitted.elements).toBeGreaterThan(0);
  expect(snapshotPage({ full: true }, w).elements.length).toBe(2001);
});

test("very deep DOM: no stack overflow", async () => {
  const w = await page("<div>".repeat(20000) + "<button>z</button>");
  Object.defineProperty(w.document.body, "innerText", { value: "z" }); // happy-dom's innerText is O(depth^2); Chrome's is not
  const result = snapshotPage({}, w);
  // happy-dom recursively destroys descendants when the window closes.
  const nodes = [];
  for (let node = w.document.body.firstElementChild; node; node = node.firstElementChild) nodes.push(node);
  for (const node of nodes.reverse()) node.remove();
  expect(result.error).toBeUndefined();
  expect(byName(result, "z")).toBeTruthy();
}, 30_000);

test("disabled via <fieldset disabled>; SVG links and foreignObject controls", async () => {
  const w = await page(`<fieldset disabled><button>Off</button></fieldset>
    <svg><a href="/svg-link"><text>Map</text></a><foreignObject><button>FO</button></foreignObject><circle r="1"/></svg>`);
  const s = snapshotPage({}, w);
  expect(byName(s, "Off").disabled).toBe(true);
  expect(byName(s, "FO")).toBeTruthy();
  expect(s.links.find((l) => l.href === "https://shop.test/svg-link")).toMatchObject({ text: "Map" });
});

test("a failure inside the page comes back as {error}, not a throw", async () => {
  const r = snapshotPage({}, {}); // a window without a DOM: everything throws
  expect(r.error).toBeString();
});

// Real pages saved with curl (tests/fixtures; tracking/CSRF values replaced by FIXTURE*).
const fixture = async (name, url) => {
  const w = new Window({ url, settings: { disableJavaScriptEvaluation: true, disableIframePageLoading: true, disableCSSFileLoading: true, disableJavaScriptFileLoading: true } });
  wins.push(w);
  w.document.write(readFileSync(join(import.meta.dir, "../../tests/fixtures", name), "utf8"));
  await w.happyDOM.waitUntilComplete();
  return w;
};
test("fixture: Wikipedia article (static, many links)", async () => {
  const s = snapshotPage({}, await fixture("wikipedia.html", "https://en.wikipedia.org/wiki/Web_scraping"));
  expect(s.title).toContain("Web scraping");
  expect(s.truncated).toBe(true);
  expect(s.links.length).toBe(100);
  expect(s.elements.some((e) => e.role === "searchbox" || /search/i.test(e.name))).toBe(true);
  expect(JSON.stringify(s).length).toBeLessThan(0.15 * 244_728);
});
test("fixture: httpbin form (labels, radios, checkboxes, textarea)", async () => {
  const s = snapshotPage({}, await fixture("httpbin-form.html", "https://httpbin.org/forms/post"));
  expect(s.forms).toHaveLength(1);
  expect(s.forms[0]).toMatchObject({ action: "https://httpbin.org/post", method: "post" });
  expect(byName(s, "Customer name:")).toMatchObject({ role: "textbox" });
  expect(byName(s, "Telephone:")).toMatchObject({ type: "tel" });
  expect(s.elements.filter((e) => e.role === "radio").map((e) => e.name)).toEqual(["Small", "Medium", "Large"]);
});
test("fixture: GitHub login (custom elements, hidden tokens, password)", async () => {
  const s = snapshotPage({}, await fixture("github-login.html", "https://github.com/login"));
  const json = JSON.stringify(s);
  expect(json).not.toContain("FIXTURE_CSRF_TOKEN");
  expect(json).not.toContain("FIXTURE_TIMESTAMP_SECRET");
  const login = s.forms.find((f) => f.action.endsWith("/session"));
  expect(login.hidden).toContain("authenticity_token");
  expect(s.elements.find((e) => e.type === "password")).toBeTruthy();
});

test("elements inside dialogs and fixed high z-index boxes are marked overlay; fixed site header is not; nothing is dropped", async () => {
  const w = await page(`<header style="position:fixed;z-index:999"><a href="/home">Home</a></header><main><button>Buy</button></main>
    <div role="dialog"><button>Close dialog</button></div>
    <div style="position:fixed;z-index:100"><button>Accept cookies</button></div>
    <div style="position:fixed"><button>No z-index</button></div>`);
  const s = snapshotPage({}, w);
  const ov = (n) => s.elements.find((e) => e.name === n)?.overlay;
  expect(ov("Close dialog")).toBe(true);
  expect(ov("Accept cookies")).toBe(true);
  expect(ov("Buy")).toBeUndefined();
  expect(ov("No z-index")).toBeUndefined();
  expect(s.links[0].overlay).toBeUndefined();
});

// ---- hidden file inputs (snap --hidden) ----
const HIDDEN_FILE_PAGE = `<main><button>Add files and more</button><label>Photo <input type="file" id="vis"></label>
<input type="file" id="gone" style="display:none" accept="image/*" multiple>
<div style="display:none"><input type="file" id="attr" aria-label="Resume"></div>
<input type="file" id="off" aria-label="Offscreen" style="position:absolute;left:-9999px"></main>`;
const stubRect = (w, id, rect) => { w.document.getElementById(id).getBoundingClientRect = () => ({ width: 10, height: 10, left: 0, top: 0, right: 10, bottom: 10, ...rect }); };

test("hidden file inputs are not listed by default", async () => {
  const w = await page(HIDDEN_FILE_PAGE);
  const s = snapshotPage({ full: true }, w);
  expect(s.elements.filter((e) => e.type === "file").map((e) => e.name)).toEqual(["Photo", "Offscreen"]);
  expect(s.elements.some((e) => e.role === "file input")).toBe(false);
});

test("--hidden lists display:none (own or ancestor) and off-screen file inputs as role 'file input' with their traits", async () => {
  const w = await page(HIDDEN_FILE_PAGE);
  stubRect(w, "vis", {}); stubRect(w, "gone", {}); stubRect(w, "attr", {}); stubRect(w, "off", { left: -9999, right: -9989 });
  const files = snapshotPage({ full: true, hidden: true }, w).elements.filter((e) => e.role === "file input");
  expect(files.map(({ id, locators, ...e }) => e)).toEqual([
    { role: "file input", name: "Photo", type: "file", files: 0 },
    { role: "file input", name: "file input", type: "file", files: 0, hidden: true, accept: "image/*", multiple: true },
    { role: "file input", name: "Resume", type: "file", files: 0, hidden: true },
    { role: "file input", name: "Offscreen", type: "file", files: 0, offscreen: true },
  ]);
  expect(files.every((e) => e.locators.length > 0 && !e.locators.some((l) => l.startsWith("role=file input")))).toBe(true);
});

test("--hidden finds file inputs inside open shadow roots and keeps ids usable by actPage upload", async () => {
  const w = await page(`<main><div id="host"></div></main>`);
  const root = w.document.getElementById("host").attachShadow({ mode: "open" });
  root.innerHTML = `<input type="file" style="display:none" aria-label="Deep">`;
  const s = snapshotPage({ full: true, hidden: true }, w);
  const deep = s.elements.find((e) => e.name === "Deep");
  expect(deep).toMatchObject({ role: "file input", hidden: true });
  expect(deep.locators.at(-1)).toContain(" >> ");
  const { actPage } = require("../actions.js");
  const b64 = Buffer.from("hi").toString("base64");
  expect(actPage({ action: "upload", id: deep.id, files: [{ name: "a.txt", type: "text/plain", b64 }] }, w)).toMatchObject({ ok: true });
  expect(root.querySelector("input").files.length).toBe(1);
});
