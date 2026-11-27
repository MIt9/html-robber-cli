import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pairedExt, startSvc } from "./helpers";

test("profile-driven recon commands route to the extension with redacted profile data", async () => {
  const svc = await startSvc();
  const seen: Array<{ tool: string; args: any }> = [];
  try {
    await pairedExt(svc, { tools: {
      tabsList: (a: any) => { seen.push({ tool: "tabsList", args: a }); return { tabs: [{ id: 42, host: "s1.shared.spaceship.host:2083", url: "https://s1.shared.spaceship.host:2083/cpsess9/{session}/x" }] }; },
      selectTab: (a: any) => { seen.push({ tool: "selectTab", args: a }); return { tabId: 42, host: "s1.shared.spaceship.host:2083", title: "cPanel - Tools", url: "https://s1.shared.spaceship.host:2083/{session}/x", verified: true }; },
      sessionCheck: (a: any) => { seen.push({ tool: "sessionCheck", args: a }); return { host: "s1.shared.spaceship.host:2083", session: "***", state: "active", status: 200, reason: "probe ok" }; },
      inventory: (a: any) => { seen.push({ tool: "inventory", args: a }); return { host: "s1.shared.spaceship.host:2083", categories: ["FTP Accounts"], tools: [
        { name: "ftp accounts", category: "FTP Accounts", interface: "extension_page", available: true, href: "https://h/{session}/ftp" },
      ], omitted: 0 }; },
      tableRead: (a: any) => { seen.push({ tool: "tableRead", args: a }); return { headers: ["User"], rows: [["alice"]], rowCount: 1, truncated: false, pagination: "", incomplete: false }; },
      formInspect: (a: any) => { seen.push({ tool: "formInspect", args: a }); return { id: "f1", action: "https://h/{session}/create", method: "POST", fields: [], hidden: [], validation: [] }; },
      verify: (a: any) => { seen.push({ tool: "verify", args: a }); return { ok: true, matched: ["text"], checks: { text: true }, url: "https://h/{session}/x" }; },
      downloadList: (a: any) => { seen.push({ tool: "downloadList", args: a }); return { downloads: [{ id: 1, filename: "report.csv", url: "https://h/{session}/export?token=***", state: "complete", bytesReceived: 12, totalBytes: 12 }] }; },
    } });
    expect((await svc.run("session", "tabs")).json.tabs[0].id).toBe(42);
    expect((await svc.run("session", "select", "42", "--expect-page", "cPanel")).json.verified).toBe(true);
    expect((await svc.run("session", "check", "--timeout", "2000")).json.state).toBe("active");
    expect((await svc.run("inventory", "--category", "FTP Accounts")).json.tools).toHaveLength(1);
    expect((await svc.run("table", "show", "e1")).json.headers).toEqual(["User"]);
    expect((await svc.run("form", "inspect", "f1")).json.method).toBe("POST");
    expect((await svc.run("verify", "--contains", "Account created")).json.ok).toBe(true);
    const downloads = await svc.run("download", "list");
    expect(downloads.json.downloads[0].filename).toBe("report.csv");
    expect(JSON.stringify(downloads.json)).not.toContain("secret");
    const caps = await svc.run("capabilities", "--host", "example.com");
    expect(caps.json.summary.bypassHostingRestrictions).toBe(false);
    expect(caps.json.summary.liveVerified).toBe(0);
    const invalid = await svc.run("verify");
    expect(invalid.code).toBe(2);

    const argOf = (tool: string) => seen.find((s) => s.tool === tool)!.args;
    expect(argOf("tabsList").sessionPattern).toBe("cpsess\\d+");
    expect(argOf("selectTab").hostPatterns).toContain("*.shared.spaceship.host:2083");
    expect(argOf("sessionCheck").loginMarkers).toContain("Login");
    expect(argOf("inventory").allowlist[0].name).toBe("ftp accounts");
    expect(JSON.stringify(argOf("sessionCheck"))).not.toContain("44532102096195");
  } finally { await svc.stop(); }
});

test("doctor live does not claim live verification without observations", async () => {
  const svc = await startSvc();
  try {
    await pairedExt(svc, { tools: {
      open: () => ({ url: "https://example.com/", title: "Example", textLength: 10, elements: [], links: [] }),
      sessionCheck: () => ({ host: "example.com", session: "***", state: "unknown", reason: "no session" }),
      inventory: () => ({ tools: [], categories: [] }),
    } });
    const r = await svc.run("doctor", "live", "https://example.com");
    expect(r.json.capabilities.liveVerified).toBe(0);
  } finally { await svc.stop(); }
});

test("download hash returns sha256 for a bounded local artifact", async () => {
  const svc = await startSvc();
  const path = join(mkdtempSync(join(tmpdir(), "robber-hash-")), "artifact.txt");
  writeFileSync(path, "hello robber");
  try {
    const r = await svc.run("download", "hash", path);
    expect(r.json).toMatchObject({ bytes: 12, sha256: createHash("sha256").update("hello robber").digest("hex") });
  } finally { await svc.stop(); }
});

test("doctor live records redacted evidence and live-verified capability counts", async () => {
  const svc = await startSvc();
  try {
    await pairedExt(svc, { tools: {
      open: () => ({ url: "https://host.test:2083/cpsess777/frontend/index.html", title: "cPanel - Tools", textLength: 900, elements: [], links: [] }),
      sessionCheck: () => ({ host: "host.test:2083", session: "***", state: "active", status: 200, reason: "probe ok" }),
      inventory: () => ({ host: "host.test:2083", tools: [{ name: "ftp accounts", category: "FTP Accounts", interface: "extension_page", available: true }], categories: ["FTP Accounts"], omitted: 0 }),
    } });
    const r = await svc.run("doctor", "live", "https://host.test:2083/cpsess777/frontend/index.html");
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ live: true, session: "active", tools: 1 });
    expect(r.json.url).toContain("{session}");
    expect(r.json.url).not.toContain("cpsess777");
    expect(JSON.stringify(r.json)).not.toContain("cpsess777");
    expect(r.json.capabilities.liveVerified).toBe(2);
  } finally { await svc.stop(); }
});
