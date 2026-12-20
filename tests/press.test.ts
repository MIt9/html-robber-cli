import { describe, expect, test } from "bun:test";
import { pairedExt, startSvc } from "./helpers";

const DIFF = { url: "https://dev.test/new", appeared: [], disappeared: [], changed: [], validation: [], requests: [], input: "trusted" };

describe("press / type", () => {
  test("press forwards the canonical key and optional id; non-activating keys never preview", async () => {
    const svc = await startSvc();
    try {
      const seen: any[] = [];
      await pairedExt(svc, { tools: {
        inspect: (a) => ({ action: a.action, tag: "input", type: "text", name: "Tags", form: { method: "POST", action: "https://dev.test/articles" } }),
        press: (a) => { seen.push(a); return DIFF; },
      } });
      expect((await svc.run("press", ",", "e4")).json).toEqual(DIFF);
      expect((await svc.run("press", "esc")).json.input).toBe("trusted");
      expect((await svc.run("press", "arrowdown", "e4", "--synthetic", "--snap")).code).toBe(0);
      expect(seen[0]).toMatchObject({ key: ",", id: "e4", snap: false, synthetic: false });
      expect(seen[1].key).toBe("Escape"); expect("id" in seen[1]).toBe(false);
      expect(seen[2]).toMatchObject({ key: "ArrowDown", synthetic: true, snap: true });
      expect((await svc.run("press", "F13")).code).toBe(2);
      expect((await svc.run("press")).code).toBe(2);
    } finally { await svc.stop(); }
  });

  test("Enter that would submit a POST form previews unless --confirm (same rule as click/submit)", async () => {
    const svc = await startSvc();
    try {
      let n = 0;
      await pairedExt(svc, { tools: {
        inspect: (a) => ({ action: a.action, tag: "input", type: "text", name: "Title", form: { method: "POST", action: "https://dev.test/articles" } }),
        press: () => { n++; return DIFF; },
      } });
      const r = await svc.run("press", "Enter", "e1");
      expect(r.json).toMatchObject({ preview: true, action: "press", id: "e1" });
      expect(r.json.reasons).toContain("form method POST");
      expect(r.json.summary).toContain("press Enter");
      expect(n).toBe(0);
      expect((await svc.run("press", "enter", "e1", "--confirm")).json).toEqual(DIFF);
      expect(n).toBe(1);
      expect((await svc.run("press", "Enter", "e1", "--text")).out).toContain("Preview");
    } finally { await svc.stop(); }
  });

  test("type forwards text and delay, rejects control characters", async () => {
    const svc = await startSvc();
    try {
      const seen: any[] = [];
      await pairedExt(svc, { tools: { type: (a) => { seen.push(a); return DIFF; } } });
      expect((await svc.run("type", "e4", "robot,cli,")).json).toEqual(DIFF);
      await svc.run("type", "e4", "x", "--delay", "0");
      expect(seen[0]).toMatchObject({ id: "e4", text: "robot,cli,", delay: 5 });
      expect(seen[1].delay).toBe(0);
      expect((await svc.run("type", "e4", "a\nb")).code).toBe(2);
      expect((await svc.run("type", "e4", "a", "--delay", "-1")).code).toBe(2);
    } finally { await svc.stop(); }
  });
});
