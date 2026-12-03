import { Database } from "bun:sqlite";
import { chmodSync, closeSync, openSync } from "node:fs";

// Persistent job queue (pattern: linkedin-cli). One worker in the service takes jobs strictly one at a time.
// kind: read = safe to run again; write = side effect, never re-sent once it may have reached the extension.
export type Kind = "read" | "write";
export type State = "queued" | "running" | "done" | "failed" | "cancelled" | "unverified";
export type Job = {
  id: number; tool: string; args: any; kind: Kind; state: State; result?: unknown; code?: string; error?: string;
  timeoutMs: number; deadline: number; attempts: number; createdAt: number; startedAt?: number; finishedAt?: number;
};
export type HostHalt = { host: string; reason: string; at: string; jobId: number };
export const hostOf = (url: unknown) => { try { return new URL(String(url)).host; } catch { return ""; } };
export const FINAL = new Set<State>(["done", "failed", "cancelled", "unverified"]);
const KEEP_FINAL = 1000; // ponytail: oldest finished jobs beyond this are pruned
const MAX_RUNS = 2; // a read-only job interrupted twice is failed, not looped

const SCHEMA = `CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tool TEXT NOT NULL, args TEXT NOT NULL DEFAULT '{}',
  kind TEXT NOT NULL CHECK (kind IN ('read','write')),
  state TEXT NOT NULL CHECK (state IN ('queued','running','done','failed','cancelled','unverified')),
  result TEXT, code TEXT, error TEXT,
  timeout_ms INTEGER NOT NULL, deadline INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS jobs_state ON jobs(state, id);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`;

const toJob = (r: any): Job => ({
  id: r.id, tool: r.tool, args: JSON.parse(r.args), kind: r.kind, state: r.state,
  ...(r.result !== null && { result: JSON.parse(r.result) }), ...(r.code !== null && { code: r.code }), ...(r.error !== null && { error: r.error }),
  timeoutMs: r.timeout_ms, deadline: r.deadline, attempts: r.attempts, createdAt: r.created_at,
  ...(r.started_at !== null && { startedAt: r.started_at }), ...(r.finished_at !== null && { finishedAt: r.finished_at }),
});

export class Queue {
  private db: Database;
  private transientArgs = new Map<number, any>();
  constructor(file: string, private now = Date.now) {
    closeSync(openSync(file, "a", 0o600)); chmodSync(file, 0o600); // sqlite would create it 644; -wal/-shm copy this mode
    this.db = new Database(file);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
    this.db.exec(SCHEMA);
    // a queue.db from the first 0.3.0 build has no deadline column
    if (!(this.db.query("PRAGMA table_info(jobs)").all() as any[]).some((c) => c.name === "deadline")) this.db.exec("ALTER TABLE jobs ADD COLUMN deadline INTEGER NOT NULL DEFAULT 0");
  }
  close() { this.db.close(); }

  private row(sql: string, ...p: any[]) { const r = this.db.query(sql).get(...p); return r ? toJob(r) : undefined; }
  private end(id: number, state: State, f: { result?: unknown; code?: string; error?: string } = {}): Job {
    this.transientArgs.delete(id);
    const j = this.row("UPDATE jobs SET state=?, result=?, code=?, error=?, finished_at=? WHERE id=? RETURNING *",
      state, f.result === undefined ? null : JSON.stringify(f.result), f.code ?? null, f.error ?? null, this.now(), id)!;
    this.db.query(`DELETE FROM jobs WHERE state IN ('done','failed','cancelled','unverified') AND id <= (SELECT id FROM jobs WHERE state IN ('done','failed','cancelled','unverified') ORDER BY id DESC LIMIT 1 OFFSET ?)`).run(KEEP_FINAL);
    return j;
  }

  // deadline: a job still queued after created + timeout + wait is never started (its caller has given up).
  enqueue(tool: string, args: object, kind: Kind, timeoutMs: number, waitMs = 60_000, persistedArgs: object = args): Job {
    const t = this.now();
    const row = this.row("INSERT INTO jobs (tool,args,kind,state,timeout_ms,deadline,created_at) VALUES (?,?,?,'queued',?,?,?) RETURNING *", tool, JSON.stringify(persistedArgs), kind, timeoutMs, t + timeoutMs + waitMs, t)!;
    if (persistedArgs !== args) this.transientArgs.set(row.id, args);
    return { ...row, args };
  }
  expire(): Job[] {
    return (this.db.query("SELECT id FROM jobs WHERE state='queued' AND deadline<=?").all(this.now()) as any[])
      .map((r) => this.cancel(r.id, "TIMEOUT", "not started before its deadline (extension busy or disconnected)")!);
  }
  get(id: number) { return this.row("SELECT * FROM jobs WHERE id=?", id); }
  next() {
    const j = this.row("SELECT * FROM jobs WHERE state='queued' ORDER BY id LIMIT 1");
    if (j && this.transientArgs.has(j.id)) return { ...j, args: this.transientArgs.get(j.id) };
    return j;
  }
  list(state?: string, limit = 50) {
    const rows = state ? this.db.query("SELECT * FROM jobs WHERE state=? ORDER BY id DESC LIMIT ?").all(state, limit) : this.db.query("SELECT * FROM jobs ORDER BY id DESC LIMIT ?").all(limit);
    return rows.map(toJob);
  }
  counts() { return Object.fromEntries((this.db.query("SELECT state, COUNT(*) n FROM jobs GROUP BY state").all() as any[]).map((r) => [r.state, r.n])); }

  start(id: number) {
    const t = this.now(); // deadline checked in the same statement: an expired job is never started
    return !!this.row("UPDATE jobs SET state='running', attempts=attempts+1, started_at=?, finished_at=NULL, code=NULL, error=NULL WHERE id=? AND state='queued' AND deadline>? RETURNING *", t, id, t);
  }
  finish(id: number, result: unknown, persist = true) {
    const job = this.end(id, "done", persist ? { result } : {});
    return persist ? job : { ...job, result };
  }
  // A side-effect job that timed out may have run: unverified, not failed.
  fail(id: number, code: string, error: string) { return this.end(id, code === "TIMEOUT" && this.get(id)?.kind === "write" ? "unverified" : "failed", { code, error }); }
  cancel(id: number, code?: string, error?: string) {
    this.transientArgs.delete(id);
    return this.row("UPDATE jobs SET state='cancelled', code=?, error=?, finished_at=? WHERE id=? AND state='queued' RETURNING *", code ?? null, error ?? null, this.now(), id);
  }

  // The run was cut off (extension gone, service stopped/died) with no answer.
  interrupt(id: number, why: string): Job {
    const j = this.get(id)!;
    if (j.kind === "write") return this.end(id, "unverified", { code: "UNVERIFIED", error: why });
    if (j.attempts >= MAX_RUNS) return this.end(id, "failed", { code: "INTERRUPTED", error: `${why} (interrupted ${j.attempts} times)` });
    return this.row("UPDATE jobs SET state='queued', error=? WHERE id=? RETURNING *", why, id)!;
  }
  // After a restart no caller waits any more: a queued side effect must not fire hours later.
  recover() {
    for (const j of this.list("running", 1e9)) this.interrupt(j.id, "service restarted while the job was running");
    for (const j of this.list("queued", 1e9)) if (j.kind === "write") this.cancel(j.id, "ORPHANED", "service restarted before the job started; its caller is gone");
  }

  // HALT persistence: read-only job stays queued for after resume; side-effect becomes unverified.
  haltJob(id: number, reason: string): Job {
    const j = this.get(id)!;
    if (j.kind === "write") return this.end(id, "unverified", { code: "HALT", error: reason });
    return this.row("UPDATE jobs SET state='queued', attempts=MAX(0, attempts-1), error=? WHERE id=? RETURNING *", reason, id)!;
  }
  cancelQueuedOnHalt(exceptId: number, reason: string): Job[] {
    return (this.db.query("SELECT id FROM jobs WHERE state='queued' AND id!=?").all(exceptId) as { id: number }[])
      .map((r) => this.cancel(r.id, "HALT", reason)!);
  }
  getHalt(): { reason: string; at: string; jobId?: number } | null {
    const r = this.db.query("SELECT value FROM meta WHERE key='halt'").get() as { value: string } | null;
    if (!r) return null;
    try { return JSON.parse(r.value); } catch { return { reason: r.value, at: new Date(this.now()).toISOString() }; }
  }
  setHalt(reason: string, jobId?: number) {
    const v = JSON.stringify({ reason, at: new Date(this.now()).toISOString(), ...(jobId !== undefined && { jobId }) });
    this.db.query("INSERT INTO meta (key, value) VALUES ('halt', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(v);
  }
  clearHalt() { this.db.query("DELETE FROM meta WHERE key IN ('halt','hostHalts')").run(); }

  // A blocker on a known host stops only that host.
  hostHalts(): HostHalt[] {
    const r = this.db.query("SELECT value FROM meta WHERE key='hostHalts'").get() as { value: string } | null;
    try { return r ? JSON.parse(r.value) : []; } catch { return []; }
  }
  private saveHostHalts(v: HostHalt[]) {
    this.db.query("INSERT INTO meta (key, value) VALUES ('hostHalts', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(v));
  }
  addHostHalt(host: string, reason: string, jobId: number) {
    this.saveHostHalts([...this.hostHalts().filter((h) => h.host !== host), { host, reason, at: new Date(this.now()).toISOString(), jobId }]);
  }
  clearHostHalt(host: string) { this.saveHostHalts(this.hostHalts().filter((h) => h.host !== host)); }
  // The blocked job ends (never re-run by itself); queued jobs go on only if they open some other host.
  haltHostJob(id: number, host: string, reason: string): { job: Job; cancelled: Job[] } {
    const job = this.end(id, this.get(id)!.kind === "write" ? "unverified" : "failed", { code: "HALT", error: reason });
    const cancelled = this.list("queued", 1e9)
      .filter((j) => j.tool !== "open" || hostOf(j.args?.url) === host)
      .map((j) => this.cancel(j.id, "HALT", `Site ${host} halted: ${reason}`)!);
    return { job, cancelled };
  }
}

// JSON view: ISO timestamps.
const iso = (t?: number) => (t === undefined ? undefined : new Date(t).toISOString());
export const view = (j: Job) => ({ ...j, createdAt: iso(j.createdAt), startedAt: iso(j.startedAt), finishedAt: iso(j.finishedAt) });
