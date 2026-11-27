import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VERSION } from "../src/config";
import { pinnedId } from "../src/ext";

export { VERSION };

export const ROOT = join(import.meta.dir, "..");
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until(fn: () => unknown, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (await fn()) return;
  throw new Error("until: timed out");
}

// Fake extension over the real /ext WebSocket. Default origin = the pinned ID of the bundled manifest.
export async function fakeExt(port: number, o: { version?: string | null; origin?: string } = {}) {
  const { version = VERSION, origin = `chrome-extension://${pinnedId()}` } = o;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ext`, { headers: { Origin: origin } } as any);
  const received: any[] = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    received.push(m);
    if (m.type === "ping") ws.send('{"type":"pong"}');
  };
  await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error("ws refused")); });
  if (version !== null) {
    ws.send(JSON.stringify({ type: "hello", version, extensionId: "fake" }));
    await until(() => received.some((m) => m.type === "hello" || m.type === "reject"));
  }
  return { ws, received, close: () => ws.close() };
}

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
