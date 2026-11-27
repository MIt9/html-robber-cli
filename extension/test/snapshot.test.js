// Run by `bun test`. snapshotPage runs injected into the page; here against a happy-dom window.
import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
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
  expect(s.links).toEqual([{ id: expect.stringMatching(/^e\d+$/), text: "A", href: "https://shop.test/a" }, { id: expect.any(String), text: "X", href: "https://x.test/" }]);
  expect(byName(s, "Menu")).toMatchObject({ role: "link" });
});

test("locator priority: unique role+name, then data-testid, then id, then CSS path", async () => {
  const w = await page(`<button>Buy</button>
    <button data-testid="del">Delete</button><button>Delete</button>
    <button id="x1">Close</button><button>Close</button>
    <div><span><button>Close</button></span></div>`);
  const s = snapshotPage({}, w);
  expect(byName(s, "Buy").locator).toBe('role=button[name="Buy"]');
  const dels = s.elements.filter((e) => e.name === "Delete").map((e) => e.locator);
  expect(dels[0]).toBe('[data-testid="del"]');
  const closes = s.elements.filter((e) => e.name === "Close").map((e) => e.locator);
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
  expect(byName(s, "In shadow").locator).toBe('role=button[name="In shadow"]');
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
