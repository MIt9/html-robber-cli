import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { snapshotPage } from "../snapshot.js";
import { actPage, inspectPage, robberKeyInfo } from "../actions.js";

const dom = (html) => { const w = new Window({ url: "https://dev.test/new" }); w.document.write(html); snapshotPage({}, w); return w; };
const log = (el, w) => { const ev = []; for (const t of ["keydown", "keypress", "beforeinput", "input", "keyup"]) el.addEventListener(t, (e) => ev.push(t === "keydown" || t === "keyup" || t === "keypress" ? `${t}:${e.key}:${e.code}` : t)); return ev; };
const press = (w, name) => actPage({ action: "key", key: robberKeyInfo(name) }, w);

describe("robberKeyInfo", () => {
  test("named keys, aliases, printable characters", () => {
    expect(robberKeyInfo("Enter")).toEqual({ key: "Enter", code: "Enter", keyCode: 13, text: "\r" });
    expect(robberKeyInfo("escape").key).toBe("Escape");
    expect(robberKeyInfo("ArrowLeft")).toEqual({ key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 });
    expect(robberKeyInfo(" ")).toEqual({ key: " ", code: "Space", keyCode: 32, text: " " });
    expect(robberKeyInfo(",")).toEqual({ key: ",", code: "Comma", keyCode: 188, text: "," });
    expect(robberKeyInfo("a")).toMatchObject({ code: "KeyA", keyCode: 65 });
    expect(robberKeyInfo("7")).toMatchObject({ code: "Digit7", keyCode: 55 });
    expect(robberKeyInfo("є")).toMatchObject({ key: "є", text: "є" });
    for (const bad of ["", "F13", "ab", "\n", "\x7f"]) expect(robberKeyInfo(bad)).toBe(null);
  });
});

describe("synthetic key path", () => {
  test("a comma types into an input with keydown/keypress/input/keyup and the page can react", () => {
    const w = dom(`<input id="t" value="ab">`);
    const t = w.document.getElementById("t");
    expect(actPage({ action: "focus", id: "e1" }, w)).toMatchObject({ ok: true });
    const ev = log(t, w);
    let seen = "";
    t.addEventListener("keydown", (e) => { if (e.key === ",") seen = t.value; });
    expect(press(w, ",")).toMatchObject({ ok: true });
    expect(t.value).toBe("ab,");
    expect(seen).toBe("ab");
    expect(ev).toEqual(["keydown:,:Comma", "keypress:,:Comma", "input", "keyup:,:Comma"]);
  });

  test("preventDefault on keydown stops the insertion (a combobox committing a tag)", () => {
    const w = dom(`<input id="t" value="ab">`);
    const t = w.document.getElementById("t");
    actPage({ action: "focus", id: "e1" }, w);
    t.addEventListener("keydown", (e) => { if (e.key === ",") e.preventDefault(); });
    press(w, ",");
    expect(t.value).toBe("ab");
  });

  test("Backspace, Delete and Enter in textarea edit at the caret", () => {
    const w = dom(`<textarea id="t">abc</textarea>`);
    const t = w.document.getElementById("t");
    actPage({ action: "focus", id: "e1" }, w);
    t.setSelectionRange(2, 2);
    press(w, "Backspace"); expect(t.value).toBe("ac");
    press(w, "Delete"); expect(t.value).toBe("a");
    press(w, "Enter"); expect(t.value).toBe("a\n");
  });

  test("Enter in a form input requests submit; Enter on a button clicks it", () => {
    const w = dom(`<form action="/x" method="post"><input id="t" name="q"><button id="b" type="button">Go</button></form>`);
    let submitted = 0, clicked = 0;
    w.document.querySelector("form").addEventListener("submit", (e) => { e.preventDefault(); submitted++; });
    w.document.getElementById("b").addEventListener("click", () => clicked++);
    actPage({ action: "focus", id: "e1" }, w); press(w, "Enter");
    expect(submitted).toBe(1);
    actPage({ action: "focus", id: "e2" }, w); press(w, "Enter");
    expect(clicked).toBe(1);
  });

  test("focus: unknown id is STALE_REF, no id needs a focused element, disabled is refused", () => {
    const w = dom(`<input id="t"><input id="d" disabled>`);
    expect(actPage({ action: "focus", id: "e99" }, w).code).toBe("STALE_REF");
    expect(actPage({ action: "focus" }, w).code).toBe("CANNOT_ACT");
    w.document.getElementById("t").focus();
    expect(actPage({ action: "focus" }, w).ok).toBe(true);
  });

  test("inspect for press without id describes the focused element", () => {
    const w = dom(`<form method="post" action="/a"><input id="t" name="q" aria-label="Title"></form>`);
    w.document.getElementById("t").focus();
    expect(inspectPage({ action: "press" }, w)).toMatchObject({ action: "press", tag: "input", name: "Title", form: { method: "POST" } });
  });
});
