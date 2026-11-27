import { expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pairedExt, startSvc } from "./helpers";

test("site show returns an empty per-host cache and clear is idempotent", async () => {
  const svc = await startSvc();
  try {
    expect(await svc.run("site", "show", "example.com")).toMatchObject({
      code: 0, json: { host: "example.com", pages: [], endpoints: [] },
    });
    expect(await svc.run("site", "clear", "example.com")).toMatchObject({
      code: 0, json: { host: "example.com", cleared: false },
    });
  } finally { await svc.stop(); }
});

test("site commands reject unsafe hosts", async () => {
  const svc = await startSvc();
  try {
    for (const host of ["../token", "file:///etc/passwd", "example.com/path", "https://user:pass@example.com"]) {
      const result = await svc.run("site", "show", host);
      expect(result.code).toBe(2);
      expect(result.errJson.error.code).toBe("USAGE");
    }
  } finally { await svc.stop(); }
});

test("open and snap enrich a deduplicated site map without storing page secrets or values", async () => {
  const svc = await startSvc();
  const snapshot = {
    url: "https://Shop.Example.test/products/17?access_token=private-url-token",
    title: "Bearer private-title-token",
    forms: [{ id: "f1", action: "https://shop.example.test/login?code=private-oauth-code", method: "post", fields: ["e1"], hidden: ["csrf_token"] }],
    elements: [{ id: "e1", role: "textbox", type: "text", value: "private-form-value", locators: ["#username", "role=textbox[name=Bearer private-locator-token]"] }],
    embedded: [{ name: "__NEXT_DATA__", bytes: 20 }],
  };
  try {
    await pairedExt(svc, { tools: { open: () => snapshot, snap: () => snapshot } });
    await svc.run("open", "https://shop.example.test/products/17");
    await svc.run("snap");
    const site = await svc.run("site", "show", "shop.example.test");
    expect(site.code).toBe(0);
    expect(site.json.pages).toHaveLength(1);
    expect(site.json.pages[0]).toMatchObject({
      title: "Bearer ***",
      forms: [{ id: "f1", method: "POST", fields: ["e1"], hidden: ["csrf_token"] }],
      embedded: ["__NEXT_DATA__"],
    });
    expect(site.json.pages[0].url).toContain("access_token=***");
    expect(site.json.pages[0].forms[0].action).toContain("code=***");
    const file = join(svc.dir, "sites", "shop.example.test.json");
    const disk = readFileSync(file, "utf8");
    for (const secret of ["private-url-token", "private-title-token", "private-oauth-code", "private-locator-token", "private-form-value"]) expect(disk).not.toContain(secret);
    expect(statSync(join(svc.dir, "sites")).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  } finally { await svc.stop(); }
});

test("site map keeps one form per snapshot id with the newest fields", async () => {
  const svc = await startSvc();
  const first = { url: "https://shop.example.test/search", title: "Search", forms: [{ id: "f1", action: "https://shop.example.test/search", method: "get", fields: ["e1"] }], elements: [], embedded: [] };
  const second = { ...first, forms: [{ id: "f1", action: "https://shop.example.test/search", method: "get", fields: ["e2", "e3"] }] };
  try {
    await pairedExt(svc, { tools: { open: () => first, snap: () => second } });
    await svc.run("open", "https://shop.example.test/search");
    await svc.run("snap");
    const forms = (await svc.run("site", "show", "shop.example.test")).json.pages[0].forms;
    expect(forms).toHaveLength(1);
    expect(forms[0]).toMatchObject({ id: "f1", fields: ["e2", "e3"] });
  } finally { await svc.stop(); }
});

test("net show enriches per-host endpoints once per recording and site clear is isolated", async () => {
  const svc = await startSvc();
  const record = { method: "GET", url: "https://api.example.test/users/17?sessionToken=private-query", status: 200, responseBody: '{"token":"private-response"}' };
  try {
    await pairedExt(svc, { tools: { netShow: () => ({ recordingId: "rec-1", requests: [record] }) } });
    await svc.run("net", "show");
    await svc.run("net", "show");
    const site = await svc.run("site", "show", "api.example.test");
    expect(site.json.endpoints).toMatchObject([{ method: "GET", host: "api.example.test", path: "/users/{id}", count: 1 }]);
    expect(JSON.stringify(site.json)).not.toContain("private-");
    expect(readFileSync(join(svc.dir, "sites", "api.example.test.json"), "utf8")).not.toContain("private-");
    await svc.run("site", "show", "other.example.test");
    expect((await svc.run("site", "clear", "api.example.test")).json.cleared).toBe(true);
    expect((await svc.run("site", "show", "other.example.test")).json.endpoints).toEqual([]);
  } finally { await svc.stop(); }
});
