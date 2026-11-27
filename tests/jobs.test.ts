import { describe, expect, test } from "bun:test";
import { fakeExt, pairedExt, readPid, rpcCall, ROOT, sleep, startSvc, until, VERSION } from "./helpers";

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
  const testWrite = async () => { await ping(); return { wrote: true }; };
  return { tools: { ping, testWrite }, gates, release: () => gates.shift()?.(), get maxActive() { return maxActive; } };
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

  test("service killed mid-job: read-only requeued and finished after restart", async () => {
    const svc = await startSvc();
    try {
      const h = held();
      const e1 = await pairedExt(svc, { tools: h.tools });
      void svc.run("extension", "ping"); // its HTTP connection dies with the service
      await until(() => e1.calls.length === 1);
      process.kill(readPid(svc.dir), "SIGKILL");
      await until(() => e1.ws.readyState === WebSocket.CLOSED);
      expect((await svc.run("service", "start")).code).toBe(0);
      expect((await jobs(svc))[0].state).toBe("queued");
      const e2 = await fakeExt(svc.port, { secret: e1.st.secret });
      await until(async () => (await jobs(svc))[0].state === "done");
      expect(e2.calls.map((c) => c.tool)).toEqual(["ping"]);
      e2.close();
    } finally { await svc.stop(); }
  });

  test("service killed with a side-effect job running and one queued: running -> unverified, queued -> cancelled ORPHANED; neither is sent again", async () => {
    const svc = await startSvc({ ROBBER_TEST_TOOLS: "1" });
    try {
      const h = held();
      const e1 = await pairedExt(svc, { tools: h.tools });
      void rpcCall(svc, "testWrite");
      await until(() => e1.calls.length === 1);
      void rpcCall(svc, "testWrite");
      await until(async () => (await jobs(svc)).length === 2);
      process.kill(readPid(svc.dir), "SIGKILL");
      await until(() => e1.ws.readyState === WebSocket.CLOSED);
      expect((await svc.run("service", "start")).code).toBe(0);
      const [queued, running] = await jobs(svc);
      expect(running).toMatchObject({ tool: "testWrite", state: "unverified" });
      expect(queued).toMatchObject({ tool: "testWrite", state: "cancelled", code: "ORPHANED" });
      const e2 = await fakeExt(svc.port, { secret: e1.st.secret, tools: h.tools });
      await sleep(300);
      expect(e2.calls).toEqual([]);
      e2.close();
    } finally { await svc.stop(); }
  });

  test("side-effect job: extension disconnect -> UNVERIFIED to the caller, never re-sent on reconnect", async () => {
    const svc = await startSvc({ ROBBER_TEST_TOOLS: "1" });
    try {
      const h = held();
      const e1 = await pairedExt(svc, { tools: h.tools });
      const r = rpcCall(svc, "testWrite");
      await until(() => e1.calls.length === 1);
      e1.close();
      const { error } = await r;
      expect(error).toMatchObject({ code: "UNVERIFIED" });
      expect(error.hint).toContain("check the page");
      expect((await jobs(svc))[0]).toMatchObject({ state: "unverified" });
      const e2 = await fakeExt(svc.port, { secret: e1.st.secret, tools: h.tools });
      await sleep(300);
      expect(e2.calls).toEqual([]);
      e2.close();
    } finally { await svc.stop(); }
  });

  test("side-effect job timeout -> TIMEOUT to the caller, job unverified; the next job waits for the late answer (one browser action at a time)", async () => {
    const svc = await startSvc({ ROBBER_TEST_TOOLS: "1" });
    try {
      const h = held();
      const e = await pairedExt(svc, { tools: h.tools });
      const { error } = await rpcCall(svc, "testWrite", 300);
      expect(error).toMatchObject({ code: "TIMEOUT" });
      expect(error.hint).toContain("may have run");
      expect((await jobs(svc))[0]).toMatchObject({ state: "unverified", code: "TIMEOUT" });
      const next = svc.run("extension", "ping");
      await sleep(500);
      expect(e.calls.length).toBe(1); // still busy with testWrite
      h.release(); // late answer arrives
      await until(() => e.calls.length === 2);
      h.release();
      expect((await next).code).toBe(0);
      expect(h.maxActive).toBe(1);
      e.close();
    } finally { await svc.stop(); }
  });

  test("a job not started by its deadline (timeout + queue wait) -> TIMEOUT, cancelled", async () => {
    const svc = await startSvc({ ROBBER_QUEUE_WAIT_MS: "300" });
    try {
      const h = held();
      const e = await pairedExt(svc, { tools: h.tools });
      const first = svc.run("extension", "ping", "--timeout", "5000");
      await until(() => e.calls.length === 1);
      const late = await svc.run("extension", "ping", "--timeout", "200");
      expect(late.errJson.error.code).toBe("TIMEOUT");
      expect(late.errJson.error.message).toContain("not started");
      expect((await jobs(svc))[0]).toMatchObject({ state: "cancelled", code: "TIMEOUT" });
      h.release();
      expect((await first).code).toBe(0);
      e.close();
    } finally { await svc.stop(); }
  });

  test("a job interrupted back to queued after its deadline -> TIMEOUT, the caller does not wait forever", async () => {
    const svc = await startSvc({ ROBBER_QUEUE_WAIT_MS: "300" });
    try {
      const h = held();
      const e1 = await pairedExt(svc, { tools: h.tools });
      const first = svc.run("extension", "ping", "--timeout", "5000");
      await until(() => e1.calls.length === 1);
      const t0 = Date.now();
      const second = svc.run("extension", "ping", "--timeout", "1000"); // deadline ~ t0 + 1300
      await until(async () => (await jobs(svc)).length === 2);
      await sleep(Math.max(0, t0 + 1000 - Date.now()));
      h.release(); // second starts ~t0+1000, its own timeout would end it ~t0+2000
      await until(() => e1.calls.length === 2);
      await sleep(Math.max(0, t0 + 1600 - Date.now()));
      e1.close(); // interrupted after the deadline: requeued, then expired
      const r = await second;
      expect(r.errJson.error.code).toBe("TIMEOUT");
      expect((await first).code).toBe(0);
    } finally { await svc.stop(); }
  }, 15_000);

  test("caller killed (Ctrl-C) while its job waits: the job is cancelled, never sent", async () => {
    const svc = await startSvc();
    try {
      const h = held();
      const e = await pairedExt(svc, { tools: h.tools });
      const first = svc.run("extension", "ping");
      await until(() => e.calls.length === 1);
      const p = Bun.spawn([process.execPath, "src/cli.ts", "extension", "ping"], { cwd: ROOT, env: { ...process.env, ...svc.env }, stdout: "ignore", stderr: "ignore" });
      await until(async () => (await jobs(svc)).length === 2);
      p.kill("SIGINT");
      await until(async () => (await jobs(svc))[0].state === "cancelled");
      h.release();
      expect((await first).code).toBe(0);
      await sleep(200);
      expect(e.calls.length).toBe(1);
      e.close();
    } finally { await svc.stop(); }
  });

  test("graceful stop mid-job: waiting callers get SERVICE_STOPPED with their job id", async () => {
    const svc = await startSvc();
    try {
      const h = held();
      const e = await pairedExt(svc, { tools: h.tools });
      const running = svc.run("extension", "ping");
      await until(() => e.calls.length === 1);
      const queued = svc.run("extension", "ping");
      await until(async () => (await jobs(svc)).length === 2);
      expect((await svc.run("service", "stop")).code).toBe(0);
      for (const r of [await running, await queued]) {
        expect(r.errJson.error.code).toBe("SERVICE_STOPPED");
        expect(r.errJson.error.jobId).toBeNumber();
        expect(r.code).toBe(6);
      }
      // nobody waits for them any more: cancelled, not rerun after the next start
      expect((await svc.run("service", "start")).code).toBe(0);
      expect((await jobs(svc)).map((j) => [j.state, j.code])).toEqual([["cancelled", "SERVICE_STOPPED"], ["cancelled", "SERVICE_STOPPED"]]);
      const e2 = await fakeExt(svc.port, { secret: e.st.secret });
      await sleep(300);
      expect(e2.calls).toEqual([]);
      e2.close();
    } finally { await svc.stop(); }
  });
});
