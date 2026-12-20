import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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

const proto = require("../extension/protocol.js");
type Tool = (args: any) => unknown;
// Direct RPC `call` (no CLI command exists for test-only tools); resolves to {result} or {error}.
export async function rpcCall(svc: { dir: string; port: number }, tool: string, timeoutMs?: number) {
  const { rpc } = await import("../src/client");
  return rpc("call", { tool, timeoutMs }, { dir: svc.dir, port: svc.port }).then((result: unknown) => ({ result, error: undefined as any }), (error: any) => ({ result: undefined, error }));
}
export const DEFAULT_TOOLS: Record<string, Tool> = { ping: () => ({ version: VERSION, tabs: 3 }) };

// Fake extension over the real /ext WebSocket, driven by the real extension/protocol.js (handshake, pairing, call gate).
// Default origin = the pinned ID of the bundled manifest. `secret` = previously paired, `code` = pair now.
// `port` in the transcript defaults to the socket port (override to simulate a relay).
export async function fakeExt(port: number, o: { version?: string | null; origin?: string; secret?: string | null; code?: string | null; tools?: Record<string, Tool>; transcriptPort?: number } = {}) {
  const { version = VERSION, origin = `chrome-extension://${pinnedId()}`, tools = DEFAULT_TOOLS } = o;
  const st: any = { version, port: o.transcriptPort ?? port, nonce: proto.newNonce(), secret: o.secret ?? null, code: o.code ? proto.normCode(o.code) : null, ns: null, trusted: false, authed: false, blocked: false };
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ext`, { headers: { Origin: origin } } as any);
  const received: any[] = [], sent: any[] = [], stored: Record<string, any> = {}, calls: any[] = [];
  const send = (m: unknown) => { sent.push(m); ws.send(JSON.stringify(m)); };
  let chain = Promise.resolve();
  ws.onmessage = (e) => {
    chain = chain.then(async () => {
      const m = JSON.parse(String(e.data));
      received.push(m);
      const fx = await proto.onServerMessage(m, st);
      Object.assign(st, fx.state ?? {});
      Object.assign(stored, fx.set ?? {});
      if (fx.send) send(fx.send);
      if (fx.run) {
        calls.push(fx.run);
        const { id, tool, args } = fx.run;
        // not awaited: a held tool must not block later messages (like background.js)
        void (async () => { try { send({ id, result: await tools[tool]!(args) }); } catch (err: any) { send({ id, error: String(err?.message ?? err), ...(err?.code && { code: err.code }), ...(err?.host && { host: err.host }) }); } })();
      }
    });
  };
  await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error("ws refused")); });
  if (version !== null) {
    send(proto.helloMsg(st, "fake"));
    await until(() => received.some((m) => m.type === "hello" || m.type === "reject"));
    await until(() => stored.robber_auth && !["pairing", "proving"].includes(stored.robber_auth));
  }
  return { ws, send, received, sent, stored, calls, st, close: () => ws.close() };
}

// `extension pair` + a fake extension that pastes the code. Returns the extension (st.secret = the paired secret).
export async function pairedExt(svc: { port: number; run: (...a: string[]) => Promise<any> }, o: Parameters<typeof fakeExt>[1] = {}) {
  const r = await svc.run("extension", "pair");
  if (r.code !== 0) throw new Error(`pair failed: ${r.err}`);
  const e = await fakeExt(svc.port, { ...o, code: r.json.code });
  if (e.stored.robber_auth !== "ok") throw new Error(`pairing did not complete: ${e.stored.robber_auth}`);
  return e;
}

export async function freePort() {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const p = s.port as number;
  await s.stop(true);
  return p;
}

export const readPid = (dir: string) => Number(readFileSync(join(dir, "service.pid"), "utf8"));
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
// extra: e.g. ROBBER_TEST_TOOLS=1 (adds the side-effect tool testWrite), ROBBER_QUEUE_WAIT_MS.
export async function startSvc(extra: Record<string, string> = {}) {
  let last = "";
  for (let i = 0; i < 3; i++) {
    const dir = tmpDir(), port = await freePort();
    const env = { ROBBER_HOME: dir, ROBBER_PORT: String(port), ROBBER_EXT_WAIT_MS: "0", ROBBER_START_WAIT_MS: "0", ...extra }; // no 10 s wait for an extension that never comes
    const run = (...a: string[]) => cli(a, env);
    const r = await run("service", "start");
    if (r.code === 0) return { dir, port, env, run, stop: async () => { await run("service", "stop"); rmSync(dir, { recursive: true, force: true }); } };
    last = r.err;
    rmSync(dir, { recursive: true, force: true });
  }
  throw new Error(`service start failed: ${last}`);
}
