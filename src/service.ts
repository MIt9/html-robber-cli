import { chmodSync, existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { isServicePid, OWN_HEADER, portInUse, PROOF_HEADER, proof, readNum } from "./client";
import { ensureDir, VERSION, type Cfg } from "./config";
import { CliError } from "./errors";

const sleepSync = (ms: number) => Bun.sleepSync(ms);

// ponytail: pidfile lock; two starters recovering the same stale lock at the same instant can both win. Upgrade to flock if that ever bites.
// Single owner of the state dir via pidfile. Stale (dead or reused pid) is replaced; empty = another starter mid-write, wait.
function acquireLock(file: string) {
  for (let i = 0; i < 20; i++) {
    try { writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 }); return; } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
      const pid = readNum(file);
      if (!pid) { sleepSync(25); continue; }
      if (pid !== process.pid && isServicePid(pid)) throw new CliError("ALREADY_RUNNING", `Service already running (pid ${pid}).`, "Use `robber service status` or `robber service stop`.", { pid });
      try { unlinkSync(file); } catch { /* another starter removed it */ }
    }
  }
  throw new CliError("ALREADY_RUNNING", "Cannot take the service lock.", "Another `robber service start` is in progress; retry.");
}

const rm = (f: string) => { try { unlinkSync(f); } catch { /* gone */ } };
const rmIfMine = (f: string) => { if (readNum(f) === process.pid) rm(f); };

function loadToken(file: string) {
  let t = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  if (t.length < 32) { t = randomBytes(32).toString("hex"); writeFileSync(file, t, { mode: 0o600 }); }
  chmodSync(file, 0o600);
  return Buffer.from(t);
}

export async function startService(cfg: Cfg) {
  const created = !existsSync(cfg.dir);
  ensureDir(cfg.dir);
  if (!created && (statSync(cfg.dir).mode & 0o077)) console.error(`[robber] warning: state dir ${cfg.dir} is accessible by other users; robber expects mode 700 (see \`robber doctor\`).`);
  const pidFile = join(cfg.dir, "service.pid"), portFile = join(cfg.dir, "service.port");
  acquireLock(pidFile);
  const token = loadToken(join(cfg.dir, "token")), tokenStr = token.toString();
  const authorized = (req: Request) => {
    const got = Buffer.from((req.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
    return got.length === token.length && timingSafeEqual(got, token);
  };

  let resolveStopped!: () => void;
  const stopped = new Promise<void>((r) => (resolveStopped = r));
  const headers = { [OWN_HEADER]: VERSION, "content-type": "application/json" };
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers });

  const methods: Record<string, (p: any) => unknown> = {
    status: () => ({ running: true, version: VERSION, port: cfg.port, pid: process.pid, connected: false }),
    stop: () => { setTimeout(() => void stop(), 10); return { stopped: true }; },
  };

  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: cfg.port,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname !== "/rpc") return reply({ ok: false, error: { code: "NOT_FOUND", message: "Unknown path" } }, 404);
        if (req.method === "GET") { // unauthenticated probe; with ?nonce= also proves token knowledge without revealing it
          const nonce = url.searchParams.get("nonce");
          const res = reply({ service: "robber", version: VERSION });
          if (nonce && /^[0-9a-f]{32}$/.test(nonce)) res.headers.set(PROOF_HEADER, proof(tokenStr, nonce));
          return res;
        }
        if (!authorized(req)) return reply({ ok: false, error: { code: "UNAUTHORIZED", message: "Bad token" } }, 401);
        let body: any;
        try { body = await req.json(); } catch { return reply({ ok: false, error: { code: "USAGE", message: "Body must be JSON" } }, 400); }
        const fn = Object.hasOwn(methods, body?.method) ? methods[body.method] : undefined;
        if (!fn) return reply({ ok: false, error: { code: "USAGE", message: `Unknown method ${body?.method}` } }, 400);
        try { return reply({ ok: true, result: await fn(body.params ?? {}) }); } catch (e) {
          const err = e instanceof CliError ? e : new CliError("INTERNAL", String((e as Error)?.message ?? e));
          return reply({ ok: false, ...err.toJSON() });
        }
      },
    });
  } catch (e: any) {
    rmIfMine(pidFile);
    if (e?.code === "EADDRINUSE") throw portInUse(cfg.port);
    throw e;
  }
  writeFileSync(portFile, String(cfg.port), { mode: 0o600 });

  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    await server.stop(true);
    rm(portFile);
    rmIfMine(pidFile);
    resolveStopped();
  }
  return { stop, stopped };
}
