// Run by `bun test`. snapshotPage runs injected into the page; here against a happy-dom window.
import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const { snapshotPage } = require("../snapshot.js");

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
