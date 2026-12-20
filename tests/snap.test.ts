import { describe, expect, test } from "bun:test";
import { cli, fakeExt, freePort, pairedExt, startSvc, tmpDir, until, VERSION } from "./helpers";
import { renderText } from "../src/text";
import { rpc } from "../src/client";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const SNAP = {
  title: "Shop", url: "https://shop.test/login", text: "Welcome back", textLength: 12,
  elements: [
    { id: "e1", role: "textbox", name: "Email", type: "email", value: "", locators: ["#em"] },
    { id: "e2", role: "textbox", name: "Password", type: "password", value: "***", locators: ['role=textbox[name="Password"]'] },
    { id: "e3", role: "button", name: "Sign in", type: "submit", locators: ['role=button[name="Sign in"]'] },
  ],
  links: [{ id: "e4", text: "Forgot password?", href: "https://shop.test/forgot", locators: ['role=link[name="Forgot password?"]'] }],
  forms: [{ id: "f1", action: "https://shop.test/login", method: "post", fields: ["e1", "e2", "e3"], hidden: ["csrf"] }],
  unsupported: [{ kind: "canvas", size: "300x150" }],
};
const tools = () => {
  const seen: any[] = [];
  return {
    seen,
    tools: {
      open: (a: any) => { seen.push(["open", a]); return SNAP; },
      snap: (a: any) => { seen.push(["snap", a]); return SNAP; },
    },
  };
};
const jobs = async (svc: any) => (await svc.run("queue", "list")).json.jobs as any[];

describe("open / snap", () => {
  test("--only returns the chosen parts, untruncated, filtered by --match and without locators", async () => {
    const svc = await startSvc();
    try {
      const t = tools();
      await pairedExt(svc, { tools: t.tools });
      const r = await svc.run("snap", "--only", "text,links,elements", "--match", "sign in");
      expect(r.json).toEqual({ title: "Shop", url: SNAP.url, textLength: 12, text: "Welcome back", links: [], elements: [{ id: "e3", role: "button", name: "Sign in", type: "submit" }] });
      expect(t.seen.at(-1)).toEqual(["snap", { full: true }]);
      expect(renderText("snap", r.json)).toContain("Welcome back");
      expect((await svc.run("snap", "--only", "cookies")).code).not.toBe(0);
      expect((await svc.run("snap", "--match", "x")).code).not.toBe(0);
    } finally {
      await svc.stop();
    }
  });

  test("--text-from/--text-limit read a window and report the next offset; truncated snapshots point at it", async () => {
    const svc = await startSvc();
    try {
      const long = { ...SNAP, text: "0123456789".repeat(5), textLength: 50 };
      await pairedExt(svc, { tools: { open: () => long, snap: (a: any) => (a.full ? long : { ...long, text: long.text.slice(0, 10), truncated: true }) } });
      const a = await svc.run("snap", "--text-from", "5", "--text-limit", "20");
      expect(a.json).toEqual({ title: "Shop", url: SNAP.url, textLength: 50, text: long.text.slice(5, 25), textFrom: 5, textEnd: 25, nextTextFrom: 25 });
      const b = await svc.run("open", "shop.test/login", "--text-from", "25");
      expect(b.json.text).toBe(long.text.slice(25)); expect(b.json.nextTextFrom).toBeUndefined();
      expect((await svc.run("snap")).json.nextTextFrom).toBe(10);
      expect((await svc.run("snap", "--text-from", "-1")).code).toBe(2);
      expect((await svc.run("snap", "--text-limit", "0")).code).toBe(2);
      expect((await svc.run("snap", "--only", "links", "--text-from", "1")).code).toBe(2);
    } finally { await svc.stop(); }
  });

  test("--brief lists forms with field names and compact elements, hides overlays unless --overlays, --grep filters", async () => {
    const svc = await startSvc();
    try {
      const snap = {
        ...SNAP, text: "Welcome back\nCookies help us\nBye", textLength: 33,
        elements: [...SNAP.elements, { id: "e5", role: "button", name: "Accept cookies", overlay: true, locators: ["#ck"] }],
      };
      await pairedExt(svc, { tools: { open: () => snap, snap: () => snap } });
      const r = await svc.run("snap", "--brief");
      expect(r.json).toEqual({
        title: "Shop", url: SNAP.url, textLength: 33,
        forms: [{ id: "f1", action: SNAP.forms[0]!.action, method: "post", fields: [{ id: "e1", name: "Email" }, { id: "e2", name: "Password" }, { id: "e3", name: "Sign in" }] }],
        elements: [
          { id: "e1", role: "textbox", name: "Email", type: "email" }, { id: "e2", role: "textbox", name: "Password", type: "password" },
          { id: "e3", role: "button", name: "Sign in", type: "submit" }, { id: "e4", role: "link", name: "Forgot password?" },
        ],
        overlaysOmitted: 1,
      });
      const o = await svc.run("open", "shop.test/login", "--brief", "--overlays");
      expect(o.json.elements.find((e: any) => e.id === "e5")).toEqual({ id: "e5", role: "button", name: "Accept cookies", overlay: true });
      expect(o.json.overlaysOmitted).toBeUndefined();
      const g = await svc.run("snap", "--brief", "--grep", "sign|cookies");
      expect(g.json.elements.map((e: any) => e.id)).toEqual(["e3"]);
      expect(g.json.textLines).toEqual(["Cookies help us"]);
      expect(JSON.stringify(g.json)).not.toContain("locators");
      expect((await svc.run("snap", "--overlays")).code).toBe(2);
      expect((await svc.run("snap", "--grep", "x")).code).toBe(2);
    } finally { await svc.stop(); }
  });

  test("open --text-out writes title, url and text to a file and keeps the text out of stdout", async () => {
    const svc = await startSvc();
    try {
      await pairedExt(svc, { tools: tools().tools });
      const file = join(tmpDir(), "nested", "page.md");
      const r = await svc.run("open", "shop.test/login", "--only", "text,links", "--text-out", file);
      expect(r.code).toBe(0);
      expect(readFileSync(file, "utf8")).toBe("# Shop\n\nURL: https://shop.test/login\n\nWelcome back\n");
      expect(r.json).toEqual({ title: "Shop", url: SNAP.url, textLength: 12, links: SNAP.links.map(({ locators, ...l }) => l), path: file });
      expect((await svc.run("open", "shop.test/login", "--text-out", file)).code).toBe(2);
      expect((await svc.run("open", "shop.test/login", "--only", "links", "--text-out", file)).code).toBe(2);
    } finally { await svc.stop(); }
  });

  test("snap exposes embedded block names and data reads only from the current robber tab", async () => {
    const svc = await startSvc();
    try {
      const embedded = [{ name: "json-ld", bytes: 48 }, { name: "__NEXT_DATA__", bytes: 24 }];
      const seen: any[] = [];
      await pairedExt(svc, { tools: {
        snap: () => ({ ...SNAP, embedded }),
        data: (args: any) => { seen.push(args); return args.name ? { name: args.name, bytes: 180, data: { sku: "S1", token: "private-token-11", key: "ASIA123456EXAMPLE", detail: "x".repeat(120) }, truncated: false } : { embedded }; },
      } });
      expect((await svc.run("snap")).json.embedded).toEqual(embedded);
      const listed = await svc.run("data");
      expect(listed.json).toEqual({ embedded });
      const block = await svc.run("data", "__NEXT_DATA__", "--max-bytes", "70");
      expect(block.json.truncated).toBe(true);
      expect(block.json.data.preview).toContain('"token":"***"');
      expect(JSON.stringify(block.json)).not.toContain("ASIA123456EXAMPLE");
      const complete = await svc.run("data", "__NEXT_DATA__");
      expect(complete.json.data.key).toBe("***");
      expect(JSON.stringify(block.json.data)).not.toContain("private-token-11");
      expect(Buffer.byteLength(JSON.stringify(block.json.data), "utf8")).toBeLessThanOrEqual(70);
      const dataJob = (await jobs(svc)).find((job) => job.tool === "data");
      expect(dataJob).not.toHaveProperty("result");
      const stored = await svc.run("queue", "show", String(dataJob.id));
      expect(JSON.stringify(stored.json)).not.toContain("private-token-11");
      expect(seen).toEqual([
        { name: undefined, maxBytes: 65536 },
        { name: "__NEXT_DATA__", maxBytes: 70 },
        { name: "__NEXT_DATA__", maxBytes: 65536 },
      ]);
    } finally { await svc.stop(); }
  });

  test("service validates maxBytes for direct RPC calls", async () => {
    const svc = await startSvc();
    try {
      await pairedExt(svc, { tools: { data: () => ({}) } });
      await expect(rpc("call", { tool: "data", args: { maxBytes: "70" } }, { dir: svc.dir, port: svc.port })).rejects.toMatchObject({ code: "USAGE" });
      await expect(rpc("call", { tool: "data", args: { maxBytes: 10_000_001 } }, { dir: svc.dir, port: svc.port })).rejects.toMatchObject({ code: "USAGE" });
    } finally { await svc.stop(); }
  });

  test("missing embedded block keeps the NOT_FOUND error and hint", async () => {
    const svc = await startSvc();
    try {
      await pairedExt(svc, { tools: { data: () => { const error: any = new Error("no embedded data block named absent"); error.code = "NOT_FOUND"; throw error; } } });
      const result = await svc.run("data", "absent");
      expect(result.errJson.error.code).toBe("NOT_FOUND");
      expect(result.errJson.error.hint).toContain("embedded data block names");
    } finally { await svc.stop(); }
  });

  test("data byte limit clips redacted unicode and quote-heavy JSON efficiently", async () => {
    const svc = await startSvc();
    try {
      await pairedExt(svc, { tools: {
        snap: () => ({ ...SNAP, embedded: [{ name: "__NEXT_DATA__", bytes: 180_000 }] }),
        data: () => ({ name: "__NEXT_DATA__", bytes: 180_000, data: { token: "private-token-clip", text: 'Їжак \\"quoted\\" '.repeat(8000) } }),
      } });
      const result = await svc.run("data", "__NEXT_DATA__", "--max-bytes", "2048");
      expect(result.code).toBe(0);
      expect(result.json.truncated).toBe(true);
      expect(result.json.bytes).toBe(180_000);
      expect(result.json.data.preview).toContain("***");
      expect(result.json.data.preview).not.toContain("private-token-clip");
      expect(Buffer.byteLength(JSON.stringify(result.json.data), "utf8")).toBeLessThanOrEqual(2048);
    } finally { await svc.stop(); }
  });

  test("text snapshots show selected file counts without exposing filenames", async () => {
    const svc = await startSvc();
    try {
      const snapshot = { ...SNAP, elements: [
        { id: "e1", role: "textbox", name: "Empty", type: "file", files: 0 },
        { id: "e2", role: "textbox", name: "One", type: "file", files: 1 },
        { id: "e3", role: "textbox", name: "Many", type: "file", files: 2 },
      ] };
      await pairedExt(svc, { tools: { snap: () => snapshot, open: () => snapshot } });
      for (const args of [["snap", "--text"], ["open", "https://shop.test", "--text"]]) {
        const r = await svc.run(...args);
        expect(r.code).toBe(0);
        expect(r.out).toContain('e1 textbox "Empty" file (0 files)');
        expect(r.out).toContain('e2 textbox "One" file (1 file)');
        expect(r.out).toContain('e3 textbox "Many" file (2 files)');
      }
    } finally { await svc.stop(); }
  });

  test("JSON help documents locator arrays on elements and links", async () => {
    for (const command of ["open", "snap"]) {
      const result = await cli([command, "--help", "--json"], { ROBBER_PORT: "49871" });
      expect(result.code).toBe(0);
      expect(result.json.output).toContain("elements:[{id, role, name, type?, value?, checked?, disabled?, files?:number, locators:string[]}]");
      expect(result.json.output).toContain("links:[{id, text, href, locators:string[]}]");
    }
  });

  test("open: normalised url goes to the extension as a read job; snapshot returned; readable text view", async () => {
    const svc = await startSvc();
    try {
      const t = tools();
      await pairedExt(svc, { tools: t.tools });
      const r = await svc.run("open", "shop.test/login");
      expect(r.code).toBe(0);
      expect(r.json).toEqual(SNAP);
      expect(t.seen[0]).toEqual(["open", { url: "https://shop.test/login", tab: "group", full: false }]);
      expect((await jobs(svc))[0]).toMatchObject({ tool: "open", kind: "read", state: "done" });
      expect((await jobs(svc))[0]).not.toHaveProperty("result");
      const stored = await svc.run("queue", "show", String((await jobs(svc))[0].id));
      expect(JSON.stringify(stored.json)).not.toContain("Welcome back");
      for (const suffix of ["", "-wal", "-shm"]) {
        const file = join(svc.dir, `queue.db${suffix}`);
        if (existsSync(file)) expect(readFileSync(file).includes(Buffer.from("Welcome back"))).toBe(false);
      }

      const txt = (await svc.run("open", "https://shop.test/login", "--tab", "active", "--full", "--text")).out;
      expect(t.seen[1]).toEqual(["open", { url: "https://shop.test/login", tab: "active", full: true }]);
      expect(txt).toContain("Shop");
      expect(txt).toContain("https://shop.test/login");
      expect(txt).toContain('e3 button "Sign in"');
      expect(txt).toContain('e2 textbox "Password" password = ***');
      expect(txt).toContain("f1 POST https://shop.test/login");
      expect(txt).toContain("Forgot password?");
      expect(txt).toContain("canvas");
    } finally { await svc.stop(); }
  });

  test("open: unsafe or bad urls and bad --tab are USAGE (exit 2), nothing enqueued", async () => {
    const svc = await startSvc();
    try {
      await pairedExt(svc, { tools: tools().tools });
      for (const u of ["javascript:alert(1)", "file:///etc/passwd", "ftp://x.test/", "chrome://settings", "http://"]) {
        const r = await svc.run("open", u);
        expect(r.code, u).toBe(2);
      }
      expect((await svc.run("open", "https://x.test", "--tab", "other")).code).toBe(2);
      expect(await jobs(svc)).toEqual([]);
    } finally { await svc.stop(); }
  });

  test("snap: read job on robber's current tab; --full passes through; NO_TAB has a hint", async () => {
    const svc = await startSvc();
    try {
      const t = tools();
      await pairedExt(svc, { tools: t.tools });
      expect((await svc.run("snap")).json).toEqual(SNAP);
      await svc.run("snap", "--full");
      expect(t.seen).toEqual([["snap", { full: false }], ["snap", { full: true }]]);
      expect((await jobs(svc))[0]).toMatchObject({ tool: "snap", kind: "read" });
    } finally { await svc.stop(); }

    const svc2 = await startSvc();
    try {
      await pairedExt(svc2, { tools: { snap: () => { throw Object.assign(new Error("robber tab was closed"), { code: "NO_TAB" }); } } });
      const r = await svc2.run("snap");
      expect(r.code).toBe(1);
      expect(r.errJson.error.code).toBe("NO_TAB");
      expect(r.errJson.error.hint).toContain("robber open");
    } finally { await svc2.stop(); }
  });
});

test("terminal output removes escape and bidi controls from untrusted snapshots", () => {
  const output = renderText("snap", { ...SNAP, title: "hello\x1b]52;c;YQ==\x07", url: "https://x/\x1b[2J", text: "\u202eevil" });
  expect(output).not.toMatch(/[\x1b\x07\u202e]/);
});

describe("carried over from 02/02b", () => {
  test("a command waits for the extension to connect and authenticate", async () => {
    const svc = await startSvc({ ROBBER_EXT_WAIT_MS: "8000" });
    try {
      const first = await pairedExt(svc);
      first.close();
      await until(async () => !(await svc.run("service", "status")).json.authenticated);
      const ping = svc.run("extension", "ping");
      await Bun.sleep(300);
      const e = await fakeExt(svc.port, { secret: first.st.secret }); // the paired extension comes back
      const r = await ping;
      expect(r.code).toBe(0);
      expect(r.json.version).toBe(VERSION);
      e.close();
    } finally { await svc.stop(); }
  });

  test("--version and version in --help --json", async () => {
    expect((await cli(["--version"])).json).toEqual({ version: VERSION });
    expect((await cli(["--version", "--text"])).out.trim()).toBe(`robber ${VERSION}`);
    expect((await cli(["--help", "--json"])).json.version).toBe(VERSION);
  });

  test("missing extension folder: status, help and doctor say `robber extension install`", async () => {
    const env = { ROBBER_HOME: tmpDir(), ROBBER_PORT: String(await freePort()) };
    expect((await cli(["service", "status", "--text"], env)).out).toContain("robber extension install");
    const missing = (await cli(["service", "status"], env)).json;
    expect(missing.extensionInstalled).toBe(false);
    expect(missing.extensionInstallHint).toContain("robber extension install");
    expect((await cli(["--help", "--text"], env)).out).toContain("robber extension install");
    const d = (await cli(["doctor"], env)).json.checks.find((c: any) => c.name === "extension files");
    expect(d.detail).toContain("robber extension install");
    expect((await cli(["extension", "install"], env)).code).toBe(0);
    const installed = (await cli(["service", "status"], env)).json;
    expect(installed.extensionInstalled).toBe(true);
    expect(installed.extensionInstallHint).toBeUndefined();
  });
});
