import { describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { Queue } from "../src/queue";
import { tmpDir } from "./helpers";

const open = (dir = tmpDir()) => ({ dir, q: new Queue(join(dir, "queue.db")) });

describe("Queue", () => {
  test("FIFO, one running at a time is the caller's job; done/failed are final; db file 600", () => {
    const { dir, q } = open();
    expect(statSync(join(dir, "queue.db")).mode & 0o777).toBe(0o600);
    const a = q.enqueue("ping", {}, "read", 1000), b = q.enqueue("ping", { n: 2 }, "read", 1000);
    expect(a.state).toBe("queued");
    expect(q.next()!.id).toBe(a.id);
    expect(q.start(a.id)).toBe(true);
    expect(q.start(a.id)).toBe(false); // already running
    expect(q.next()!.id).toBe(b.id);
    expect(q.finish(a.id, { ok: 1 })).toMatchObject({ state: "done", result: { ok: 1 }, attempts: 1 });
    expect(q.get(a.id)!.startedAt).toBeNumber();
    expect(q.get(a.id)!.finishedAt).toBeNumber();
    q.start(b.id);
    expect(q.fail(b.id, "EXTENSION_ERROR", "boom")).toMatchObject({ state: "failed", code: "EXTENSION_ERROR", error: "boom" });
    expect(q.counts()).toEqual({ done: 1, failed: 1 });
  });

  test("cancel only queued jobs", () => {
    const { q } = open();
    const a = q.enqueue("ping", {}, "read", 1000), b = q.enqueue("ping", {}, "read", 1000);
    q.start(a.id);
    expect(q.cancel(a.id)).toBeUndefined();
    expect(q.cancel(b.id)!.state).toBe("cancelled");
    expect(q.cancel(b.id)).toBeUndefined();
    expect(q.next()).toBeUndefined();
  });

  test("interrupt: read-only requeued once, then failed; side-effect -> unverified, never requeued", () => {
    const { q } = open();
    const r = q.enqueue("ping", {}, "read", 1000), w = q.enqueue("click", {}, "write", 1000);
    q.start(r.id);
    expect(q.interrupt(r.id, "disconnected").state).toBe("queued");
    q.start(r.id);
    expect(q.interrupt(r.id, "disconnected")).toMatchObject({ state: "failed", code: "INTERRUPTED" });
    q.start(w.id);
    expect(q.interrupt(w.id, "disconnected")).toMatchObject({ state: "unverified", error: "disconnected" });
    expect(q.next()).toBeUndefined();
  });

  test("timeout: read-only -> failed TIMEOUT; side-effect -> unverified", () => {
    const { q } = open();
    const r = q.enqueue("ping", {}, "read", 1000), w = q.enqueue("click", {}, "write", 1000);
    q.start(r.id);
    expect(q.fail(r.id, "TIMEOUT", "no answer")).toMatchObject({ state: "failed", code: "TIMEOUT" });
    q.start(w.id);
    expect(q.fail(w.id, "TIMEOUT", "no answer")).toMatchObject({ state: "unverified", code: "TIMEOUT" });
  });

  test("deadline = created + timeout + wait: expire() ends queued jobs past it with TIMEOUT, also ones requeued after an interrupt", () => {
    let now = 1000;
    const q = new Queue(join(tmpDir(), "queue.db"), () => now);
    const a = q.enqueue("ping", {}, "read", 100, 50), b = q.enqueue("ping", {}, "read", 100, 500);
    expect(a.deadline).toBe(1150);
    q.start(a.id);
    now = 1200;
    expect(q.expire()).toEqual([]); // running: its own timeout ends it
    q.interrupt(a.id, "disconnected"); // back to queued, but past its deadline
    expect(q.expire().map((j) => [j.id, j.state, j.code])).toEqual([[a.id, "cancelled", "TIMEOUT"]]);
    expect(q.next()!.id).toBe(b.id);
    now = 1601;
    expect(q.expire().map((j) => j.id)).toEqual([b.id]);
    expect(q.next()).toBeUndefined();
  });

  test("start() refuses a job past its deadline, atomically (never sent)", () => {
    let now = 1000;
    const q = new Queue(join(tmpDir(), "queue.db"), () => now);
    const a = q.enqueue("click", {}, "write", 100, 50);
    now = 1150;
    expect(q.start(a.id)).toBe(false);
    expect(q.get(a.id)!.state).toBe("queued");
    expect(q.expire().map((j) => j.id)).toEqual([a.id]);
  });

  test("survives reopen; recover(): running read -> queued, running write -> unverified", () => {
    const { dir, q } = open();
    const r = q.enqueue("ping", {}, "read", 1000), w = q.enqueue("click", {}, "write", 1000), waiting = q.enqueue("ping", {}, "read", 1000);
    const orphan = q.enqueue("click", {}, "write", 1000);
    q.start(r.id); q.start(w.id);
    q.close();
    const q2 = new Queue(join(dir, "queue.db"));
    q2.recover();
    expect(q2.get(r.id)!.state).toBe("queued");
    expect(q2.get(w.id)).toMatchObject({ state: "unverified" });
    expect(q2.get(w.id)!.error).toContain("restart");
    expect(q2.get(waiting.id)!.state).toBe("queued");
    expect(q2.list().map((j) => j.id)).toEqual([orphan.id, waiting.id, w.id, r.id]);
    expect(q2.get(orphan.id)).toMatchObject({ state: "cancelled", code: "ORPHANED" }); // its caller died with the service: never sent
    expect(q2.list("unverified").map((j) => j.id)).toEqual([w.id]);
  });
});
