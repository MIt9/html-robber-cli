import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import "../kit.js";

const kit = globalThis.robberKitPage;

function dom(html, url = "https://host.test:2083/cpsess12345/frontend/index.html") {
  const w = new Window({ url });
  w.document.write(html);
  return w;
}

describe("kit page primitives", () => {
  test("selectPage verifies host/title/text and masks session path", () => {
    const w = dom("<title>cPanel - Tools</title><main>FTP Accounts and File Manager</main>");
    const r = kit.selectPage({ sessionPattern: "cpsess\\d+", expectPage: "cPanel", expectText: "FTP Accounts" }, w);
    expect(r.host).toBe("host.test:2083");
    expect(r.pageMatched).toBe(true);
    expect(r.textMatched).toBe(true);
    expect(r.url).toContain("{session}");
    expect(r.url).not.toContain("cpsess12345");
  });

  test("sessionProbe classifies active, expired and blocked responses", async () => {
    const w = dom("<title>Tools</title>");
    w.fetch = async () => ({ status: 200, type: "basic", url: w.location.href, text: async () => "cPanel Tools dashboard" });
    expect((await kit.sessionProbe({ sessionPattern: "cpsess\\d+", loginMarkers: ["Login"] }, w)).state).toBe("active");
    w.fetch = async () => ({ status: 200, type: "basic", url: w.location.href, text: async () => "cPanel Login" });
    expect((await kit.sessionProbe({ sessionPattern: "cpsess\\d+", loginMarkers: ["cPanel Login"] }, w)).state).toBe("expired");
    w.fetch = async () => ({ status: 403, type: "basic", url: w.location.href, text: async () => "" });
    expect((await kit.sessionProbe({ sessionPattern: "cpsess\\d+" }, w)).state).toBe("blocked_by_host_policy");
  });

  test("inventory returns only allowlisted tools with masked hrefs", () => {
    const w = dom(`<div id="features"><a href="/cpsess12345/ftp/index.html">FTP Accounts</a><a href="/cpsess12345/secret?password=x">Unknown Tool</a></div>`);
    const r = kit.inventory({
      sessionPattern: "cpsess\\d+",
      toolSelector: "#features a[href]",
      allowlist: [{ name: "ftp accounts", category: "FTP Accounts", interface: "extension_page" }],
    }, w);
    expect(r.tools).toHaveLength(1);
    expect(r.tools[0]).toMatchObject({ name: "ftp accounts", category: "FTP Accounts", available: true });
    expect(r.tools[0].href).toContain("{session}");
    expect(r.tools[0].href).not.toContain("cpsess12345");
  });

  test("tableRead extracts headers/rows and flags pagination", () => {
    const w = dom(`<table><thead><tr><th>User</th><th>Password</th></tr></thead><tbody><tr><td>alice</td><td>hidden-secret</td></tr></tbody></table><a>Next page</a>`);
    const table = w.document.querySelector("table");
    w.__robberRefs = new Map([["e1", table]]);
    const r = kit.tableRead({ id: "e1" }, w);
    expect(r.headers).toEqual(["User", "Password"]);
    expect(r.rows[0][0]).toBe("alice");
    expect(r.rows[0][1]).toBe("***");
    expect(r.incomplete).toBe(true);
  });

  test("formInspect lists hidden field names but not values", () => {
    const w = dom(`<form action="/cpsess12345/ftp/create" method="post"><input name="user" value="alice"><input name="csrf" type="hidden" value="topsecret"></form>`);
    const form = w.document.querySelector("form");
    w.__robberRefs = new Map([["e1", form], ["e2", form.querySelector('input[name="user"]')], ["e3", form.querySelector('input[name="csrf"]')]]);
    const r = kit.formInspect({ id: "e1", sessionPattern: "cpsess\\d+" }, w);
    expect(r.method).toBe("POST");
    expect(r.action).toContain("{session}");
    expect(r.hidden).toEqual(["csrf"]);
    expect(JSON.stringify(r)).not.toContain("topsecret");
    expect(r.fields.find((f) => f.id === "e2").hasValue).toBe(true);
  });

  test("verify checks text, absence, url and element in one result", () => {
    const w = dom("<title>Tools</title><main><button id='go'>Go</button></main>");
    w.__robberRefs = new Map([["e1", w.document.querySelector("#go")]]);
    const r = kit.verify({ text: "Go", absentText: "Delete User", url: "*cpsess*", el: "e1", sessionPattern: "cpsess\\d+" }, w);
    expect(r.ok).toBe(true);
    expect(r.matched.sort()).toEqual(["absentText", "el", "text", "url"]);
    expect(kit.verify({ text: "missing" }, w).ok).toBe(false);
  });
});
