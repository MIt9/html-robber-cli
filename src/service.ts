import { chmodSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { basename, join } from "node:path";
import { isServicePid, OWN_HEADER, portInUse, PROOF_HEADER, proof, readNum } from "./client";
import { ensureDir, layaRouterSource, layaThresholdSource, VERSION, type Cfg } from "./config";
import { CliError } from "./errors";
import { compatible, pinnedId } from "./ext";
import { findElements } from "./find";
import { planFormFill } from "./form";
import { groupEndpoints } from "./endpoints";
import { redactJson, redactRecord } from "./redact";
import { clearSite, enrichSiteEndpoints, enrichSiteSnapshot, siteView } from "./site";
import { exportTrace } from "./trace";
import { mac, macOk, NONCE_RE, PairCode } from "./pair";
import { FINAL, Queue, view, type Job, type Kind, hostOf } from "./queue";
import { classify, type Action, type Target } from "./rules";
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
// testWrite (side effect) exists only with ROBBER_TEST_TOOLS=1 for the test suite; no command calls it.
const TOOLS: Record<string, { kind: Kind; timeout: number }> = {
  ping: { kind: "read", timeout: 10_000 },
  tabsList: { kind: "read", timeout: 20_000 },
  selectTab: { kind: "read", timeout: 20_000 },
  sessionCheck: { kind: "read", timeout: 20_000 },
  inventory: { kind: "read", timeout: 20_000 },
  tableRead: { kind: "read", timeout: 20_000 },
  formInspect: { kind: "read", timeout: 20_000 },
  verify: { kind: "read", timeout: 20_000 },
  downloadList: { kind: "read", timeout: 20_000 },
  open: { kind: "read", timeout: 60_000 }, // navigates robber's own tab (or the attached one); no remote state change
  focus: { kind: "read", timeout: 10_000 }, // raises robber's tab and its window; no remote state change
  snap: { kind: "read", timeout: 20_000 },
  data: { kind: "read", timeout: 20_000 },
  shot: { kind: "read", timeout: 20_000 }, // activates robber's tab for the capture, then restores the active one; the PNG is never stored in the queue
  inspect: { kind: "read", timeout: 10_000 },
  follow: { kind: "read", timeout: 60_000 },
  click: { kind: "write", timeout: 30_000 },
  fill: { kind: "read", timeout: 20_000 },
  fillForm: { kind: "write", timeout: 30_000 },
  press: { kind: "write", timeout: 30_000 },
  type: { kind: "write", timeout: 120_000 },
  upload: { kind: "write", timeout: 60_000 },
  submit: { kind: "write", timeout: 60_000 },
  wait: { kind: "read", timeout: 15_000 },
  netRecordStart: { kind: "write", timeout: 20_000 },
  netRecordStop: { kind: "write", timeout: 20_000 },
  netShow: { kind: "read", timeout: 20_000 },
  ...(process.env.ROBBER_TEST_TOOLS === "1" && { testWrite: { kind: "write" as Kind, timeout: 10_000 } }),
};
const QUEUE_WAIT_MS = Number(process.env.ROBBER_QUEUE_WAIT_MS) > 0 ? Number(process.env.ROBBER_QUEUE_WAIT_MS) : 60_000; // deadline = timeout + this; env only for tests
// Codes the extension may report (anything else becomes EXTENSION_ERROR), with the hint the caller sees.
const HALT_HINT = "Resolve the blocker in Chrome, then run `robber service resume`.";
const EXT_CODES: Record<string, string> = {
  NO_TAB: "Run `robber open <url>` first (or `robber open <url> --tab active` to use the tab you are on).",
  CANNOT_ACCESS: "robber reads only http(s) pages (not chrome:// or the Web Store); wait for the page to load and run `robber snap` again.",
  STALE_REF: "Run `robber snap` to get fresh element ids.",
  CANNOT_ACT: "Check the element id and state with `robber snap`.",
  TIMEOUT: "Increase --timeout or run `robber snap` to inspect the current page.",
  NOT_FOUND: "Run `robber snap` to list embedded data block names.",
  HALT: HALT_HINT,
};
// Commands wait this long for the extension to (re)connect and authenticate before NOT_CONNECTED; env only for tests.
const EXT_WAIT_MS = process.env.ROBBER_EXT_WAIT_MS ? Number(process.env.ROBBER_EXT_WAIT_MS) : 10_000;
const LATE_CAP_MS = 30_000; // after a TIMEOUT, wait this long for the late answer before the next job
// ponytail: a local process that holds 16 idle unauthenticated sockets blocks new extension connections (it could also just
// take the port first); add a handshake deadline for sockets that never send hello if that ever matters.
const MAX_UNAUTH = 16; // open sockets that have not authenticated; more are refused
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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

  // `ext` = the authenticated socket that gets jobs. Only a socket that completes auth or pairing replaces it (and closes the old one);
  // unauthenticated sockets never close anyone (Origin is forgeable). `shown` = latest socket that said hello, for status.
  let ext: Sock | null = null, shown: Sock | null = null;
  const peers = new Set<Sock>();
  const authed = () => !!ext;
  const send = (ws: Sock, m: unknown) => ws.send(JSON.stringify(m));
  function promote(ws: Sock) {
    shown = ws;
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
        shown = ws;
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
      case "resume": { // "Solved, resume" in the popup: only the authenticated extension, only one host
        if (ws !== ext || typeof msg.host !== "string") return;
        q.clearHostHalt(msg.host);
        return kick();
      }
      case "pair": { // one attempt per socket; proof keyed by the code, the code itself is never sent
        if (!d.ok || !d.ne || d.auth === "ok" || d.pairTried) return;
        d.pairTried = true;
        let key = "";
        const r = pairCode.take((k) => macOk(msg.proof, mac(k, "pair-ext", cfg.port, d.ne!, d.ns)) && !!(key = k));
        if (r !== "ok") return send(ws, { type: "pairFailed", reason: "pair_failed" }); // one reason: no hint whether a code is live
        const raw = randomBytes(32), ks = mac(key, "pair-key", cfg.port, d.ne, d.ns);
        secret = raw.toString("hex");
        saveSecret(secretFile, secret);
        d.auth = "ok";
        promote(ws);
        const box = Buffer.from(raw.map((b, i) => b ^ ks[i]!)).toString("hex");
        send(ws, { type: "paired", proof: mac(key, "pair-svc", cfg.port, d.ne, `${d.ns}|${box}`).toString("hex"), box }); // proof covers the box
        return kick();
      }
      default: { // tool reply {id, result|error}: only from the authenticated socket that got the call
        const p = typeof msg?.id === "number" ? pending.get(msg.id) : undefined;
        if (!p || p.ws !== ws || !authed()) return;
        pending.delete(msg.id);
        if (msg.error === undefined) p.resolve(msg.result);
        else p.reject(new CliError(Object.hasOwn(EXT_CODES, msg.code) ? msg.code : "EXTENSION_ERROR", String(msg.error), undefined,
          typeof msg.host === "string" && /^[\w.\-:\[\]]{1,255}$/.test(msg.host) ? { host: msg.host } : {}));
      }
    }
  }

  // ---- worker: ONE job at a time, so the browser never runs two things at once ----
  let seq = 0, working = false, stopping = false, idle: (() => void) | null = null;
  const pending = new Map<number, { ws: Sock; resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const waiters = new Map<number, ((r: Job | CliError) => void)[]>();
  function failPending(ws: Sock | null, why: string) {
    for (const [id, p] of pending) if (!ws || p.ws === ws) { pending.delete(id); p.reject(new Interrupted(why)); }
  }
  function notify(j: Job) {
    if (!FINAL.has(j.state)) return;
    for (const w of waiters.get(j.id) ?? []) w(j);
    waiters.delete(j.id);
  }
  // Queued jobs past their deadline end with TIMEOUT (also ones an interrupt put back after the deadline).
  const sweep = () => { if (!stopping) for (const j of q.expire()) notify(j); };
  // `answered` settles on the extension's (possibly late) reply, a disconnect or stop; the TIMEOUT rejects `result` earlier.
  function call(ws: Sock, job: Job) {
    const id = ++seq;
    let settle!: () => void;
    const answered = new Promise<void>((r) => (settle = r));
    const result = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new CliError("TIMEOUT", `${job.tool}: no answer from the extension within ${job.timeoutMs} ms`)), job.timeoutMs);
      const done = (f: () => void) => { clearTimeout(timer); pending.delete(id); settle(); f(); };
      pending.set(id, { ws, resolve: (v) => done(() => resolve(v)), reject: (e) => done(() => reject(e)) });
      send(ws, { id, tool: job.tool, args: job.args });
    });
    return { id, result, answered };
  }
  async function runJob(job: Job) {
    const ws = ext!;
    if (!q.start(job.id)) return sweep(); // past its deadline (checked atomically by start): TIMEOUT, never sent
    const c = call(ws, job);
    let j: Job, late = false, haltErr: CliError | null = null;
    try {
      const result = await c.result;
      let responseResult: any = result;
      let safeResult: any = job.tool === "data" ? redactJson(result) : result;
      if (job.tool === "netShow" && result && typeof result === "object") {
        const records = Array.isArray((result as any).requests) ? (result as any).requests : [];
        const redactedRecords = records.map((record: any) => {
          const redacted = redactRecord(record);
          return { ...redacted.record, needs: redacted.needs };
        });
        if (job.args.summary) {
          responseResult = { recordingId: (result as any).recordingId, endpoints: groupEndpoints(redactedRecords) };
          safeResult = responseResult;
        } else if (job.args.raw) {
          responseResult = { recordingId: (result as any).recordingId, requests: records };
          safeResult = { recordingId: (result as any).recordingId, requests: redactedRecords };
        } else {
          responseResult = { recordingId: (result as any).recordingId, requests: redactedRecords };
          safeResult = responseResult;
        }
        try { enrichSiteEndpoints(cfg.dir, (result as any).recordingId, groupEndpoints(redactedRecords)); }
        catch (error) { console.error("[robber] site cache network enrichment failed: " + String((error as any)?.code ?? "CANNOT_ACCESS")); }
      }
      if ((job.tool === "open" || job.tool === "snap") && result && typeof result === "object") {
        try { enrichSiteSnapshot(cfg.dir, result); }
        catch (error) { console.error("[robber] site cache page enrichment failed: " + String((error as any)?.code ?? "CANNOT_ACCESS")); }
      }
      if (job.tool === "data" && job.args.name && safeResult && typeof safeResult === "object" && "data" in safeResult) {
        const json = JSON.stringify(safeResult.data);
        const maxBytes = Number(job.args.maxBytes) || 65_536;
        if (Buffer.byteLength(json, "utf8") > maxBytes) {
          let low = 0, high = json.length;
          while (low < high) {
            const middle = Math.ceil((low + high) / 2);
            const candidate = JSON.stringify({ truncated: true, preview: json.slice(0, middle) });
            if (Buffer.byteLength(candidate, "utf8") <= maxBytes) low = middle;
            else high = middle - 1;
          }
          safeResult.data = { truncated: true, preview: json.slice(0, low) };
          safeResult.truncated = true;
        } else safeResult.truncated = false;
      }
      j = q.finish(job.id, job.tool === "netShow" ? responseResult : safeResult,
        !["open", "snap", "data", "netShow", "shot"].includes(job.tool)); // these results are returned but not kept in queue.db
    } catch (e: any) {
      if (e instanceof CliError && e.code === "HALT") {
        const host = typeof e.extra.host === "string" ? e.extra.host : "";
        if (host) {
          q.addHostHalt(host, e.message, job.id);
          const r = q.haltHostJob(job.id, host, e.message);
          j = r.job;
          for (const cJob of r.cancelled) notify(cJob);
        } else {
          q.setHalt(e.message, job.id);
          j = q.haltJob(job.id, e.message);
          for (const cJob of q.cancelQueuedOnHalt(job.id, `Service halted: ${e.message}`)) notify(cJob);
        }
        const msg = job.kind === "write" ? `Job ${job.id}: action ran, then hit ${e.message}` : `Job ${job.id}: ${e.message}`;
        haltErr = new CliError("HALT", msg, HALT_HINT, { jobId: job.id, ...(host && { host }), ...(job.kind === "write" && { unverified: true }) });
      } else {
        late = e instanceof CliError && e.code === "TIMEOUT";
        j = e instanceof Interrupted ? q.interrupt(job.id, e.message) : q.fail(job.id, e instanceof CliError ? e.code : "EXTENSION_ERROR", String(e?.message ?? e));
      }
    }
    if (haltErr) {
      const w = waiters.get(job.id);
      if (w) { waiters.delete(job.id); for (const fn of w) fn(haltErr); }
    } else {
      notify(j);
    }
    sweep();
    if (late) { // the extension may still be running that tool: strictly one browser action at a time
      let t: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([c.answered, new Promise((r) => (t = setTimeout(r, LATE_CAP_MS)))]);
      clearTimeout(t);
      pending.delete(c.id);
    }
  }
  async function pump() {
    if (working || stopping) return;
    working = true;
    try {
      while (!stopping && authed() && !q.getHalt()) {
        const job = q.next();
        if (!job) break;
        await runJob(job);
      }
    } finally { working = false; idle?.(); }
  }
  const kick = () => { pump().catch((e) => console.error(`[robber] worker: ${e?.stack ?? e}`)); };

  // Resolves with the final job (sweep() guarantees one by the deadline), or SERVICE_STOPPED on stop.
  const waitFor = (id: number) => new Promise<Job | CliError>((res) => waiters.set(id, [...(waiters.get(id) ?? []), res]));
  const jobError = (j: Job) => {
    const extra = { jobId: j.id };
    if (j.code === "TIMEOUT") return new CliError("TIMEOUT", `Job ${j.id}: ${j.error}`, j.state === "unverified" ? "It may have run: check the page before retrying." : "Retry; if it repeats run `robber doctor`.", extra);
    if (j.state === "cancelled") return new CliError("CANCELLED", `Job ${j.id} was cancelled.`, `See \`robber queue show ${j.id}\`.`, extra);
    if (j.state === "unverified") return new CliError("UNVERIFIED", `Job ${j.id}: ${j.error}`, "It may have run: check the page before retrying.", extra);
    return new CliError(j.code ?? "EXTENSION_ERROR", `Job ${j.id}: ${j.error ?? j.state}`, j.code && Object.hasOwn(EXT_CODES, j.code) ? EXT_CODES[j.code] : undefined, extra);
  };
  function notReady() {
    const d = (ext ?? shown)?.data;
    if (!d?.hello) return new CliError("NOT_CONNECTED", "Extension not connected.", "Open Chrome with robber enabled (`robber extension install` shows how), check the port in its popup, then pair it: `robber extension pair`.");
    if (!d.ok) return new CliError("VERSION_MISMATCH", `Extension v${d.version ?? "?"} does not match service v${VERSION} (same major.minor required).`, "Run `robber extension install`, then `robber extension reload`.");
    return new CliError("NOT_CONNECTED", d.auth === "failed" ? "Extension failed authentication." : "Extension connected but not paired.", "Run `robber extension pair` and paste the code into the robber popup.");
  }
  const jobId = (p: any) => { const n = Number(p.id); if (!Number.isInteger(n) || n < 1) throw new CliError("USAGE", "Job id must be a positive integer"); return n; };
  const found = (id: number) => q.get(id) ?? (() => { throw new CliError("NOT_FOUND", `No job ${id}.`, "See `robber queue list`."); })();

  const methods: Record<string, (p: any, signal?: AbortSignal) => unknown> = {
    // extensionId is proven by the Origin check, never the self-declared hello.extensionId.
    status: () => {
      const d = (ext ?? shown)?.data;
      return {
        running: true, version: VERSION, port: cfg.port, pid: process.pid,
        connected: !!d?.hello, extension: d?.version ?? null, extensionId: d?.hello ? pinned : null, compatible: !!d?.ok, expectedExtensionId: pinned,
        paired: !!secret, authenticated: authed(), auth: !d?.hello ? null : d.auth === "ok" ? "ok" : d.auth === "failed" ? "failed" : "not_paired",
        queue: q.counts(),
        halt: q.getHalt(),
        hostHalts: q.hostHalts(),
      };
    },
    resume: () => {
      const prev = q.getHalt() ?? q.hostHalts()[0];
      q.clearHalt();
      if (ext) send(ext, { type: "resume" });
      kick();
      return { resumed: true, wasHalted: !!prev, ...(prev && { reason: prev.reason }), queue: q.counts() };
    },
    // To the authenticated extension, or else to version-rejected sockets: an old paired extension can still verify
    // our proof (sent with reject) and obeys; that is how `extension install` + `extension reload` upgrades it.
    reloadExtension: () => {
      const rejected = secret ? [...peers].filter((p) => p.data.hello && !p.data.ok && p.data.ne) : [];
      const to = ext ? [ext] : rejected;
      if (!to.length) {
        if (!shown?.data.hello) throw new CliError("NOT_CONNECTED", "Extension not connected.", "Open Chrome with robber enabled (`robber extension install` shows how) and check the port in its popup matches `robber service status`.");
        throw new CliError("NOT_CONNECTED", "Extension connected but not paired: it would ignore reload.", "Run `robber extension pair` and paste the code into the robber popup, or click Reload in chrome://extensions.");
      }
      for (const ws of to) send(ws, { type: "reload" });
      return { sent: true, to: ext ? "paired" : "version-rejected" };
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
    siteShow: (p) => siteView(cfg.dir, p.host),
    siteClear: (p) => clearSite(cfg.dir, p.host),
    traceExport: (p) => exportTrace(cfg.dir, q.list(undefined, 500), typeof p.host === "string" && p.host ? p.host : undefined),
    call: async (p, signal) => {
      const blocked = p.tool === "open" && q.hostHalts().find((h) => h.host === hostOf((p.args as any)?.url));
      if (blocked) throw new CliError("HALT", `Site ${blocked.host} is halted: ${blocked.reason}`, HALT_HINT, { halt: blocked, host: blocked.host });
      const halt = q.getHalt();
      if (halt) throw new CliError("HALT", `Service is halted: ${halt.reason}`, HALT_HINT, { halt });
      const t = Object.hasOwn(TOOLS, p.tool) ? TOOLS[p.tool]! : null;
      if (!t) throw new CliError("USAGE", `Unknown tool ${p.tool}`);
      const timeoutMs = p.timeoutMs ?? t.timeout;
      if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 600_000) throw new CliError("USAGE", "timeout must be 100..600000 ms");
      const queueTimeoutMs = p.tool === "wait" ? Math.min(600_000, timeoutMs + 2_000) : timeoutMs;
      // a paired extension reconnects on its own within seconds (service restart, worker wake-up); never paired = no point waiting
      for (const end = Date.now() + EXT_WAIT_MS; secret && !authed() && !stopping && !signal?.aborted && Date.now() < end;) await sleep(100);
      const haltAfterWait = q.getHalt();
      if (haltAfterWait) throw new CliError("HALT", `Service is halted: ${haltAfterWait.reason}`, HALT_HINT, { halt: haltAfterWait });
      if (!authed()) throw notReady();

      const enqueueAndWait = async (toolName: string, args: Record<string, unknown>, ms: number) => {
        const kind = TOOLS[toolName]!.kind;
        const job = q.enqueue(toolName, args, kind, ms, QUEUE_WAIT_MS);
        // caller gone (Ctrl-C, killed): a job that has not started must not run for nobody
        const onAbort = () => { const c = q.cancel(job.id, "CANCELLED", "caller went away before the job started"); if (c) notify(c); };
        signal?.addEventListener("abort", onAbort);
        if (signal?.aborted) onAbort(); // caller already gone before we got here
        kick();
        const r = await waitFor(job.id);
        signal?.removeEventListener("abort", onAbort);
        if (r instanceof CliError) throw r;
        if (r.state === "done") return r.result;
        throw jobError(r);
      };

      const rawArgs = (p.args ?? {}) as Record<string, unknown>;
      const { confirm: confirmed, ...cleanArgs } = rawArgs;
      if (p.tool === "data") {
        const maxBytes = rawArgs.maxBytes === undefined ? 65_536 : rawArgs.maxBytes;
        if (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes < 40 || maxBytes > 10_000_000) {
          throw new CliError("USAGE", "maxBytes must be an integer 40..10000000");
        }
        cleanArgs.maxBytes = maxBytes;
      }
      let expectedGen: number | undefined;
      if ((p.tool === "click" || p.tool === "follow" || p.tool === "submit" || p.tool === "press") && !confirmed) {
        const inspected = (await enqueueAndWait("inspect", { action: p.tool, id: cleanArgs.id }, TOOLS.inspect!.timeout)) as Target & { snapGen?: number };
        expectedGen = inspected.snapGen;
        const { snapGen: _sg, ...target } = inspected;
        const verdict = classify({ ...target, action: p.tool as Action, key: cleanArgs.key as string | undefined });
        if (verdict.sideEffect) {
          const desc = [
            `Would ${p.tool}${p.tool === "press" ? ` ${cleanArgs.key}` : ""}`,
            target.tag,
            target.name ? JSON.stringify(target.name) : undefined,
            target.form ? `(${(target.form.method || "GET").toUpperCase()} ${target.form.action || ""})`.trim() : target.href ? `(${target.href})` : undefined,
          ].filter(Boolean).join(" ");
          return { preview: true, action: p.tool, id: cleanArgs.id, target, reasons: verdict.reasons, summary: desc, hint: "Re-run with --confirm to execute." };
        }
      }

      return enqueueAndWait(p.tool, { ...cleanArgs, ...(expectedGen != null && { expectedGen }) }, queueTimeoutMs);
    },
    find: async (p, signal) => {
      const intent = String(p.intent ?? "").trim();
      if (!intent) throw new CliError("USAGE", "intent must not be empty");
      const top = p.top !== undefined ? Number(p.top) : 3;
      if (!Number.isInteger(top) || top < 1 || top > 50) throw new CliError("USAGE", "top must be an integer 1..50");

      const halt = q.getHalt();
      if (halt) throw new CliError("HALT", `Service is halted: ${halt.reason}`, HALT_HINT, { halt });
      for (const end = Date.now() + EXT_WAIT_MS; secret && !authed() && !stopping && !signal?.aborted && Date.now() < end;) await sleep(100);
      const haltAfterWait = q.getHalt();
      if (haltAfterWait) throw new CliError("HALT", `Service is halted: ${haltAfterWait.reason}`, HALT_HINT, { halt: haltAfterWait });
      if (!authed()) throw notReady();

      const job = q.enqueue("snap", { full: true }, "read", TOOLS.snap!.timeout, QUEUE_WAIT_MS);
      const onAbort = () => { const c = q.cancel(job.id, "CANCELLED", "caller went away before the job started"); if (c) notify(c); };
      signal?.addEventListener("abort", onAbort);
      if (signal?.aborted) onAbort();
      kick();
      const r = await waitFor(job.id);
      signal?.removeEventListener("abort", onAbort);
      if (r instanceof CliError) throw r;
      if (r.state !== "done") throw jobError(r);

      return findElements(r.result, intent, {
        top,
        formId: p.form ? String(p.form) : undefined,
        threshold: layaThresholdSource(cfg.dir).value,
        router: layaRouterSource(cfg.dir).value,
      });
    },
    formFill: async (p, signal) => {
      const formId = String(p.formId ?? "").trim();
      if (!formId) throw new CliError("USAGE", "formId is required");
      if (!p.data || typeof p.data !== "object" || Array.isArray(p.data)) throw new CliError("USAGE", "--data must be a JSON object");
      for (const [k, v] of Object.entries(p.data)) {
        if (!["string", "number", "boolean"].includes(typeof v)) {
          throw new CliError("USAGE", `Field "${k}" value must be a string, number or boolean.`);
        }
      }

      const halt = q.getHalt();
      if (halt) throw new CliError("HALT", `Service is halted: ${halt.reason}`, HALT_HINT, { halt });
      for (const end = Date.now() + EXT_WAIT_MS; secret && !authed() && !stopping && !signal?.aborted && Date.now() < end;) await sleep(100);
      const haltAfterWait = q.getHalt();
      if (haltAfterWait) throw new CliError("HALT", `Service is halted: ${haltAfterWait.reason}`, HALT_HINT, { halt: haltAfterWait });
      if (!authed()) throw notReady();

      const enqueueOne = async (toolName: string, args: Record<string, unknown>, ms: number, persistedArgs: Record<string, unknown> = args) => {
        const job = q.enqueue(toolName, args, TOOLS[toolName]!.kind, ms, QUEUE_WAIT_MS, persistedArgs);
        const onAbort = () => { const c = q.cancel(job.id, "CANCELLED", "caller went away before the job started"); if (c) notify(c); };
        signal?.addEventListener("abort", onAbort);
        if (signal?.aborted) onAbort();
        kick();
        const r = await waitFor(job.id);
        signal?.removeEventListener("abort", onAbort);
        if (r instanceof CliError) throw r;
        if (r.state === "done") return r.result;
        throw jobError(r);
      };

      const snap = (await enqueueOne("snap", { full: true }, TOOLS.snap!.timeout)) as { snapGen?: number };
      const planned = await planFormFill(snap, formId, p.data as Record<string, unknown>, {
        threshold: layaThresholdSource(cfg.dir).value,
        router: layaRouterSource(cfg.dir).value,
      });

      const publicPlan = { ...planned, plan: planned.plan.map(({ rawValue: _r, ...rest }) => rest) };
      if (!p.confirm) return publicPlan;
      if (planned.plan.length === 0) return { ...publicPlan, hint: "No fields matched above threshold; nothing filled." };

      const items = planned.plan.map((f) => ({ id: f.id, value: f.rawValue }));
      const redactedItems = planned.plan.map((f) => ({ id: f.id, value: f.value }));
      const fullArgs = { items, snap: !!p.snap, ...(snap?.snapGen != null && { expectedGen: snap.snapGen }) };
      const persisted = { items: redactedItems, snap: !!p.snap, ...(snap?.snapGen != null && { expectedGen: snap.snapGen }) };
      const diff = (await enqueueOne("fillForm", fullArgs, TOOLS.fillForm!.timeout, persisted)) as Record<string, unknown>;
      return {
        ...diff,
        ...(planned.lowConfidence.length && { lowConfidence: planned.lowConfidence }),
        ...(planned.unmatched.length && { unmatched: planned.unmatched }),
      };
    },
    upload: async (p, signal) => {
      const id = String(p.id ?? "").trim();
      const trigger = String(p.trigger ?? "").trim(); // button that makes the page create/reveal its file input
      const paths: string[] = Array.isArray(p.paths) ? p.paths.map(String) : [];
      if (!(id || trigger) || !paths.length) throw new CliError("USAGE", "Element id (or trigger) and at least one file path are required.");
      if (id && trigger) throw new CliError("USAGE", "Give a file input id or a trigger, not both.");
      if (trigger && p.debugger) throw new CliError("USAGE", "--trigger cannot be combined with --debugger.");

      const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
      let total = 0;
      const meta: { name: string; path: string; size: number }[] = [];
      for (const fp of paths) {
        if (!existsSync(fp)) throw new CliError("NOT_FOUND", `File not found: ${fp}`);
        const st = statSync(fp);
        if (!st.isFile()) throw new CliError("NOT_FOUND", `Not a regular file: ${fp}`);
        total += st.size;
        if (total > MAX_UPLOAD_BYTES) throw new CliError("UPLOAD_TOO_LARGE", `Total upload size exceeds 25 MB (${total} bytes).`);
        meta.push({ name: basename(fp), path: fp, size: st.size });
      }

      const halt = q.getHalt();
      if (halt) throw new CliError("HALT", `Service is halted: ${halt.reason}`, HALT_HINT, { halt });
      for (const end = Date.now() + EXT_WAIT_MS; secret && !authed() && !stopping && !signal?.aborted && Date.now() < end;) await sleep(100);
      const haltAfterWait = q.getHalt();
      if (haltAfterWait) throw new CliError("HALT", `Service is halted: ${haltAfterWait.reason}`, HALT_HINT, { halt: haltAfterWait });
      if (!authed()) throw notReady();

      const enqueueOne = async (toolName: string, args: Record<string, unknown>, ms: number, persistedArgs: Record<string, unknown> = args) => {
        const job = q.enqueue(toolName, args, TOOLS[toolName]!.kind, ms, QUEUE_WAIT_MS, persistedArgs);
        const onAbort = () => { const c = q.cancel(job.id, "CANCELLED", "caller went away before the job started"); if (c) notify(c); };
        signal?.addEventListener("abort", onAbort);
        if (signal?.aborted) onAbort();
        kick();
        const r = await waitFor(job.id);
        signal?.removeEventListener("abort", onAbort);
        if (r instanceof CliError) throw r;
        if (r.state === "done") return r.result;
        throw jobError(r);
      };

      const inspected = (await enqueueOne("inspect", { action: trigger ? "click" : "upload", id: trigger || id }, TOOLS.inspect!.timeout)) as Target & { snapGen?: number };
      const { snapGen, ...target } = inspected;
      const verdict = classify({ ...target, action: "upload" });
      if (!p.confirm) {
        return {
          preview: true,
          action: "upload",
          ...(trigger ? { trigger } : { id }),
          target,
          files: meta,
          reasons: verdict.reasons,
          summary: trigger
            ? `Would click ${target.name ? JSON.stringify(target.name) : trigger} to reveal a file input (no file dialog) and attach ${meta.map((m) => m.name).join(", ")}`
            : `Would upload ${meta.map((m) => m.name).join(", ")} to ${id}`,
          hint: "Re-run with --confirm to execute.",
        };
      }

      const useDbg = !!p.debugger;
      const b64Files = () => paths.map((fp) => ({
        name: basename(fp),
        type: (Bun.file(fp).type || "application/octet-stream").split(";")[0]!,
        b64: readFileSync(fp).toString("base64"),
      }));
      const fullArgs = trigger
        ? { trigger, snap: !!p.snap, ...(snapGen != null && { expectedGen: snapGen }), files: b64Files() }
        : useDbg
        ? { id, debugger: true, paths, snap: !!p.snap, ...(snapGen != null && { expectedGen: snapGen }) }
        : {
            id,
            snap: !!p.snap,
            ...(snapGen != null && { expectedGen: snapGen }),
            files: b64Files(),
          };
      const persisted = { ...(trigger ? { trigger } : { id }), files: meta.map(({ name, size }) => ({ name, size })), ...(useDbg && { debugger: true }), snap: !!p.snap };
      return enqueueOne("upload", fullArgs, TOOLS.upload!.timeout, persisted);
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
          if ([...peers].filter((p) => p !== ext).length >= MAX_UNAUTH) return reply({ ok: false, error: { code: "BUSY", message: "Too many unauthenticated extension connections" } }, 503);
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
        try { return reply({ ok: true, result: await fn(body.params ?? {}, req.signal) }); } catch (e) {
          const err = e instanceof CliError ? e : new CliError("INTERNAL", String((e as Error)?.message ?? e));
          return reply({ ok: false, ...err.toJSON() });
        }
      },
      websocket: {
        idleTimeout: 120, // the service pings every 20 s
        open(ws) { peers.add(ws); },
        message(ws, data) { onExtMessage(ws, String(data)); },
        close(ws) {
          peers.delete(ws);
          failPending(ws, "extension disconnected while the job was running");
          if (ext === ws) ext = null;
          if (shown === ws) shown = ext;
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
  const sweeper = setInterval(sweep, 1000);

  async function stop() {
    if (stopping) return;
    stopping = true;
    clearInterval(ping); clearInterval(sweeper);
    failPending(null, "service stopped while the job was running"); // read-only -> requeued, side effect -> unverified
    if (working) await new Promise<void>((r) => { idle = r; setTimeout(r, 1000); });
    // jobs whose callers get SERVICE_STOPPED are cancelled: nobody would read a later result (a crash instead requeues read-only ones)
    for (const id of waiters.keys()) q.cancel(id, "SERVICE_STOPPED", "service stopped before the job finished");
    for (const [id, ws] of waiters) for (const w of ws) w(new CliError("SERVICE_STOPPED", `Service stopped before job ${id} finished.`, `After \`robber service start\` see \`robber queue show ${id}\`.`, { jobId: id }));
    waiters.clear();
    for (const p of peers) p.close();
    await Promise.race([server.stop(), sleep(1000)]); // lets the SERVICE_STOPPED answers reach their callers
    await server.stop(true);
    q.close();
    rm(portFile);
    rmIfMine(pidFile);
    resolveStopped();
  }
  return { stop, stopped };
}
