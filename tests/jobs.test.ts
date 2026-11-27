import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Queue } from "../src/queue";
import { fakeExt, pairedExt, readPid, startSvc, until, VERSION } from "./helpers";

// A tool that waits until released: proves one-at-a-time and lets tests act mid-job.
function held() {
  const gates: (() => void)[] = [];
  let active = 0, maxActive = 0;
  const ping = async () => {
    active++; maxActive = Math.max(maxActive, active);
    await new Promise<void>((r) => gates.push(r));
    active--;
    return { version: VERSION, tabs: 1 };
  };
  return { tools: { ping }, gates, release: () => gates.shift()?.(), get maxActive() { return maxActive; } };
}
const jobs = async (svc: any) => (await svc.run("queue", "list")).json.jobs as any[];

describe("queue through the service", () => {
  test("extension ping: enqueued, run by the extension, result returned; queue list/show readable", async () => {
    const svc = await startSvc();
    try {
      const e = await pairedExt(svc);
      const r = await svc.run("extension", "ping");
      expect(r.code).toBe(0);
      expect(r.json).toEqual({ version: VERSION, tabs: 3 });
      expect(e.calls).toEqual([{ id: expect.any(Number), tool: "ping", args: {} }]);
      const [j] = await jobs(svc);
      expect(j).toMatchObject({ tool: "ping", kind: "read", state: "done", result: { version: VERSION, tabs: 3 }, attempts: 1 });
      expect(j.createdAt).toBeString();
      const t = await svc.run("queue", "list", "--text");
      expect(t.out).toMatch(new RegExp(`#${j.id}\\s+done\\s+ping`));
      expect((await svc.run("queue", "list", "--state", "failed")).json.jobs).toEqual([]);
      expect((await svc.run("queue", "show", String(j.id))).json).toMatchObject({ id: j.id, state: "done" });
      expect((await svc.run("queue", "show", String(j.id), "--text")).out).toContain("state: done");
      expect((await svc.run("queue", "show", "999")).errJson.error.code).toBe("NOT_FOUND");
      expect((await svc.run("queue", "show", "x")).code).toBe(2);
      expect((await svc.run("extension", "ping", "--timeout", "5")).code).toBe(2);
      e.close();
    } finally { await svc.stop(); }
  });

  test("not connected -> NOT_CONNECTED exit 4, nothing enqueued", async () => {
    const svc = await startSvc();
    try {
      const r = await svc.run("extension", "ping");
      expect(r.code).toBe(4);
      expect(r.errJson.error.hint).toContain("robber extension pair");
      expect(await jobs(svc)).toEqual([]);
    } finally { await svc.stop(); }
  });

  test("jobs run strictly one at a time in order; cancel works only on queued jobs", async () => {
    const svc = await startSvc();
    try {
      const h = held();
      const e = await pairedExt(svc, { tools: h.tools });
      const first = svc.run("extension", "ping");
      await until(() => e.calls.length === 1);
      const queued = async (n: number) => until(async () => (await jobs(svc)).filter((j) => j.state === "queued").length === n);
      const second = svc.run("extension", "ping");
      await queued(1);
      const third = svc.run("extension", "ping");
      await queued(2);
      const [q3, q2, run1] = await jobs(svc);
      expect(run1.state).toBe("running");

      const c = await svc.run("queue", "cancel", String(q2.id));
      expect(c.json.state).toBe("cancelled");
      expect((await svc.run("queue", "cancel", String(run1.id))).errJson.error.code).toBe("INVALID_STATE");
      expect((await svc.run("queue", "cancel", "999")).errJson.error.code).toBe("NOT_FOUND");
      const s2 = await second;
      expect(s2.errJson.error).toMatchObject({ code: "CANCELLED", jobId: q2.id });
      expect(s2.errJson.error.hint).toContain("robber queue show");

      expect(e.calls.length).toBe(1);
      h.release();
      expect((await first).code).toBe(0);
      await until(() => e.calls.length === 2);
      h.release();
      expect((await third).code).toBe(0);
      expect(h.maxActive).toBe(1);
      expect((await svc.run("queue", "show", String(q3.id))).json.state).toBe("done");
      e.close();
    } finally { await svc.stop(); }
  });

  test("per-job timeout -> TIMEOUT, job failed", async () => {
    const svc = await startSvc();
    try {
      const h = held();
      const e = await pairedExt(svc, { tools: h.tools });
      const r = await svc.run("extension", "ping", "--timeout", "300");
      expect(r.code).toBe(1);
      expect(r.errJson.error.code).toBe("TIMEOUT");
      expect((await jobs(svc))[0]).toMatchObject({ state: "failed", code: "TIMEOUT" });
      h.release();
      e.close();
    } finally { await svc.stop(); }
  });

  test("extension disconnect mid read-only job: requeued, rerun on reconnect, the waiting CLI gets the result", async () => {
    const svc = await startSvc();
    try {
      const h = held();
      const e1 = await pairedExt(svc, { tools: h.tools });
      const call = svc.run("extension", "ping");
      await until(() => e1.calls.length === 1);
      e1.close();
      await until(async () => (await jobs(svc))[0]?.state === "queued");
      const e2 = await fakeExt(svc.port, { secret: e1.st.secret });
      const r = await call;
      expect(r.json).toEqual({ version: VERSION, tabs: 3 });
      expect((await jobs(svc))[0]).toMatchObject({ state: "done", attempts: 2 });
      e2.close();
    } finally { await svc.stop(); }
  });

  test("service killed mid-job: read-only requeued and finished after restart; side-effect -> unverified, never sent", async () => {
    const svc = await startSvc();
    try {
      const h = held();
      const e1 = await pairedExt(svc, { tools: h.tools });
      void svc.run("extension", "ping"); // its HTTP connection dies with the service
      await until(() => e1.calls.length === 1);
      process.kill(readPid(svc.dir), "SIGKILL");
      await until(() => e1.ws.readyState === WebSocket.CLOSED);
      // a side-effect job that was running when the service died
      const q = new Queue(join(svc.dir, "queue.db"));
      const w = q.enqueue("click", { id: "e1" }, "write", 1000);
      q.start(w.id);
      q.close();

      expect((await svc.run("service", "start")).code).toBe(0);
      const before = await jobs(svc);
      expect(before.find((j) => j.id === w.id)).toMatchObject({ state: "unverified" });
      expect(before.find((j) => j.tool === "ping")!.state).toBe("queued");
      const e2 = await fakeExt(svc.port, { secret: e1.st.secret });
      await until(async () => (await jobs(svc)).find((j) => j.tool === "ping")!.state === "done");
      expect(e2.calls.map((c) => c.tool)).toEqual(["ping"]);
      e2.close();
    } finally { await svc.stop(); }
  });
});
