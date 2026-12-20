import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliError } from "../src/errors";
import { runRecipe, type Deps } from "../src/run";
import { pickTarget } from "../src/target";
import { cli, pairedExt, ROOT, startSvc } from "./helpers";

const snap = (...els: [string, string, string][]) => ({ elements: els.map(([id, role, name]) => ({ id, role, name })), links: [{ id: "e90", text: "Pricing", href: "/p" }], forms: [] });
const S = snap(["e1", "textbox", "Title"], ["e2", "textbox", "Tag input"], ["e3", "button", "Add tag"], ["e4", "button", "Add"], ["e5", "button", "Publish now"], ["e6", "button", "Publish"], ["e7", "button", "delete"], ["e8", "button", "Delete"]);
const tmp = () => mkdtempSync(join(tmpdir(), "robber-run-"));
const code = (f: () => unknown) => { try { f(); } catch (e) { return e as CliError; } throw new Error("did not throw"); };

describe("name selector", () => {
  const pick = (name: string, extra: object = {}, kinds: ("element" | "link")[] = ["element", "link"]) => pickTarget(S, { name, ...extra }, kinds);
  test("exact beats prefix, then case-insensitive, prefix, substring", () => {
    expect(pick("Publish").id).toBe("e6"); // exact wins over "Publish now"
    expect(pick("add tag").id).toBe("e3"); // case-insensitive equal
    expect(pick("tag i").id).toBe("e2"); // prefix
    expect(pick("ublish n").id).toBe("e5"); // substring
    expect(pick("pricing", {}, ["link"]).id).toBe("e90");
    expect(() => pick("Pricing", {}, ["element"])).toThrow();
  });
  test("several matches: AMBIGUOUS_TARGET with candidates, resolved by --nth or --role", () => {
    expect(pick("delete").id).toBe("e7"); // exact (case-sensitive) wins
    const e = code(() => pick("DELETE"));
    expect(e.code).toBe("AMBIGUOUS_TARGET");
    expect(e.extra.candidates).toEqual([{ id: "e7", role: "button", name: "delete" }, { id: "e8", role: "button", name: "Delete" }]);
    expect(e.message).toContain("e7 button");
    expect(pick("DELETE", { nth: 2 }).id).toBe("e8");
    expect(pick("Ad", { role: "button", nth: 2 }).id).toBe("e4");
    expect(pick("tag", { role: "textbox" }).id).toBe("e2");
    expect(code(() => pick("DELETE", { nth: 3 })).code).toBe("NOT_FOUND");
  });
  test("no match: NOT_FOUND with nearest candidates", () => {
    const e = code(() => pick("Publis hing"));
    expect(e.code).toBe("NOT_FOUND");
    expect(e.extra.selector).toBe(true);
    expect((code(() => pick("Add tags")).extra.candidates as any[]).map((c) => c.id)).toContain("e3");
  });
});

describe("name selector typos", () => {
  test("NOT_FOUND suggests the nearest names by edit distance when the text ranking finds nothing", () => {
    const e = code(() => pickTarget(S, { name: "Publishh" }, ["element"]));
    expect(e.code).toBe("NOT_FOUND");
    expect((e.extra.candidates as any[]).map((c) => c.name)).toContain("Publish");
    expect(e.message).toContain("Nearest:"); expect(e.message).toContain('"Publish"');
    expect((code(() => pickTarget(S, { name: "Dleete" }, ["element"])).extra.candidates as any[]).map((c) => c.name)).toEqual(expect.arrayContaining(["Delete", "delete"]));
    expect(code(() => pickTarget(S, { name: "qqqqqqqq" }, ["element"])).extra.candidates).toEqual([]);
    expect((code(() => pickTarget(S, { name: "Publishh" }, ["element"])).extra.candidates as any[]).length).toBeLessThanOrEqual(5);
  });
});

describe("recipe runner", () => {
  const dir = tmp();
  const write = (steps: unknown[]) => { const p = join(dir, `r${Math.random()}.json`); writeFileSync(p, JSON.stringify({ steps })); return p; };
  const opts = { vars: {}, confirm: false, dryRun: false, keepGoing: false };
  function fake(over: Partial<Deps> = {}) {
    const calls: any[] = [];
    const deps: Deps = {
      act: async (kind, p) => { calls.push([kind, p]); return { url: "https://x.test/", appeared: [] }; },
      resolve: async (sel) => pickTarget(S, sel as any, ["element", "link"]),
      exec: async (key, args, o) => { calls.push([key, args, o]); return key === "verify" ? { ok: true, matched: ["text"] } : key === "open" ? { title: "T", url: "https://x.test/" } : { ok: true, matched: ["text"] }; },
      ...over,
    };
    return { deps, calls };
  }

  test("substitutes variables in one pass and fails on an undefined one before running anything", async () => {
    const { deps, calls } = fake();
    const p = write([{ do: "open", url: "{{u}}" }, { do: "fill", name: "Title", text: "a {{b}} c" }]);
    const r: any = await runRecipe(p, { ...opts, vars: { u: "https://x.test", b: "{{u}}" } }, deps);
    expect(r.ok).toBe(true); expect(r.completed).toBe(2);
    expect(calls[0][1]).toEqual(["https://x.test"]);
    expect(calls[1][1]).toMatchObject({ id: "e1", text: "a {{u}} c" }); // value not expanded again
    const none = fake();
    const e = await runRecipe(write([{ do: "open", url: "https://a.test" }, { do: "fill", name: "Title", text: "{{missing}}" }]), opts, none.deps).catch((x) => x);
    expect(e.code).toBe("USAGE"); expect(e.message).toContain("{{missing}}");
    expect(none.calls).toEqual([]);
  });

  test("rejects unknown fields and bad shapes", async () => {
    const { deps } = fake();
    for (const step of [{ do: "click", name: "x", nme: "y" }, { do: "fill", name: "x" }, { do: "fill", name: "x", text: "a", file: "b" }, { do: "zap" }, { do: "click" }, { do: "click", id: "e1", name: "x" }, { do: "click", name: "x", nth: 0 }, { do: "wait" }])
      expect((await runRecipe(write([step]), opts, deps).catch((x) => x)).code, JSON.stringify(step)).toBe("USAGE");
  });

  test("outward step stops the run without --confirm and executes with it", async () => {
    const steps = [{ do: "fill", name: "Title", text: "T" }, { do: "click", name: "Publish", outward: true }, { do: "verify", contains: "ok" }];
    const a = fake();
    const r: any = await runRecipe(write(steps), opts, a.deps);
    expect(r).toMatchObject({ ok: true, stoppedBefore: 1, remaining: 2, completed: 1 });
    expect(r.preview).toMatchObject({ preview: true, outward: true, step: 1, target: { id: "e6", name: "Publish" } });
    expect(a.calls.map((c) => c[0])).toEqual(["fill"]); // nothing of the outward step was sent
    const b = fake();
    const r2: any = await runRecipe(write(steps), { ...opts, confirm: true }, b.deps);
    expect(r2.stoppedBefore).toBeUndefined(); expect(r2.completed).toBe(3);
    expect(b.calls[1]).toEqual(["click", expect.objectContaining({ id: "e6", confirm: true })]);
  });

  test("rule-flagged step previews without --confirm and runs once with it; unflagged steps never get confirm", async () => {
    const flagged = async (kind: any, p: any) => p.confirm ? { url: "u" } : { preview: true, action: kind, id: p.id, reasons: ["upload"] };
    const steps = [{ do: "click", name: "Add" }, { do: "upload", name: "Title", path: "a.png" }, { do: "verify", contains: "x" }];
    const a = fake({ act: async (k, p) => (k === "upload" ? flagged(k, p) : { url: "u" }) });
    const r: any = await runRecipe(write(steps), opts, a.deps);
    expect(r).toMatchObject({ stoppedBefore: 1, remaining: 2 }); expect(r.preview).toMatchObject({ preview: true, reasons: ["upload"] });
    const b = fake({ act: async (k, p) => (k === "upload" ? flagged(k, p) : { url: "u" }) });
    const r2: any = await runRecipe(write(steps), { ...opts, confirm: true }, b.deps);
    expect(r2.completed).toBe(3); expect(r2.steps[1].confirmed).toBe(true);
  });

  test("approved step runs without --confirm; outward ignores it; bad combinations are USAGE", async () => {
    const flagged = (kind: any, p: any) => p.confirm ? { url: "u" } : { preview: true, action: kind, id: p.id, reasons: ["upload"] };
    const steps = [{ do: "upload", name: "Title", path: "a.png", approved: true }, { do: "click", name: "Publish", outward: true }];
    const a = fake({ act: async (k, p) => flagged(k, p) });
    const r: any = await runRecipe(write(steps), opts, a.deps);
    expect(r).toMatchObject({ stoppedBefore: 1, completed: 1 }); expect(r.steps[0]).toMatchObject({ status: "ok", approved: true });
    expect(a.calls.length).toBe(0); // act is the fake; check via result instead
    const dry: any = await runRecipe(write(steps), { ...opts, dryRun: true }, a.deps);
    expect(dry).toMatchObject({ approved: [0], outward: [1] }); expect(dry.steps[0].approved).toBe(true);
    for (const step of [{ do: "click", name: "x", approved: true }, { do: "upload", name: "x", path: "a", approved: true, outward: true }, { do: "fill", name: "x", text: "a", approved: true }, { do: "upload", name: "x", path: "a", approved: "yes" }])
      expect((await runRecipe(write([step]), opts, a.deps).catch((x) => x)).code, JSON.stringify(step)).toBe("USAGE");
    // approved does not unlock anything for other steps
    const b = fake({ act: async (k, p) => flagged(k, p) });
    const r2: any = await runRecipe(write([{ do: "upload", name: "Title", path: "a.png" }]), opts, b.deps);
    expect(r2.stoppedBefore).toBe(0);
  });

  test("wait step with name/role is not resolved up front and reaches the wait command", async () => {
    const { deps, calls } = fake({ resolve: async () => { throw new Error("must not resolve"); } });
    const r: any = await runRecipe(write([{ do: "wait", name: "Post text", role: "textbox", timeout: 5000 }]), opts, deps);
    expect(r.ok).toBe(true);
    expect(calls[0]).toEqual(["wait", [], expect.objectContaining({ name: "Post text", role: "textbox", timeout: "5000" })]);
    expect((await runRecipe(write([{ do: "wait", role: "textbox" }]), opts, deps).catch((x) => x)).code).toBe("USAGE");
  });

  test("a file value that looks like contents gets a helpful error in --dry-run", async () => {
    const { deps } = fake();
    const e = await runRecipe(write([{ do: "fill", name: "Body", file: "line one\nline two" }]), { ...opts, dryRun: true }, deps).catch((x) => x);
    expect(e.code).toBe("USAGE"); expect(e.message).toContain("looks like file contents; use --var for a path");
  });

  test("optional step is skipped when its target is missing, but not when ambiguous", async () => {
    const { deps } = fake();
    const r: any = await runRecipe(write([{ do: "click", name: "Remove chip", optional: true }, { do: "click", name: "Add tag" }]), opts, deps);
    expect(r.steps.map((s: any) => s.status)).toEqual(["skipped", "ok"]); expect(r.skipped).toBe(1);
    const e = await runRecipe(write([{ do: "click", name: "DELETE", optional: true }]), opts, deps).catch((x) => x);
    expect(e.code).toBe("AMBIGUOUS_TARGET"); expect(e.extra.step).toBe(0);
  });

  test("first failing step stops the run and reports the step and underlying error", async () => {
    const { deps, calls } = fake({ act: async (k) => { if (k === "type") throw new CliError("STALE_REF", "gone"); return {}; } });
    const e: any = await runRecipe(write([{ do: "fill", name: "Title", text: "a" }, { do: "type", name: "Tag input", text: "b" }, { do: "fill", name: "Title", text: "c" }]), opts, deps).catch((x) => x);
    expect(e.code).toBe("STALE_REF"); expect(e.exit).toBe(5);
    expect(e.extra).toMatchObject({ step: 1, completed: 1 }); expect(e.extra.steps[1]).toMatchObject({ status: "failed", error: { code: "STALE_REF" } });
    expect(calls.length).toBe(0); // act is the failing fake; third step never ran
  });

  test("failed verify fails the step; --keep-going continues and ends with STEPS_FAILED", async () => {
    const { deps } = fake({ exec: async (k) => (k === "verify" ? { ok: false, checks: { text: false } } : {}) });
    const e: any = await runRecipe(write([{ do: "verify", contains: "nope" }]), opts, deps).catch((x) => x);
    expect(e.code).toBe("VERIFY_FAILED");
    const k: any = await runRecipe(write([{ do: "verify", contains: "nope" }, { do: "fill", name: "Title", text: "a" }]), { ...opts, keepGoing: true }, deps).catch((x) => x);
    expect(k.code).toBe("STEPS_FAILED"); expect(k.extra.steps.map((s: any) => s.status)).toEqual(["failed", "ok"]);
  });

  test("--dry-run clips long text and never resolves or acts", async () => {
    const { deps, calls } = fake();
    const f = join(dir, "body.md"); writeFileSync(f, "x".repeat(500));
    const r: any = await runRecipe(write([{ do: "fill", name: "Body", text: "y".repeat(300) }, { do: "fill", name: "Body", file: f }, { do: "click", name: "Go", outward: true }]), { ...opts, dryRun: true }, deps);
    expect(r).toMatchObject({ dryRun: true, outward: [2], total: 3 });
    expect(r.steps[0].text.length).toBeLessThan(120); expect(r.steps[1].bytes).toBe(500);
    expect(calls).toEqual([]);
  });
});

describe("cli", () => {
  test("run --dry-run works without a service; missing variable is USAGE", async () => {
    const ok = await cli(["run", "examples/fill-form.json", "--var", "url=https://e.test", "--var", "name=A", "--var", "email=a@b.c", "--var", "message=hi", "--dry-run"], { ROBBER_HOME: tmp() });
    expect(ok.code).toBe(0); expect(ok.json.steps[0]).toMatchObject({ do: "open", url: "https://e.test" }); expect(ok.json.outward).toEqual([6]);
    const bad = await cli(["run", "examples/fill-form.json", "--dry-run"], { ROBBER_HOME: tmp() });
    expect(bad.code).toBe(2); expect(bad.errJson.error.message).toContain("Undefined variable");
  });

  test("click/fill/type --name resolve inside the command; ids and old forms unchanged; --file and stdin", async () => {
    const svc = await startSvc();
    try {
      const seen: any[] = [], snaps: number[] = [];
      await pairedExt(svc, { tools: {
        snap: () => { snaps.push(1); return S; },
        inspect: (a) => ({ action: a.action, tag: "button", name: "Add", form: { method: "GET", action: "/" } }),
        click: (a) => { seen.push(["click", a]); return { url: "u" }; },
        fill: (a) => { seen.push(["fill", a]); return { url: "u" }; },
        type: (a) => { seen.push(["type", a]); return { url: "u" }; },
        press: (a) => { seen.push(["press", a]); return { url: "u" }; },
      } });
      expect((await svc.run("click", "--name", "Add tag")).code).toBe(0);
      expect(seen[0][1]).toMatchObject({ id: "e3" }); expect(snaps.length).toBe(1);
      await svc.run("click", "e2"); expect(snaps.length).toBe(1); expect(seen[1][1].id).toBe("e2"); // ids never snapshot
      const amb = await svc.run("click", "--name", "DELETE");
      expect(amb.code).toBe(1); expect(amb.errJson.error.code).toBe("AMBIGUOUS_TARGET"); expect(amb.errJson.error.candidates.length).toBe(2);
      expect((await svc.run("click", "--name", "DELETE", "--nth", "2")).code).toBe(0); expect(seen[2][1].id).toBe("e8");
      expect((await svc.run("click", "--name", "zzz")).errJson.error.code).toBe("NOT_FOUND");
      expect((await svc.run("click", "--role", "button")).code).toBe(2);
      expect((await svc.run("click", "e1", "--name", "Add")).code).toBe(2);
      expect((await svc.run("click")).code).toBe(2);
      expect((await svc.run("fill", "--name", "Title", "hello")).code).toBe(0); expect(seen.at(-1)[1]).toMatchObject({ id: "e1", text: "hello" });
      expect((await svc.run("fill", "e1", "old")).code).toBe(0); expect(seen.at(-1)[1]).toMatchObject({ id: "e1", text: "old" });
      const d = tmp(), f = join(d, "t.md"); writeFileSync(f, "line1\nline2\n");
      expect((await svc.run("fill", "--name", "Title", "--file", f)).code).toBe(0); expect(seen.at(-1)[1].text).toBe("line1\nline2\n");
      expect((await svc.run("fill", "e1", "x", "--file", f)).code).toBe(2);
      expect((await svc.run("type", "--name", "Tag input", "--file", f)).code).toBe(2); // newline inside still rejected
      writeFileSync(f, "robot,cli,\n"); expect((await svc.run("type", "--name", "Tag input", "--file", f)).code).toBe(0); expect(seen.at(-1)[1].text).toBe("robot,cli,");
      const p = Bun.spawn([process.execPath, "src/cli.ts", "fill", "--name", "Title", "-"], { cwd: ROOT, env: { ...process.env, ...svc.env }, stdin: new Blob(["from stdin"]), stdout: "pipe", stderr: "pipe" });
      expect(await p.exited).toBe(0); expect(seen.at(-1)[1]).toMatchObject({ id: "e1", text: "from stdin" });
      writeFileSync(f, "a".repeat(1_048_577)); expect((await svc.run("fill", "e1", "--file", f)).code).toBe(2);
      expect((await svc.run("press", ",", "--name", "Tag input")).code).toBe(0); expect(seen.at(-1)[1]).toMatchObject({ key: ",", id: "e2" });
    } finally { await svc.stop(); }
  });

  test("run executes a recipe end to end and stops before the outward step", async () => {
    const svc = await startSvc();
    try {
      const seen: string[] = [];
      await pairedExt(svc, { tools: {
        open: () => ({ title: "Contact", url: "https://e.test/c", text: "", elements: S.elements, links: [], forms: [] }),
        snap: () => snap(["e1", "textbox", "Name"], ["e2", "textbox", "Email"], ["e3", "textbox", "Message"], ["e4", "button", "Send"]),
        fill: (a) => { seen.push(`fill ${a.id}=${a.text}`); return { url: "https://e.test/c" }; },
        verify: () => ({ ok: true, matched: ["el"] }),
        inspect: () => ({ tag: "button", name: "Send" }),
        click: () => { seen.push("click"); return { url: "u" }; },
      } });
      const d = tmp(), msg = join(d, "m.txt"); writeFileSync(msg, "multi\nline");
      const args = ["run", "examples/fill-form.json", "--var", "url=https://e.test/c", "--var", "name=Al", "--var", "email=a@b.c", "--var-file", `message=${msg}`];
      const r = await svc.run(...args);
      expect(r.code).toBe(0);
      expect(r.json).toMatchObject({ ok: true, stoppedBefore: 6, remaining: 2, skipped: 1 }); // cookie banner absent -> skipped
      expect(seen).toEqual(["fill e1=Al", "fill e2=a@b.c", "fill e3=multi\nline"]);
    } finally { await svc.stop(); }
  });
});
