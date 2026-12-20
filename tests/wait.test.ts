import { describe, expect, test } from "bun:test";
import { cli, pairedExt, startSvc } from "./helpers";

describe("wait (ticket 10)", () => {
  test("requires at least one condition", async () => {
    const r = await cli(["wait"], { ROBBER_PORT: "49871" });
    expect(r.code).toBe(2);
    expect(r.errJson.error.code).toBe("USAGE");
  });

  test("wait --text <s> does not collide with global --text format flag", async () => {
    const svc = await startSvc();
    try {
      let got: any = null;
      await pairedExt(svc, {
        tools: {
          wait: (a) => {
            got = a;
            return { ok: true, matched: ["url", "text"], elapsedMs: 180, url: "https://spa.test/done" };
          },
        },
      });
      const r = await svc.run("wait", "--url", "*/done", "--text", "Complete", "--timeout", "5000", "--json");
      expect(r.code).toBe(0);
      expect(got.text).toBe("Complete");
      expect(got.url).toBe("*/done");
      expect(r.json.matched).toEqual(["url", "text"]);
    } finally {
      await svc.stop();
    }
  });

  test("wait returns matched condition and elapsedMs; TIMEOUT includes last observed", async () => {
    const svc = await startSvc();
    try {
      let got: any = null;
      await pairedExt(svc, {
        tools: {
          wait: (a) => {
            got = a;
            if (a.el === "e99") {
              throw Object.assign(new Error("Wait timed out after 500ms; last observed url=https://spa.test/loading"), { code: "TIMEOUT" });
            }
            return { ok: true, matched: ["url", "net-idle"], elapsedMs: 210, url: "https://spa.test/done" };
          },
        },
      });
      const ok = await svc.run("wait", "--url", "*/done", "--net-idle", "--timeout", "4000");
      expect(ok.code).toBe(0);
      expect(ok.json.matched).toEqual(["url", "net-idle"]);
      expect(ok.json.elapsedMs).toBe(210);
      expect(got.timeoutMs).toBe(4000);

      const to = await svc.run("wait", "--el", "e99", "--timeout", "500");
      expect(to.code).toBe(1);
      expect(to.errJson.error.code).toBe("TIMEOUT");
      expect(to.errJson.error.message).toContain("last observed");
    } finally {
      await svc.stop();
    }
  });

  test("wait --name polls fresh snapshots, optional --role, then --timeout gives TIMEOUT with nearest names", async () => {
    const svc = await startSvc();
    try {
      let polls = 0;
      await pairedExt(svc, { tools: {
        snap: () => ({ url: "https://x.test/", links: [], forms: [], elements: polls++ < 2 ? [{ id: "e1", role: "button", name: "Cancel" }] : [{ id: "e1", role: "button", name: "Cancel" }, { id: "e2", role: "textbox", name: "Текст поста" }] }),
        wait: () => ({ ok: true, matched: ["net-idle"], elapsedMs: 5, url: "https://x.test/" }),
      } });
      const ok = await svc.run("wait", "--name", "текст поста", "--role", "textbox", "--timeout", "8000");
      expect(ok.code).toBe(0); expect(ok.json.matched).toEqual(["name"]); expect(polls).toBe(3);
      const both = await svc.run("wait", "--net-idle", "--name", "Cancel", "--timeout", "8000");
      expect(both.json.matched).toEqual(["net-idle", "name"]);
      const to = await svc.run("wait", "--name", "Cancell now", "--role", "textbox", "--timeout", "600");
      expect(to.code).toBe(1); expect(to.errJson.error.code).toBe("TIMEOUT"); expect(to.errJson.error.message).toContain("No element named");
      expect((await svc.run("wait", "--role", "button")).code).toBe(2);
    } finally { await svc.stop(); }
  });
});
