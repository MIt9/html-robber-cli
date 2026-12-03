import { describe, expect, test } from "bun:test";
import { pairedExt, startSvc } from "./helpers";

describe("HALT + service resume (ticket 06)", () => {
  test("read-only job hitting HALT returns exit 3, keeps job queued, and blocks new jobs until resume", async () => {
    const svc = await startSvc();
    try {
      let calls = 0;
      const ext = await pairedExt(svc, {
        tools: {
          snap: () => {
            calls++;
            if (calls === 1) throw Object.assign(new Error("captcha: Cloudflare Turnstile"), { code: "HALT" });
            return { title: "OK", url: "https://shop.test", text: "hi", textLength: 2, elements: [], links: [], forms: [], unsupported: [] };
          },
        },
      });

      const first = await svc.run("snap");
      expect(first.code).toBe(3);
      expect(first.errJson.error.code).toBe("HALT");
      expect(first.errJson.error.message).toContain("Cloudflare Turnstile");

      // Subsequent job is refused immediately with HALT, exit 3, without reaching extension
      const second = await svc.run("snap");
      expect(second.code).toBe(3);
      expect(second.errJson.error.code).toBe("HALT");
      expect(calls).toBe(1);

      // status & doctor show HALT reason
      const st = (await svc.run("service", "status", "--text"));
      expect(st.out).toContain("HALTED");
      expect(st.out).toContain("Cloudflare Turnstile");
      const doc = await svc.run("doctor");
      expect(doc.code).toBe(1);
      expect(doc.json.checks.find((c: any) => c.name === "halt").ok).toBe(false);

      // Read-only job stayed queued
      const q1 = (await svc.run("queue", "list")).json.jobs;
      expect(q1.some((j: any) => j.tool === "snap" && j.state === "queued")).toBe(true);

      // Resume clears HALT, sends resume to extension, and runs the queued read-only job
      const res = await svc.run("service", "resume");
      expect(res.code).toBe(0);
      expect(res.json.resumed).toBe(true);
      expect(res.json.wasHalted).toBe(true);
      await new Promise((r) => setTimeout(r, 150));
      expect(ext.received.some((m: any) => m.type === "resume")).toBe(true);
      expect(calls).toBe(2);

      const q2 = (await svc.run("queue", "list")).json.jobs;
      expect(q2.every((j: any) => j.state === "done")).toBe(true);
    } finally {
      await svc.stop();
    }
  });

  test("side-effect job hitting HALT becomes unverified and is never retried after resume", async () => {
    const svc = await startSvc();
    try {
      let clicks = 0;
      await pairedExt(svc, {
        tools: {
          inspect: () => ({ action: "click", tag: "button", type: "submit", name: "Buy" }),
          click: () => {
            clicks++;
            throw Object.assign(new Error("login_wall: password form on /login"), { code: "HALT" });
          },
        },
      });
      const r = await svc.run("click", "e1", "--confirm");
      expect(r.code).toBe(3);
      expect(r.errJson.error.code).toBe("HALT");

      const q1 = (await svc.run("queue", "list")).json.jobs;
      expect(q1.some((j: any) => j.tool === "click" && j.state === "unverified")).toBe(true);

      await svc.run("service", "resume");
      await new Promise((r) => setTimeout(r, 100));
      expect(clicks).toBe(1);
    } finally {
      await svc.stop();
    }
  });

  test("HALT persists across service restart until service resume", async () => {
    const svc = await startSvc();
    try {
      await pairedExt(svc, {
        tools: {
          snap: () => { throw Object.assign(new Error("checkpoint: /checkpoint"), { code: "HALT" }); },
        },
      });
      expect((await svc.run("snap")).code).toBe(3);

      await svc.run("service", "stop");
      expect((await svc.run("service", "start")).code).toBe(0);
      const st = await svc.run("service", "status");
      expect(st.json.halt?.reason).toContain("/checkpoint");
      expect((await svc.run("snap")).code).toBe(3);

      expect((await svc.run("service", "resume")).code).toBe(0);
      expect((await svc.run("service", "status")).json.halt).toBeNull();
    } finally {
      await svc.stop();
    }
  });
});

describe("HALT per host", () => {
  test("a captcha stops only its host; the popup resume reopens it", async () => {
    const svc = await startSvc();
    try {
      const opened: string[] = [];
      let solved = false;
      const ext = await pairedExt(svc, {
        tools: {
          open: (a: any) => {
            opened.push(a.url);
            if (!solved && a.url.includes("blocked.test")) throw Object.assign(new Error("captcha: widget on blocked.test"), { code: "HALT", host: "blocked.test" });
            return { title: "OK", url: a.url, text: "hi", textLength: 2, elements: [], links: [], forms: [], unsupported: [] };
          },
        },
      });
      expect((await svc.run("open", "https://blocked.test/a")).code).toBe(3);
      expect((await svc.run("open", "https://blocked.test/b")).code).toBe(3);
      expect((await svc.run("open", "https://other.test/")).code).toBe(0);
      expect(opened).toEqual(["https://blocked.test/a", "https://other.test/"]);
      const st = (await svc.run("service", "status")).json;
      expect(st.halt).toBeNull();
      expect(st.hostHalts.map((h: any) => h.host)).toEqual(["blocked.test"]);

      solved = true;
      ext.send({ type: "resume", host: "blocked.test" });
      await new Promise((r) => setTimeout(r, 150));
      expect((await svc.run("open", "https://blocked.test/a")).code).toBe(0);
    } finally {
      await svc.stop();
    }
  });
});
