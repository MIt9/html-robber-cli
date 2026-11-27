import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const ROOT = join(import.meta.dir, "..");

export async function freePort() {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const p = s.port as number;
  await s.stop(true);
  return p;
}

export const tmpDir = () => mkdtempSync(join(tmpdir(), "robber-"));

export async function cli(args: string[], env: Record<string, string> = {}) {
  const p = Bun.spawn([process.execPath, "src/cli.ts", ...args], {
    cwd: ROOT,
    env: { ...process.env, ROBBER_CLI_FORMAT: "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  const parse = (s: string) => { try { return JSON.parse(s); } catch { return undefined; } };
  return { code, out, err, json: parse(out), errJson: parse(err) };
}

// Real service in a child process on a throwaway dir + port. Retries if a parallel test steals the port.
export async function startSvc() {
  let last = "";
  for (let i = 0; i < 3; i++) {
    const dir = tmpDir(), port = await freePort();
    const env = { ROBBER_HOME: dir, ROBBER_PORT: String(port) };
    const run = (...a: string[]) => cli(a, env);
    const r = await run("service", "start");
    if (r.code === 0) return { dir, port, env, run, stop: async () => { await run("service", "stop"); rmSync(dir, { recursive: true, force: true }); } };
    last = r.err;
    rmSync(dir, { recursive: true, force: true });
  }
  throw new Error(`service start failed: ${last}`);
}
