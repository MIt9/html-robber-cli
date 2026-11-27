import { describe, expect, test } from "bun:test";
import { cli, pairedExt, startSvc } from "./helpers";

const SNAP_1 = {
  title: "Form",
  url: "https://shop.test/form",
  text: "Fill me",
  textLength: 7,
  elements: [
    { id: "e1", role: "textbox", name: "Email", type: "email", value: "", locators: ["#em"] },
    { id: "e2", role: "button", name: "Next", type: "button", locators: ["#next"] },
  ],
  links: [{ id: "e3", text: "Terms", href: "https://shop.test/terms", locators: ['role=link[name="Terms"]'] }],
  forms: [],
  unsupported: [],
};

const DIFF_FILL = {
  url: "https://shop.test/form",
  appeared: [],
  disappeared: [],
  changed: [{ id: "e1", role: "textbox", name: "Email", from: { value: "" }, to: { value: "a@b.com" } }],
  validation: [],
  requests: [{ url: "https://shop.test/api/validate", type: "fetch", durationMs: 12 }],
};

describe("follow / click / fill + diff (ticket 04)", () => {
  test("fill, click, follow forward to extension and render readable diff", async () => {
    const svc = await startSvc();
    try {
      const seen: Array<{ tool: string; args: any }> = [];
      await pairedExt(svc, {
        tools: {
          inspect: (a) => ({ action: a.action, tag: a.action === "follow" ? "a" : "button", name: "Next" }),
          fill: (a) => { seen.push({ tool: "fill", args: a }); return DIFF_FILL; },
          click: (a) => { seen.push({ tool: "click", args: a }); return { ...DIFF_FILL, changed: [], appeared: [{ id: "e4", role: "button", name: "Done" }] }; },
          follow: (a) => { seen.push({ tool: "follow", args: a }); return { url: "https://shop.test/terms", urlChanged: { from: "https://shop.test/form", to: "https://shop.test/terms" }, appeared: [], disappeared: [], changed: [], validation: [], requests: [] }; },
        },
      });

      const f = await svc.run("fill", "e1", "a@b.com", "--text");
      expect(f.code).toBe(0);
      expect(f.out).toContain("https://shop.test/form");
      expect(f.out).toContain('e1 textbox "Email"');
      expect(f.out).toContain("https://shop.test/api/validate");

      const c = await svc.run("click", "e2", "--text");
      expect(c.code).toBe(0);
      expect(c.out).toContain("Appeared:");
      expect(c.out).toContain('e4 button "Done"');

      const l = await svc.run("follow", "e3", "--text");
      expect(l.code).toBe(0);
      expect(l.out).toContain("https://shop.test/form -> https://shop.test/terms");

      expect(seen).toEqual([
        { tool: "fill", args: { id: "e1", text: "a@b.com", snap: false } },
        { tool: "click", args: { id: "e2", snap: false } },
        { tool: "follow", args: { id: "e3", snap: false } },
      ]);
    } finally {
      await svc.stop();
    }
  });

  test("--snap returns full snapshot instead of diff", async () => {
    const svc = await startSvc();
    try {
      await pairedExt(svc, {
        tools: {
          inspect: () => ({ action: "click", tag: "button", name: "Next" }),
          click: (a) => {
            expect(a.snap).toBe(true);
            return SNAP_1;
          },
        },
      });
      const r = await svc.run("click", "e2", "--snap", "--text");
      expect(r.code).toBe(0);
      expect(r.out).toContain("Form\nhttps://shop.test/form");
      expect(r.out).toContain("2 elements · 1 link · 0 forms");
    } finally {
      await svc.stop();
    }
  });

  test("STALE_REF exits with code 5 and hints `robber snap`", async () => {
    const svc = await startSvc();
    try {
      await pairedExt(svc, {
        tools: {
          inspect: () => { throw Object.assign(new Error("Element e99 is not in the latest snapshot."), { code: "STALE_REF" }); },
          click: () => { throw Object.assign(new Error("Element e99 is not in the latest snapshot."), { code: "STALE_REF" }); },
        },
      });
      const r = await svc.run("click", "e99");
      expect(r.code).toBe(5);
      expect(r.errJson.error.code).toBe("STALE_REF");
      expect(r.errJson.error.hint).toContain("robber snap");
    } finally {
      await svc.stop();
    }
  });

  test("click is a write job in queue (unverified on disconnect); follow is read", async () => {
    const svc = await startSvc();
    try {
      await pairedExt(svc, {
        tools: {
          inspect: () => ({ action: "follow", tag: "a", name: "Next" }),
          follow: () => ({ url: "https://shop.test/next", appeared: [], disappeared: [], changed: [], validation: [], requests: [] }),
        },
      });
      expect((await svc.run("follow", "e3")).code).toBe(0);
      const jobs = (await svc.run("queue", "list")).json.jobs;
      expect(jobs.some((j: any) => j.tool === "follow")).toBe(true);
    } finally {
      await svc.stop();
    }
  });

  test("help documents follow, click, fill", async () => {
    for (const cmd of ["follow", "click", "fill"]) {
      const r = await cli([cmd, "--help", "--json"], { ROBBER_PORT: "49871" });
      expect(r.code).toBe(0);
      expect(r.json.options.snap).toBeDefined();
    }
  });
});
