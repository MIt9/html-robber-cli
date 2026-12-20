import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extensionId, folderState, installExtension, pinnedId } from "../src/ext";
import { COMMANDS } from "../src/commands";
import pkg from "../package.json";
import { cli, fakeExt, freePort, pairedExt, ROOT, sleep, startSvc, tmpDir, until, VERSION } from "./helpers";

const [MAJ, MIN] = VERSION.split(".").map(Number) as [number, number];
const PATCH = `${MAJ}.${MIN}.9`, NEXT_MINOR = `${MAJ}.${MIN + 1}.0`;

// pbcopy/open must never touch the real clipboard or Chrome in tests.
function fakeBin() {
  const d = tmpDir();
  writeFileSync(join(d, "pbcopy"), `#!/bin/sh\ncat > "${d}/clipboard"\n`);
  writeFileSync(join(d, "open"), `#!/bin/sh\necho "$@" > "${d}/opened"\n`);
  chmodSync(join(d, "pbcopy"), 0o755); chmodSync(join(d, "open"), 0o755);
  return { dir: d, PATH: `${d}:${process.env.PATH}` };
}

describe("extension id + versions", () => {
  test("id derived from manifest key (known vector)", () => {
    const key = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqpAfL5FXQ7ENCJIpUzWmseC+rlj+PgM99tEh5I8oQKq+FRzjKuEhHxsWCMx3J54G/avaYr6n6vAQSEU0nKLmbOKcOEgYhOYoaB8woiQUo0SfB1rn+QQveoQJGyogZRhuzuHHz4w0vd3/aCqTwBKIh4fjlrMgfz+Xs9jUdAwPu2IAlDtmnSrMQSaoMPTWQrlItMnj4Z3OBETFAJKTWcYjVJWmZV9FGIUvNgAEsfP4H698BUdb2ZQsVNsZW5x+Vj9WHVHLPpCRtdA7h/aBGmeJDazKqKTF9jXxyUdnYDJILlV3IrGtzBHKShRaAMyWg25xlmMsBJwd7DGaICxVxFom6wIDAQAB";
    expect(extensionId(key)).toBe("jjaiomkoejbhkjipghimeajjpeobjodh");
  });

  test("bundled manifest is pinned (has key) and is a classic MV3 service worker", () => {
    const m = JSON.parse(readFileSync(join(ROOT, "extension/manifest.json"), "utf8"));
    expect(m.manifest_version).toBe(3);
    expect(m.key).toBeString();
    expect(m.background.service_worker).toBe("background.js");
    expect(m.background.type).toBeUndefined();
    expect(pinnedId()).toMatch(/^[a-p]{32}$/);
  });

  test("package.json and manifest have the same version (major.minor must never differ)", () => {
    const m = JSON.parse(readFileSync(join(ROOT, "extension/manifest.json"), "utf8"));
    expect(m.version.split(".").slice(0, 2)).toEqual(pkg.version.split(".").slice(0, 2));
    expect(m.version).toBe(pkg.version);
  });

  test("build refuses when major.minor differ", async () => {
    const { checkVersions } = await import("../src/ext");
    expect(() => checkVersions("0.2.0", "0.3.0")).toThrow(/major.minor/);
    expect(() => checkVersions("0.2.0", "0.2.5")).not.toThrow();
  });
});

describe("/ext WebSocket", () => {
  test("accepts only the pinned chrome-extension:// origin", async () => {
    const svc = await startSvc();
    try {
      await expect(fakeExt(svc.port, { origin: "chrome-extension://" + "a".repeat(32) })).rejects.toThrow();
      await expect(fakeExt(svc.port, { origin: "https://evil.example" })).rejects.toThrow();
      await expect(fakeExt(svc.port, { origin: "" })).rejects.toThrow();
      expect((await svc.run("service", "status")).json.connected).toBe(false);
      const e = await fakeExt(svc.port);
      const s = (await svc.run("service", "status")).json;
      // extensionId is the origin-verified one, not the self-declared hello.extensionId ("fake")
      expect(s).toMatchObject({ connected: true, compatible: true, extension: VERSION, extensionId: pinnedId(), expectedExtensionId: pinnedId() });
      e.close();
      await until(async () => (await svc.run("service", "status")).json.connected === false);
    } finally { await svc.stop(); }
  });

  test("hello: patch differs -> accepted and shown; minor differs -> reject{version_mismatch}", async () => {
    const svc = await startSvc();
    try {
      const ok = await fakeExt(svc.port, { version: PATCH });
      expect(ok.received[0]).toMatchObject({ type: "hello", version: VERSION, paired: false });
      expect(ok.received[0].nonce).toMatch(/^[0-9a-f]{32}$/);
      expect((await svc.run("service", "status")).json).toMatchObject({ connected: true, compatible: true, extension: PATCH });
      ok.close();
      const bad = await fakeExt(svc.port, { version: NEXT_MINOR });
      expect(bad.received[0]).toMatchObject({ type: "reject", reason: "version_mismatch", serverVersion: VERSION });
      const s = await svc.run("service", "status", "--text");
      expect(s.out).toContain("version mismatch");
      expect((await svc.run("service", "status")).json).toMatchObject({ connected: true, compatible: false, extension: NEXT_MINOR });
      bad.close();
    } finally { await svc.stop(); }
  });

  test("socket without hello is not 'connected' and cannot be reloaded", async () => {
    const svc = await startSvc();
    try {
      const silent = await fakeExt(svc.port, { version: null });
      await sleep(100);
      expect((await svc.run("service", "status")).json.connected).toBe(false);
      expect((await svc.run("extension", "reload")).code).toBe(4);
      silent.close();
    } finally { await svc.stop(); }
  });

  test("configured port != running port: reload still reaches the service, doctor port check fails", async () => {
    const svc = await startSvc();
    try {
      const env = { ...svc.env, ROBBER_PORT: String(await freePort()) };
      const r = await cli(["extension", "reload"], env);
      expect(r.errJson.error.code).toBe("NOT_CONNECTED");
      const d = await cli(["doctor"], env);
      const port = d.json.checks.find((c: any) => c.name === "port");
      expect(port.ok).toBe(false);
      expect(port.fix).toContain("robber service stop");
    } finally { await svc.stop(); }
  });

  test("a newer authenticated connection replaces the old one", async () => {
    const svc = await startSvc();
    try {
      const a = await pairedExt(svc);
      let closed = false;
      a.ws.addEventListener("close", () => (closed = true));
      const b = await fakeExt(svc.port, { version: PATCH, secret: a.st.secret });
      await until(() => closed);
      expect((await svc.run("service", "status")).json.extension).toBe(PATCH);
      b.close();
    } finally { await svc.stop(); }
  });

  test("extension reload: NOT_CONNECTED unless paired; reaches a paired extension and a version-rejected one that can verify us", async () => {
    const svc = await startSvc();
    try {
      const r = await svc.run("extension", "reload");
      expect(r.code).toBe(4);
      expect(r.errJson.error.code).toBe("NOT_CONNECTED");
      expect(r.errJson.error.hint).toContain("robber extension install");
      const intruder = await fakeExt(svc.port); // connected, not paired: gets nothing
      const n = await svc.run("extension", "reload");
      expect(n.code).toBe(4);
      expect(n.errJson.error.hint).toContain("robber extension pair");
      expect(intruder.received.some((m) => m.type === "reload")).toBe(false);
      intruder.close();

      const p = await pairedExt(svc);
      expect((await svc.run("extension", "reload")).json.sent).toBe(true);
      await until(() => p.received.some((m) => m.type === "reload"));
      p.close();
      await until(async () => (await svc.run("service", "status")).json.connected === false);

      const old = await fakeExt(svc.port, { version: NEXT_MINOR, secret: p.st.secret }); // after `extension install` of a newer binary
      expect(old.st.trusted).toBe(true);
      const ok = await svc.run("extension", "reload");
      expect(ok.code).toBe(0);
      await until(() => old.received.some((m) => m.type === "reload"));
      old.close();
    } finally { await svc.stop(); }
  });
});

describe("extension install|path", () => {
  test("install copies the bundle into <state>/extension, prints id + steps; idempotent; path reports it", async () => {
    const home = join(tmpDir(), "state"), bin = fakeBin();
    const env = { ROBBER_HOME: home, PATH: bin.PATH };
    const r = await cli(["extension", "install"], env);
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ path: join(home, "extension"), extensionId: pinnedId(), version: VERSION, changed: true });
    expect(r.json.reloaded.sent).toBe(false); // no service running: fall back to manual steps
    expect(r.json.reloaded.error).toContain("Service is not reachable");
    expect(r.json.steps.join(" ")).toContain("Load unpacked");
    expect(existsSync(join(home, "extension/manifest.json"))).toBe(true);
    expect(existsSync(join(home, "extension/test"))).toBe(false);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(bin.dir, "clipboard"), "utf8")).toBe(join(home, "extension"));
    expect((await cli(["extension", "install"], env)).json.changed).toBe(false);
    expect((await cli(["extension", "path"], env)).json).toEqual({ path: join(home, "extension"), installed: true, upToDate: true });
    const t = await cli(["extension", "install", "--text"], env);
    expect(t.out).toContain("Load unpacked");
  });

  test("install asks a paired extension to reload itself; no manual steps needed", async () => {
    const svc = await startSvc(), bin = fakeBin();
    try {
      const e = await pairedExt(svc);
      const r = await cli(["extension", "install"], { ...svc.env, PATH: bin.PATH });
      expect(r.code).toBe(0);
      expect(r.json.reloaded).toEqual({ sent: true });
      await until(() => e.received.some((m) => m.type === "reload"));
      expect(r.json.steps.join(" ")).toContain("reload from the installed files");
      expect(r.json.steps.join(" ")).not.toContain("Load unpacked");
      expect(r.json.clipboard).toBe(false);
      e.close();
    } finally { await svc.stop(); }
  });

  test("installExtension refuses a bundle whose manifest icons are missing", () => {
    const files = { "manifest.json": Buffer.from(JSON.stringify({ version: "0.4.5", icons: { 16: "icons/a.png" } })) };
    expect(() => installExtension(files, tmpDir())).toThrow(/missing icon file/);
  });

  test("installExtension keeps a changed folder as .bak; folderState detects stale files", () => {
    const state = tmpDir(), dest = join(state, "extension");
    const f = (v: string, body: string) => ({ "manifest.json": Buffer.from(JSON.stringify({ version: v })), "bg.js": Buffer.from(body) });
    installExtension(f("0.1.0", "old"), dest);
    expect(folderState(state, f("0.1.0", "old"))).toMatchObject({ installed: true, upToDate: true });
    expect(folderState(state, f("0.2.0", "new"))).toMatchObject({ installed: true, upToDate: false, version: "0.1.0" });
    expect(installExtension(f("0.2.0", "new"), dest).backup).toBe(`${dest}.bak`);
    expect(readFileSync(join(`${dest}.bak`, "bg.js"), "utf8")).toBe("old");
  });
});

describe("doctor", () => {
  test("nothing set up: exit 1, every failed check has a fix; text view readable", async () => {
    const env = { ROBBER_HOME: join(tmpDir(), "none"), ROBBER_PORT: String(await freePort()) };
    const r = await cli(["doctor"], env);
    expect(r.code).toBe(1);
    expect(r.json.ok).toBe(false);
    const names = r.json.checks.map((c: any) => c.name);
    for (const n of ["versions", "port", "state dir", "service", "extension connected", "paired", "extension files", "chrome"]) expect(names).toContain(n);
    for (const c of r.json.checks.filter((c: any) => !c.ok)) expect(c.fix, c.name).toBeTruthy();
    const t = await cli(["doctor", "--text"], env);
    expect(t.code).toBe(1);
    expect(t.out).toMatch(/FAIL\s+service/);
    expect(t.out).toContain("fix:");
  });

  test("service + installed files + connected extension: those checks pass", async () => {
    const svc = await startSvc(), bin = fakeBin();
    try {
      await cli(["extension", "install"], { ...svc.env, PATH: bin.PATH });
      const e = await pairedExt(svc, { version: PATCH });
      const r = await svc.run("doctor");
      const by = Object.fromEntries(r.json.checks.map((c: any) => [c.name, c]));
      for (const n of ["versions", "port", "state dir", "service", "extension connected", "paired", "extension files"]) expect(by[n].ok, n).toBe(true);
      expect(by.versions.detail).toContain(PATCH);
      e.close();
      await until(async () => (await svc.run("service", "status")).json.connected === false);
      const bad = await fakeExt(svc.port, { version: NEXT_MINOR });
      const r2 = await svc.run("doctor");
      expect(r2.code).toBe(1);
      expect(r2.json.checks.find((c: any) => c.name === "versions")).toMatchObject({ ok: false });
      bad.close();
    } finally { await svc.stop(); }
  });

  test("service start waits for a paired extension to reconnect and reports connected; --wait 0 does not wait", async () => {
    const svc = await startSvc();
    try {
      const e = await pairedExt(svc);
      const secret = e.st.secret as string;
      e.close();
      await svc.run("service", "stop");
      const late = (async () => { await sleep(700); return fakeExt(svc.port, { secret }); })();
      const r = await cli(["service", "start", "--wait", "6000"], svc.env);
      expect(r.code).toBe(0);
      expect(r.json.connected).toBe(true);
      expect(r.json.waitedMs).toBeGreaterThanOrEqual(400);
      (await late).close();
      await svc.run("service", "stop");
      const none = await cli(["service", "start", "--wait", "0"], svc.env);
      expect(none.json.connected).toBe(false);
      expect(none.json.waitedMs).toBeUndefined();
      expect((await cli(["service", "start", "--wait", "x"], svc.env)).code).toBe(2);
    } finally { await svc.stop(); }
  });

  test("doctor hints name only commands that exist", async () => {
    const r = await cli(["doctor"], { ROBBER_HOME: join(tmpDir(), "none"), ROBBER_PORT: String(await freePort()) });
    const fixes = r.json.checks.map((c: any) => c.fix).join("\n");
    expect(fixes).not.toContain("extension connected");
    for (const m of fixes.matchAll(/`robber ((?:extension|service|config) [a-z]+)/g)) expect(Object.hasOwn(COMMANDS, m[1]!), m[1]).toBe(true);
  });

  test("state dir with loose mode fails with a chmod fix", async () => {
    const home = join(tmpDir(), "loose");
    mkdirSync(home, { mode: 0o755 });
    chmodSync(home, 0o755);
    const r = await cli(["doctor"], { ROBBER_HOME: home, ROBBER_PORT: String(await freePort()) });
    const c = r.json.checks.find((c: any) => c.name === "state dir");
    expect(c.ok).toBe(false);
    expect(c.fix).toContain("chmod 700");
  });
});
