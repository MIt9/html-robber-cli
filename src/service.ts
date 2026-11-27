import { chmodSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { isServicePid, OWN_HEADER, portInUse, PROOF_HEADER, proof, readNum } from "./client";
import { ensureDir, VERSION, type Cfg } from "./config";
import { CliError } from "./errors";
import { compatible, pinnedId } from "./ext";
import { mac, macOk, NONCE_RE, PairCode } from "./pair";
import { FINAL, Queue, view, type Job, type Kind } from "./queue";
import type { ServerWebSocket } from "bun";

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

// Pairing secret shared with the extension: 32 random bytes as hex, file 600. Absent/garbled = not paired.
const loadSecret = (f: string) => {
  try { const s = readFileSync(f, "utf8").trim(); if (/^[0-9a-f]{64}$/.test(s)) { chmodSync(f, 0o600); return s; } } catch { /* none */ }
  return null;
};
const saveSecret = (f: string, s: string) => { const tmp = `${f}.tmp`; rm(tmp); writeFileSync(tmp, s, { mode: 0o600 }); renameSync(tmp, f); };

// Tools the extension runs; kind decides what happens to an interrupted job (see queue.ts).
const TOOLS: Record<string, { kind: Kind; timeout: number }> = { ping: { kind: "read", timeout: 10_000 } };
const QUEUE_WAIT_MS = 60_000; // a caller waits at most this long for its job to start
class Interrupted extends Error {}

type Peer = { hello: boolean; version: string | null; ok: boolean; ne: string | null; ns: string; auth: "none" | "failed" | "ok"; pairTried: boolean };
type Sock = ServerWebSocket<Peer>;

export async function startService(cfg: Cfg) {
  const created = !existsSync(cfg.dir);
  ensureDir(cfg.dir);
  if (!created && (statSync(cfg.dir).mode & 0o077)) console.error(`[robber] warning: state dir ${cfg.dir} is accessible by other users; robber expects mode 700 (see \`robber doctor\`).`);
  const pidFile = join(cfg.dir, "service.pid"), portFile = join(cfg.dir, "service.port"), secretFile = join(cfg.dir, "ext-secret");
  acquireLock(pidFile);
  const token = loadToken(join(cfg.dir, "token")), tokenStr = token.toString();
  const authorized = (req: Request) => {
    const got = Buffer.from((req.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
    return got.length === token.length && timingSafeEqual(got, token);
  };
  let q: Queue;
  try { q = new Queue(join(cfg.dir, "queue.db")); q.recover(); } catch (e) { rmIfMine(pidFile); throw e; }
  let secret = loadSecret(secretFile);
  const pairCode = new PairCode();

  let resolveStopped!: () => void;
  const stopped = new Promise<void>((r) => (resolveStopped = r));
  const headers = { [OWN_HEADER]: VERSION, "content-type": "application/json" };
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers });

  // /ext accepts exactly chrome-extension://<id pinned by the bundled manifest key>; no key = nothing connects.
  // ponytail: the Origin header stops web pages, not local processes (they can forge it); pairing + challenge-response below is what stops them.
  let pinned: string | null = null;
  try { pinned = pinnedId(); } catch { /* unreadable bundle: fail closed */ }
  if (!pinned) console.error("[robber] warning: bundled extension manifest has no key; /ext refuses every connection");

  // `ext` = the socket shown in status and used for jobs. An authenticated one is replaced only by another that authenticates.
  let ext: Sock | null = null;
  const authed = () => !!ext && ext.data.ok && ext.data.auth === "ok";
  const send = (ws: Sock, m: unknown) => ws.send(JSON.stringify(m));
  function promote(ws: Sock) {
    if (ext === ws) return;
    const old = ext;
    ext = ws;
    if (old) { failPending(old, "extension replaced by a newer connection while the job was running"); old.close(); }
  }
  const hexMac = (key: string, label: string, d: Peer) => mac(key, label, cfg.port, d.ne!, d.ns).toString("hex");

  function onExtMessage(ws: Sock, raw: string) {
    let msg: any;
    try { msg = JSON.parse(raw); } catch { return; }
    const d = ws.data;
    switch (msg?.type) {
      case "hello": { // once per socket; our nonce + (when paired) our proof go back with hello/reject
        if (d.hello) return;
        d.hello = true;
        d.version = typeof msg.version === "string" ? msg.version : null;
        d.ok = compatible(d.version, VERSION);
        d.ne = typeof msg.nonce === "string" && NONCE_RE.test(msg.nonce) ? msg.nonce : null;
        const p = { nonce: d.ns, paired: !!secret, ...(secret && d.ne && { proof: hexMac(secret, "svc", d) }) };
        // Rejected sockets stay open so `extension reload` can still reach an old extension.
        return send(ws, d.ok ? { type: "hello", version: VERSION, ...p } : { type: "reject", reason: "version_mismatch", serverVersion: VERSION, ...p });
      }
      case "auth": { // one attempt per socket
        if (!d.ok || !d.ne || d.auth !== "none" || !secret) return;
        if (!macOk(msg.proof, mac(secret, "ext", cfg.port, d.ne, d.ns))) { d.auth = "failed"; return send(ws, { type: "authFailed" }); }
        d.auth = "ok";
        promote(ws);
        send(ws, { type: "ready" });
        return kick();
      }
      case "pair": { // one attempt per socket; proof keyed by the code, the code itself is never sent
        if (!d.ok || !d.ne || d.auth === "ok" || d.pairTried) return;
        d.pairTried = true;
        let key = "";
        const r = pairCode.take((k) => macOk(msg.proof, mac(k, "pair-ext", cfg.port, d.ne!, d.ns)) && !!(key = k));
        if (r !== "ok") return send(ws, { type: "pairFailed", reason: r === "bad" || r === "burned" ? "bad_code" : r === "expired" ? "expired" : "no_code" });
        const raw = randomBytes(32), ks = mac(key, "pair-key", cfg.port, d.ne, d.ns);
        secret = raw.toString("hex");
        saveSecret(secretFile, secret);
        d.auth = "ok";
        promote(ws);
        send(ws, { type: "paired", proof: hexMac(key, "pair-svc", d), box: Buffer.from(raw.map((b, i) => b ^ ks[i]!)).toString("hex") });
        return kick();
      }
      default: { // tool reply {id, result|error}: only from the authenticated socket that got the call
        const p = typeof msg?.id === "number" ? pending.get(msg.id) : undefined;
        if (!p || p.ws !== ws || !authed()) return;
        pending.delete(msg.id);
        if (msg.error === undefined) p.resolve(msg.result);
        else p.reject(new CliError("EXTENSION_ERROR", String(msg.error)));
      }
    }
  }

  // ---- worker: ONE job at a time, so the browser never runs two things at once ----
  let seq = 0, working = false, stopping = false, idle: (() => void) | null = null;
  const pending = new Map<number, { ws: Sock; resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const waiters = new Map<number, ((j: Job) => void)[]>();
  function failPending(ws: Sock | null, why: string) {
    for (const [id, p] of pending) if (!ws || p.ws === ws) { pending.delete(id); p.reject(new Interrupted(why)); }
  }
  function notify(j: Job) {
    if (!FINAL.has(j.state)) return;
    for (const w of waiters.get(j.id) ?? []) w(j);
    waiters.delete(j.id);
  }
  // ponytail: on TIMEOUT the extension may still be busy with that tool when the next job is sent; make tools abortable (ticket 03+) if that bites.
  function call(ws: Sock, job: Job) {
    const id = ++seq;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new CliError("TIMEOUT", `${job.tool}: no answer from the extension within ${job.timeoutMs} ms`)); }, job.timeoutMs);
      pending.set(id, { ws, resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      send(ws, { id, tool: job.tool, args: job.args });
    });
  }
  async function runJob(job: Job) {
    const ws = ext!;
    if (!q.start(job.id)) return;
    let j: Job;
    try { j = q.finish(job.id, await call(ws, job)); } catch (e: any) {
      j = e instanceof Interrupted ? q.interrupt(job.id, e.message) : q.fail(job.id, e instanceof CliError ? e.code : "EXTENSION_ERROR", String(e?.message ?? e));
    }
    notify(j);
  }
  async function pump() {
    if (working || stopping) return;
    working = true;
    try {
      while (!stopping && authed()) {
        const job = q.next();
        if (!job) break;
        await runJob(job);
      }
    } finally { working = false; idle?.(); }
  }
  const kick = () => { pump().catch((e) => console.error(`[robber] worker: ${e?.stack ?? e}`)); };

  // Resolves with the final job; a job that has not started by the deadline is cancelled with TIMEOUT.
  const waitFor = (id: number, ms: number) => new Promise<Job>((res) => {
    const timer = setTimeout(() => { if (stopping) return; const c = q.cancel(id, "TIMEOUT", `not started within ${Math.round(ms / 1000)} s (extension busy or disconnected)`); if (c) notify(c); }, ms);
    waiters.set(id, [...(waiters.get(id) ?? []), (j) => { clearTimeout(timer); res(j); }]);
  });
  const jobError = (j: Job) => {
    const extra = { jobId: j.id };
    if (j.code === "TIMEOUT") return new CliError("TIMEOUT", `Job ${j.id}: ${j.error}`, j.state === "unverified" ? "It may have run: check the page before retrying." : "Retry; if it repeats run `robber doctor`.", extra);
    if (j.state === "cancelled") return new CliError("CANCELLED", `Job ${j.id} was cancelled.`, `See \`robber queue show ${j.id}\`.`, extra);
    if (j.state === "unverified") return new CliError("UNVERIFIED", `Job ${j.id}: ${j.error}`, "It may have run: check the page before retrying.", extra);
    return new CliError(j.code ?? "EXTENSION_ERROR", `Job ${j.id}: ${j.error ?? j.state}`, undefined, extra);
  };
  function notReady() {
    const d = ext?.data;
    if (!d?.hello) return new CliError("NOT_CONNECTED", "Extension not connected.", "Open Chrome with robber bridge enabled (`robber extension install` shows how), check the port in its popup, then pair it: `robber extension pair`.");
    if (!d.ok) return new CliError("VERSION_MISMATCH", `Extension v${d.version ?? "?"} does not match service v${VERSION} (same major.minor required).`, "Run `robber extension install`, then `robber extension reload`.");
    return new CliError("NOT_CONNECTED", d.auth === "failed" ? "Extension failed authentication." : "Extension connected but not paired.", "Run `robber extension pair` and paste the code into the robber bridge popup.");
  }
  const jobId = (p: any) => { const n = Number(p.id); if (!Number.isInteger(n) || n < 1) throw new CliError("USAGE", "Job id must be a positive integer"); return n; };
  const found = (id: number) => q.get(id) ?? (() => { throw new CliError("NOT_FOUND", `No job ${id}.`, "See `robber queue list`."); })();

  const methods: Record<string, (p: any) => unknown> = {
    // extensionId is proven by the Origin check, never the self-declared hello.extensionId.
    status: () => {
      const d = ext?.data;
      return {
        running: true, version: VERSION, port: cfg.port, pid: process.pid,
        connected: !!d?.hello, extension: d?.version ?? null, extensionId: d?.hello ? pinned : null, compatible: !!d?.ok, expectedExtensionId: pinned,
        paired: !!secret, authenticated: authed(), auth: !d?.hello ? null : d.auth === "ok" ? "ok" : d.auth === "failed" ? "failed" : "not_paired",
        queue: q.counts(),
      };
    },
    reloadExtension: () => {
      if (!ext?.data.hello) throw new CliError("NOT_CONNECTED", "Extension not connected.", "Open Chrome with robber bridge enabled (`robber extension install` shows how) and check the port in its popup matches `robber service status`.");
      send(ext, { type: "reload" }); // the extension obeys only after this service proved the secret
      return { sent: true };
    },
    pair: () => {
      const c = pairCode.issue(); // replaces any previous code
      return { code: c.code, expiresAt: new Date(c.expiresAt).toISOString(), paired: !!secret };
    },
    unpair: () => {
      const was = !!secret;
      rm(secretFile); secret = null; pairCode.clear();
      if (ext) { failPending(ext, "extension unpaired while the job was running"); ext.close(); } // reconnects and sees paired:false
      return { unpaired: true, wasPaired: was };
    },
    call: async (p) => {
      const t = Object.hasOwn(TOOLS, p.tool) ? TOOLS[p.tool]! : null;
      if (!t) throw new CliError("USAGE", `Unknown tool ${p.tool}`);
      const timeoutMs = p.timeoutMs ?? t.timeout;
      if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 600_000) throw new CliError("USAGE", "timeout must be 100..600000 ms");
      if (!authed()) throw notReady();
      const job = q.enqueue(p.tool, p.args ?? {}, t.kind, timeoutMs);
      kick();
      const j = await waitFor(job.id, timeoutMs + QUEUE_WAIT_MS);
      if (j.state === "done") return j.result;
      throw jobError(j);
    },
    queue: (p) => {
      if (p.op === "list") return { jobs: q.list(p.state).map(view), counts: q.counts() };
      const id = jobId(p), j = found(id);
      if (p.op === "show") return view(j);
      if (p.op === "cancel") {
        const c = q.cancel(id);
        if (!c) throw new CliError("INVALID_STATE", `Job ${id} is ${j.state}; only queued jobs can be cancelled.`, "See `robber queue list`.");
        notify(c);
        return view(c);
      }
      throw new CliError("USAGE", `Unknown queue op ${p.op}`);
    },
    stop: () => { setTimeout(() => void stop(), 10); return { stopped: true }; },
  };

  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve<Peer, never>({
      hostname: "127.0.0.1",
      port: cfg.port,
      async fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === "/ext") {
          if (!pinned || req.headers.get("origin") !== `chrome-extension://${pinned}`) return reply({ ok: false, error: { code: "FORBIDDEN", message: "Origin not allowed" } }, 403);
          const data: Peer = { hello: false, version: null, ok: false, ne: null, ns: randomBytes(16).toString("hex"), auth: "none", pairTried: false };
          return srv.upgrade(req, { data }) ? undefined : reply({ ok: false, error: { code: "USAGE", message: "WebSocket upgrade required" } }, 400);
        }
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
      websocket: {
        idleTimeout: 120, // the service pings every 20 s
        // A newcomer replaces an unauthenticated socket at once (e.g. extension reloaded); an authenticated one only when it authenticates too.
        open(ws) { if (!authed()) promote(ws); },
        message(ws, data) { onExtMessage(ws, String(data)); },
        close(ws) {
          failPending(ws, "extension disconnected while the job was running");
          if (ext === ws) ext = null;
        },
      },
    });
  } catch (e: any) {
    q.close();
    rmIfMine(pidFile);
    if (e?.code === "EADDRINUSE") throw portInUse(cfg.port);
    throw e;
  }
  writeFileSync(portFile, String(cfg.port), { mode: 0o600 });
  const ping = setInterval(() => ext?.send('{"type":"ping"}'), 20_000); // keeps the MV3 service worker awake

  async function stop() {
    if (stopping) return;
    stopping = true;
    clearInterval(ping);
    failPending(null, "service stopped while the job was running"); // read-only -> requeued, side effect -> unverified
    if (working) await new Promise<void>((r) => { idle = r; setTimeout(r, 1000); });
    await server.stop(true);
    q.close();
    rm(portFile);
    rmIfMine(pidFile);
    resolveStopped();
  }
  return { stop, stopped };
}
