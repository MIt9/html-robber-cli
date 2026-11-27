import { describe, expect, test } from "bun:test";
import { cli, pairedExt, startSvc } from "./helpers";

const DIFF_OK = {
  url: "https://shop.test/done",
  urlChanged: { from: "https://shop.test/form", to: "https://shop.test/done" },
  appeared: [],
  disappeared: [],
  changed: [],
  validation: [],
  requests: [{ url: "https://shop.test/api/order", type: "fetch", durationMs: 25 }],
};

describe("side-effect rules + submit (ticket 05)", () => {
  test("risky click without --confirm returns preview:true (exit 0) and does NOT run click", async () => {
    const svc = await startSvc();
    try {
      let clicked = false;
      await pairedExt(svc, {
        tools: {
          inspect: () => ({ action: "click", tag: "button", type: "submit", role: "button", name: "Buy now", form: { method: "POST", action: "https://shop.test/checkout" } }),
          click: () => { clicked = true; return DIFF_OK; },
        },
      });
      const r = await svc.run("click", "e3", "--text");
      expect(r.code).toBe(0);
      expect(clicked).toBe(false);
      expect(r.out).toContain("Preview (not executed)");
      expect(r.out).toContain("--confirm");

      const j = await svc.run("click", "e3");
      expect(j.code).toBe(0);
      expect(j.json.preview).toBe(true);
      expect(j.json.reasons.length).toBeGreaterThan(0);
      expect(clicked).toBe(false);
    } finally {
      await svc.stop();
    }
  });

  test("safe click runs immediately without --confirm", async () => {
    const svc = await startSvc();
    try {
      let clicked = false;
      await pairedExt(svc, {
        tools: {
          inspect: () => ({ action: "click", tag: "button", type: "button", role: "button", name: "Show more" }),
          click: () => { clicked = true; return { ...DIFF_OK, urlChanged: undefined, url: "https://shop.test/form" }; },
        },
      });
      const r = await svc.run("click", "e2");
      expect(r.code).toBe(0);
      expect(clicked).toBe(true);
      expect(r.json.preview).toBeUndefined();
    } finally {
      await svc.stop();
    }
  });

  test("risky click with --confirm executes and returns diff", async () => {
    const svc = await startSvc();
    try {
      let clicked = false;
      await pairedExt(svc, {
        tools: {
          inspect: () => ({ action: "click", tag: "button", type: "submit", role: "button", name: "Delete" }),
          click: () => { clicked = true; return DIFF_OK; },
        },
      });
      const r = await svc.run("click", "e3", "--confirm");
      expect(r.code).toBe(0);
      expect(clicked).toBe(true);
      expect(r.json.requests.length).toBe(1);
    } finally {
      await svc.stop();
    }
  });

  test("submit POST form: preview without --confirm, executes with --confirm and returns diff", async () => {
    const svc = await startSvc();
    try {
      let submitted = false;
      await pairedExt(svc, {
        tools: {
          inspect: () => ({ action: "submit", tag: "form", name: "f1", form: { method: "POST", action: "https://shop.test/order" } }),
          submit: () => { submitted = true; return DIFF_OK; },
        },
      });
      const prev = await svc.run("submit", "f1");
      expect(prev.code).toBe(0);
      expect(prev.json.preview).toBe(true);
      expect(prev.json.reasons).toContain("form method POST");
      expect(submitted).toBe(false);

      const exec = await svc.run("submit", "f1", "--confirm", "--text");
      expect(exec.code).toBe(0);
      expect(submitted).toBe(true);
      expect(exec.out).toContain("https://shop.test/form -> https://shop.test/done");
      expect(exec.out).toContain("https://shop.test/api/order");
    } finally {
      await svc.stop();
    }
  });

  test("risky follow (/logout) previews without --confirm and executes with --confirm", async () => {
    const svc = await startSvc();
    try {
      let followed = false;
      await pairedExt(svc, {
        tools: {
          inspect: () => ({ action: "follow", tag: "a", role: "link", name: "Log out", href: "https://shop.test/logout" }),
          follow: () => { followed = true; return DIFF_OK; },
        },
      });
      const prev = await svc.run("follow", "e9");
      expect(prev.code).toBe(0);
      expect(prev.json.preview).toBe(true);
      expect(followed).toBe(false);

      const exec = await svc.run("follow", "e9", "--confirm");
      expect(exec.code).toBe(0);
      expect(followed).toBe(true);
    } finally {
      await svc.stop();
    }
  });

  test("interrupted submit job becomes unverified and is never auto-retried on reconnect", async () => {
    const svc = await startSvc();
    try {
      let calls = 0;
      const ext = await pairedExt(svc, {
        tools: {
          inspect: () => ({ action: "submit", tag: "form", form: { method: "POST", action: "https://shop.test/pay" } }),
          submit: async () => {
            calls++;
            await new Promise((r) => setTimeout(r, 200));
            return DIFF_OK;
          },
        },
      });
      const pending = svc.run("submit", "f1", "--confirm");
      setTimeout(() => ext.close(), 60);
      const r = await pending;
      expect(r.code).toBe(1);
      expect(r.errJson.error.code).toBe("UNVERIFIED");

      // Reconnect extension: job must NOT be re-run
      await pairedExt(svc, { tools: { submit: () => { calls++; return DIFF_OK; } } });
      await new Promise((r) => setTimeout(r, 150));
      expect(calls).toBe(1);
      const jobs = (await svc.run("queue", "list")).json.jobs;
      expect(jobs.some((j: any) => j.tool === "submit" && j.state === "unverified")).toBe(true);
    } finally {
      await svc.stop();
    }
  });

  test("help documents submit and --confirm on click/submit/follow", async () => {
    const s = await cli(["submit", "--help", "--json"], { ROBBER_PORT: "49871" });
    expect(s.code).toBe(0);
    expect(s.json.options.confirm).toBeDefined();
    expect(s.json.options.snap).toBeDefined();
    const c = await cli(["click", "--help", "--json"], { ROBBER_PORT: "49871" });
    expect(c.json.options.confirm).toBeDefined();
  });
});
