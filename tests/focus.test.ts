import { describe, expect, test } from "bun:test";
import { pairedExt, startSvc } from "./helpers";

describe("focus", () => {
  test("robber focus returns the extension answer; open --focus passes focus:true", async () => {
    const svc = await startSvc();
    try {
      const seen: any[] = [];
      await pairedExt(svc, { tools: {
        focus: () => ({ focused: true, tabId: 7, url: "https://e.test/" }),
        open: (a: any) => { seen.push(a); return { title: "T", url: "https://e.test/", text: "", textLength: 0, elements: [], links: [], forms: [] }; },
      } });
      const r = await svc.run("focus");
      expect(r.code).toBe(0);
      expect(r.json).toEqual({ focused: true, tabId: 7, url: "https://e.test/" });
      expect((await svc.run("open", "https://e.test/", "--focus", "--brief")).code).toBe(0);
      expect(seen[0].focus).toBe(true);
    } finally { await svc.stop(); }
  });
});
