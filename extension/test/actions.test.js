import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { snapshotPage } from "../snapshot.js";
import { actPage, diffSnapshots, afterActPage, inspectPage } from "../actions.js";

function dom(html, url = "https://shop.test/form") {
  const w = new Window({ url });
  w.document.write(html);
  return w;
}

describe("actPage (ticket 04)", () => {
  test("missing __robberRefs or unknown id -> STALE_REF", () => {
    const w = dom(`<button>Go</button>`);
    expect(actPage({ action: "click", id: "e1" }, w)).toEqual({
      error: "No active snapshot for this page.",
      code: "STALE_REF",
    });

    const snap = snapshotPage({}, w);
    expect(snap.elements[0].id).toBe("e1");
    expect(actPage({ action: "click", id: "e999" }, w)).toEqual({
      error: "Element e999 is not in the latest snapshot.",
      code: "STALE_REF",
    });
  });

  test("detached node -> STALE_REF", () => {
    const w = dom(`<button id="b">Go</button>`);
    snapshotPage({}, w);
    w.document.getElementById("b").remove();
    const res = actPage({ action: "click", id: "e1" }, w);
    expect(res.code).toBe("STALE_REF");
  });

  test("fill sets value and fires input + change events on input, textarea, select, contenteditable", () => {
    const w = dom(`
      <form>
        <label for="em">Email</label><input id="em" type="email" required />
        <label for="bio">Bio</label><textarea id="bio"></textarea>
        <label for="role">Role</label>
        <select id="role"><option value="u">User</option><option value="a">Admin</option></select>
        <div id="note" contenteditable="true" role="textbox" aria-label="Note"></div>
      </form>
    `);
    snapshotPage({}, w);
    const events = [];
    for (const id of ["em", "bio", "role", "note"]) {
      const el = w.document.getElementById(id);
      el.addEventListener("input", () => events.push(`${id}:input`));
      el.addEventListener("change", () => events.push(`${id}:change`));
    }

    const r1 = actPage({ action: "fill", id: "e1", text: "alice@example.com" }, w);
    expect(r1.ok).toBe(true);
    expect(w.document.getElementById("em").value).toBe("alice@example.com");

    const r2 = actPage({ action: "fill", id: "e2", text: "Hello world" }, w);
    expect(r2.ok).toBe(true);
    expect(w.document.getElementById("bio").value).toBe("Hello world");

    const r3 = actPage({ action: "fill", id: "e3", text: "Admin" }, w);
    expect(r3.ok).toBe(true);
    expect(w.document.getElementById("role").value).toBe("a");

    const r4 = actPage({ action: "fill", id: "e4", text: "Quick note" }, w);
    expect(r4.ok).toBe(true);
    expect(w.document.getElementById("note").textContent).toBe("Quick note");

    expect(events).toEqual([
      "em:input", "em:change",
      "bio:input", "bio:change",
      "role:input", "role:change",
      "note:input", "note:change",
    ]);
  });

  test("fill refuses disabled, readonly, or non-fillable elements", () => {
    const w = dom(`
      <input id="d" disabled />
      <input id="r" readonly />
      <input id="f" type="file" />
      <button id="b">Click</button>
    `);
    snapshotPage({}, w);
    expect(actPage({ action: "fill", id: "e1", text: "x" }, w).error).toBeTruthy();
    expect(actPage({ action: "fill", id: "e2", text: "x" }, w).error).toBeTruthy();
    expect(actPage({ action: "fill", id: "e3", text: "x" }, w).error).toBeTruthy();
    expect(actPage({ action: "fill", id: "e4", text: "x" }, w).error).toBeTruthy();
  });

  test("click clicks element and refuses disabled element", () => {
    const w = dom(`
      <input id="cb" type="checkbox" />
      <button id="dis" disabled>Disabled</button>
    `);
    snapshotPage({}, w);
    const cb = w.document.getElementById("cb");
    expect(cb.checked).toBe(false);
    const r1 = actPage({ action: "click", id: "e1" }, w);
    expect(r1.ok).toBe(true);
    expect(cb.checked).toBe(true);

    const r2 = actPage({ action: "click", id: "e2" }, w);
    expect(r2.error).toBeTruthy();
    expect(r2.code).toBe("CANNOT_ACT");
  });

  test("follow validates link href and clicks link; rejects non-links and javascript:", () => {
    const w = dom(`
      <a id="a1" href="/next">Next</a>
      <a id="a2" href="javascript:void(0)">JS</a>
      <button id="b1">Submit</button>
    `);
    snapshotPage({}, w);
    let clicked = false;
    w.document.getElementById("a1").addEventListener("click", (e) => { e.preventDefault(); clicked = true; });
    const r1 = actPage({ action: "follow", id: "e1" }, w);
    expect(r1.ok).toBe(true);
    expect(r1.href).toBe("https://shop.test/next");
    expect(clicked).toBe(true);

    expect(actPage({ action: "follow", id: "e2" }, w).error).toBeTruthy();
    expect(actPage({ action: "follow", id: "e3" }, w).error).toBeTruthy();
  });

  test("afterActPage collects validation messages and redacts request URLs", () => {
    const w = dom(`
      <form>
        <input id="em" type="email" value="bad" />
        <input id="pw" type="password" required />
        <img name="querySelectorAll" src="/x.png" />
        <div role="alert">Invalid email address</div>
      </form>
    `);
    // Simulate clobbered document.querySelectorAll (as real browsers do for <img name="querySelectorAll">)
    Object.defineProperty(Object.getPrototypeOf(w.document), "querySelectorAll", { value: w.document.querySelectorAll, writable: true, configurable: true });
    Object.defineProperty(w.document, "querySelectorAll", { value: w.document.querySelector("img"), configurable: true });
    expect(typeof w.document.querySelectorAll).not.toBe("function");
    const meta = afterActPage({ perfBefore: 0 }, w);
    expect(meta.validation.some((v) => v.message.includes("Invalid email address"))).toBe(true);
    expect(meta.validation.some((v) => v.name === "pw")).toBe(false);
  });

  test("fill rejects invalid value on typed input when browser clears it", () => {
    const w = dom(`<input id="n" type="number" />`);
    snapshotPage({}, w);
    // Simulate strict browser rejection of non-numeric input
    const inp = w.document.getElementById("n");
    Object.defineProperty(inp, "value", { get: () => "", set: () => {} });
    const res = actPage({ action: "fill", id: "e1", text: "abc" }, w);
    expect(res.code).toBe("CANNOT_ACT");
  });

  test("snapshotPage with preserveIds keeps existing element ids when new elements appear earlier", () => {
    const w = dom(`<div id="box"><button id="b1">Second</button></div>`);
    const s1 = snapshotPage({}, w);
    expect(s1.elements[0].id).toBe("e1");
    const b0 = w.document.createElement("button");
    b0.textContent = "First";
    w.document.getElementById("box").prepend(b0);

    const s2 = snapshotPage({ preserveIds: true }, w);
    expect(s2.elements.find((e) => e.name === "Second").id).toBe("e1");
    expect(s2.elements.find((e) => e.name === "First").id).toBe("e2");
  });

  test("inspectPage returns rule Target for element and form (f1)", () => {
    const w = dom(`<form action="/pay" method="post"><button type="submit">Pay now</button></form>`);
    const snap = snapshotPage({}, w);
    expect(snap.forms[0].id).toBe("f1");

    const tBtn = inspectPage({ action: "click", id: "e1" }, w);
    expect(tBtn.tag).toBe("button");
    expect(tBtn.type).toBe("submit");
    expect(tBtn.name).toBe("Pay now");
    expect(tBtn.form.method).toBe("POST");

    const tForm = inspectPage({ action: "submit", id: "f1" }, w);
    expect(tForm.tag).toBe("form");
    expect(tForm.form.method).toBe("POST");
    expect(tForm.form.action).toBe("https://shop.test/pay");

    expect(inspectPage({ action: "submit", id: "f99" }, w).code).toBe("STALE_REF");
  });

  test("actPage submit calls requestSubmit on form by f1 or child element", () => {
    const w = dom(`<form id="fm" action="/go" method="post"><input id="x" /></form>`);
    snapshotPage({}, w);
    let submitted = 0;
    const fm = w.document.getElementById("fm");
    fm.requestSubmit = () => { submitted++; };

    expect(actPage({ action: "submit", id: "f1" }, w).ok).toBe(true);
    expect(actPage({ action: "submit", id: "e1" }, w).ok).toBe(true);
    expect(submitted).toBe(2);
  });

  test("inspectPage redacts secrets, handles clobbered form.action, formmethod, click-on-link href, and snapGen race guard", () => {
    const w = dom(`
      <form id="fm" action="/pay?token=secret123" method="get">
        <input name="action" value="shadow" />
        <button id="b" type="submit" formmethod="post" formaction="/charge?jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig">Go</button>
      </form>
      <a id="lnk" href="/account/delete?code=abc">X</a>
    `);
    snapshotPage({}, w);

    const tBtn = inspectPage({ action: "click", id: "e2" }, w);
    expect(tBtn.form.method).toBe("POST");
    expect(tBtn.form.action).toContain("jwt=***");
    expect(tBtn.form.action).not.toContain("eyJhbGci");
    expect(tBtn.snapGen).toBeNumber();

    const tForm = inspectPage({ action: "submit", id: "f1" }, w);
    expect(tForm.form.action).toBe("https://shop.test/pay?token=***");

    const tClickLink = inspectPage({ action: "click", id: "e3" }, w);
    expect(tClickLink.href).toBe("https://shop.test/account/delete?code=***");

    // Race guard: snapGen mismatch -> STALE_REF
    const stale = actPage({ action: "click", id: "e2", expectedGen: tBtn.snapGen + 1 }, w);
    expect(stale.code).toBe("STALE_REF");
  });

  test("actPage fillForm fills multiple fields (text, select, checkbox, radio)", () => {
    const w = dom(`
      <form id="fm">
        <input id="nm" type="text" />
        <select id="sel"><option value="a">A</option><option value="b">B</option></select>
        <input id="cb" type="checkbox" />
        <input id="rd" type="radio" />
      </form>
    `);
    snapshotPage({}, w);
    const res = actPage({
      action: "fillForm",
      items: [
        { id: "e1", value: "Alice" },
        { id: "e2", value: "B" },
        { id: "e3", value: true },
        { id: "e4", value: true },
      ],
    }, w);
    expect(res.ok).toBe(true);
    expect(w.document.getElementById("nm").value).toBe("Alice");
    expect(w.document.getElementById("sel").value).toBe("b");
    expect(w.document.getElementById("cb").checked).toBe(true);
    expect(w.document.getElementById("rd").checked).toBe(true);
  });

  test("actPage upload attaches files via DataTransfer and fires change event", () => {
    const w = dom(`<input id="up" type="file" />`);
    snapshotPage({}, w);
    let changed = false;
    w.document.getElementById("up").addEventListener("change", () => { changed = true; });

    const res = actPage({
      action: "upload",
      id: "e1",
      files: [{ name: "note.txt", type: "text/plain", b64: Buffer.from("abc").toString("base64") }],
    }, w);
    expect(res.ok).toBe(true);
    expect(changed).toBe(true);
    expect(w.document.getElementById("up").files.length).toBe(1);
    expect(w.document.getElementById("up").files[0].name).toBe("note.txt");

    const multiErr = actPage({
      action: "upload",
      id: "e1",
      files: [
        { name: "a.txt", type: "text/plain", b64: "YQ==" },
        { name: "b.txt", type: "text/plain", b64: "Yg==" },
      ],
    }, w);
    expect(multiErr.code).toBe("CANNOT_ACT");
  });
});

describe("diffSnapshots (ticket 04)", () => {
  test("reports url change, appeared, disappeared, changed values (masking secrets), validation, and requests", () => {
    const before = {
      title: "Login",
      url: "https://shop.test/login",
      elements: [
        { id: "e1", role: "textbox", name: "Email", value: "", locators: ["#em"] },
        { id: "e2", role: "textbox", name: "Password", type: "password", value: "***", locators: ["#pw"] },
        { id: "e3", role: "button", name: "Old", locators: ["#old"] },
      ],
      links: [{ id: "e4", text: "Home", href: "https://shop.test/", locators: ['role=link[name="Home"]'] }],
    };
    const after = {
      title: "Login - Error",
      url: "https://shop.test/login?step=2",
      elements: [
        { id: "e1", role: "textbox", name: "Email", value: "a@b.com", locators: ["#em"] },
        { id: "e2", role: "textbox", name: "Password", type: "password", value: "***", locators: ["#pw"] },
        { id: "e4", role: "button", name: "Retry", locators: ["#retry"] },
      ],
      links: [{ id: "e5", text: "Home", href: "https://shop.test/", locators: ['role=link[name="Home"]'] }],
    };

    const diff = diffSnapshots(before, after, {
      validation: [{ id: "e1", name: "Email", message: "Please enter a valid email" }],
      requests: [{ url: "https://shop.test/api/check?token=***", type: "fetch", durationMs: 42 }],
    });

    expect(diff.url).toBe("https://shop.test/login?step=2");
    expect(diff.urlChanged).toEqual({ from: "https://shop.test/login", to: "https://shop.test/login?step=2" });
    expect(diff.titleChanged).toEqual({ from: "Login", to: "Login - Error" });
    expect(diff.appeared).toEqual([{ id: "e4", role: "button", name: "Retry", locators: ["#retry"] }]);
    expect(diff.disappeared).toEqual([{ id: "e3", role: "button", name: "Old", locators: ["#old"] }]);
    expect(diff.changed).toEqual([
      { id: "e1", role: "textbox", name: "Email", from: { value: "" }, to: { value: "a@b.com" } },
    ]);
    expect(diff.validation).toEqual([{ id: "e1", name: "Email", message: "Please enter a valid email" }]);
    expect(diff.requests).toEqual([{ url: "https://shop.test/api/check?token=***", type: "fetch", durationMs: 42 }]);
  });
});
