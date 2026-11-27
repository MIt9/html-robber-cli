import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pairedExt, startSvc } from "./helpers";

test("trace export returns a bounded redacted scenario and can write it to a file", async () => {
  const svc = await startSvc();
  const dir = mkdtempSync(join(tmpdir(), "robber-trace-"));
  try {
    await pairedExt(svc, { tools: { ping: () => ({ ok: true, token: "s3cr3t-value", note: "plain" }) } });
    expect((await svc.run("extension", "ping")).code).toBe(0);
    const trace = await svc.run("trace", "export");
    expect(trace.code).toBe(0);
    expect(trace.json.version).toBe(1);
    expect(trace.json.steps.length).toBeGreaterThan(0);
    expect(JSON.stringify(trace.json)).not.toContain("s3cr3t-value");
    const out = join(dir, "scenario.json");
    const written = await svc.run("trace", "export", "--host", "example.com", "--out", out);
    expect(written.json.steps).toBeGreaterThan(0);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(readFileSync(out, "utf8")).not.toContain("s3cr3t-value");
  } finally { await svc.stop(); }
});
