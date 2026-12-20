import { describe, expect, test } from "bun:test";
import { buildCandidates, rankWithText, findElements, parseLayaScores } from "../src/find";
import { cli, pairedExt, startSvc } from "./helpers";

const SNAP = {
  title: "Shop",
  url: "https://shop.test/checkout",
  text: "Checkout",
  textLength: 8,
  elements: [
    { id: "e1", role: "searchbox", name: "Search catalog", type: "search", locators: ["#q"] },
    { id: "e2", role: "textbox", name: "Email address", type: "email", locators: ["#em"] },
    { id: "e3", role: "textbox", name: "Delivery address", type: "text", locators: ["#addr"] },
    { id: "e4", role: "button", name: "Pay now", type: "submit", locators: ["#pay"] },
  ],
  links: [
    { id: "e5", text: "Return policy", href: "https://shop.test/returns", locators: ['role=link[name="Return policy"]'] },
  ],
  forms: [
    { id: "f1", action: "https://shop.test/search", method: "get", fields: ["e1"] },
    { id: "f2", action: "https://shop.test/pay", method: "post", fields: ["e2", "e3", "e4"] },
  ],
  unsupported: [],
};

describe("find candidates & ranking (ticket 07)", () => {
  test("buildCandidates includes form context and filters by --form", () => {
    const all = buildCandidates(SNAP);
    expect(all.length).toBe(5);
    expect(all.find((c) => c.id === "e4")?.formId).toBe("f2");

    const f2Only = buildCandidates(SNAP, "f2");
    expect(f2Only.map((c) => c.id)).toEqual(["e2", "e3", "e4"]);
  });

  test("Laya scoring returns top-N when confident (>= threshold)", async () => {
    const res = await findElements(SNAP, "pay for order", {
      top: 3,
      threshold: 0.5,
      scoreWithLaya: async (cands) => cands.map((c) => (c.id === "e4" ? 0.92 : c.id === "e2" ? 0.4 : 0.1)),
    });
    expect(res.laya).toBe(true);
    expect(res.confident).toBe(true);
    expect(res.matches.length).toBe(3);
    expect(res.matches[0]!.id).toBe("e4");
    expect(res.matches[0]!.confidence).toBeCloseTo(0.92, 2);
  });

  test("a weak, unrelated match is not found: matches [] with found:false (no login control on the page)", async () => {
    const page = {
      ...SNAP, forms: [],
      elements: [{ id: "e1", role: "searchbox", name: "Пошук", type: "search", locators: ["#q"] }],
      links: [{ id: "e2", text: "Всі блоги", href: "https://dou.test/blogs", locators: ["#b"] }, { id: "e3", text: "Форум", href: "https://dou.test/forum", locators: ["#f"] }],
    };
    const res = await findElements(page, "Log in", { scoreWithLaya: async (cands) => cands.map((c) => (c.id === "e2" ? 0.626 : 0.2)) });
    expect(res.found).toBe(false);
    expect(res.confident).toBe(false);
    expect(res.matches).toEqual([]);
    expect(res.candidates!.length).toBeGreaterThan(0);
    const text = await findElements(page, "Log in", { scoreWithLaya: async () => null });
    expect(text.found).toBe(false);
    // the same score on a control that shares a word with the intent is found
    const withLogin = { ...page, links: [...page.links, { id: "e4", text: "Login", href: "https://dou.test/login", locators: ["#l"] }] };
    const ok = await findElements(withLogin, "Log in", { scoreWithLaya: async (cands) => cands.map((c) => (c.id === "e4" ? 0.7 : c.id === "e2" ? 0.626 : 0.2)) });
    expect(ok.found).toBe(true);
    expect(ok.matches[0]!.id).toBe("e4");
  });

  test("below threshold returns no matches with found: false and weak candidates", async () => {
    const many = {
      ...SNAP,
      elements: Array.from({ length: 15 }, (_, i) => ({
        id: `e${i + 1}`,
        role: "button",
        name: `Action ${i + 1}`,
        locators: [`#b${i + 1}`],
      })),
      links: [],
      forms: [],
    };
    const res = await findElements(many, "something obscure", {
      top: 3,
      threshold: 0.7,
      scoreWithLaya: async (cands) => cands.map((_, i) => 0.3 - i * 0.01),
    });
    expect(res.confident).toBe(false);
    expect(res.found).toBe(false);
    expect(res.matches).toEqual([]);
    expect(res.candidates!.length).toBe(5);
  });

  test("Laya unavailable falls back to text-match ranking with laya: false (including Ukrainian)", async () => {
    const ukSnap = {
      ...SNAP,
      elements: [
        { id: "e1", role: "textbox", name: "Електронна пошта", type: "email", locators: ["#em"] },
        { id: "e2", role: "button", name: "Оплатити замовлення", type: "submit", locators: ["#pay"] },
      ],
      links: [],
      forms: [],
    };
    const res = await findElements(ukSnap, "оплатити", {
      top: 3,
      threshold: 0.5,
      scoreWithLaya: async () => null,
    });
    expect(res.laya).toBe(false);
    expect(res.matches[0]!.id).toBe("e2");
  });

  test("rankWithText handles no-match gracefully", () => {
    const ranked = rankWithText(buildCandidates(SNAP), "zzzznonexistent");
    expect(ranked.length).toBe(5);
    expect(ranked[0]!.confidence).toBe(0);
  });

  test("parseLayaScores normalizes match_score 0..4 and rejects error lines", () => {
    expect(parseLayaScores('{"match_score":2.0}\n{"match_score":4.0}\n', 2)).toEqual([0.5, 1]);
    expect(parseLayaScores('{"error":"bad"}\n{"match_score":2.0}\n', 2)).toBeNull();
    expect(parseLayaScores('{"match_score":2.0}\n', 2)).toBeNull();
  });

  test("empty intent or invalid --top fails with USAGE before snap", async () => {
    const svc = await startSvc({ ROBBER_LAYA_DISABLE: "1" });
    try {
      expect((await svc.run("find", "")).code).toBe(2);
      expect((await svc.run("find", "   ")).code).toBe(2);
      expect((await svc.run("find", "buy", "--top", "0")).code).toBe(2);
    } finally {
      await svc.stop();
    }
  });
});

describe("robber find CLI & service integration (ticket 07)", () => {
  test("find via service returns ranked elements and supports --form and --top", async () => {
    const svc = await startSvc({ ROBBER_LAYA_DISABLE: "1" });
    try {
      await pairedExt(svc, {
        tools: {
          snap: () => SNAP,
        },
      });
      const r = await svc.run("find", "email", "--form", "f2", "--top", "2", "--text");
      expect(r.code).toBe(0);
      expect(r.out).toContain("e2");
      expect(r.out).toContain("laya: false");

      const j = await svc.run("find", "email", "--form", "f2", "--top", "2");
      expect(j.code).toBe(0);
      expect(j.json.laya).toBe(false);
      expect(j.json.matches[0].id).toBe("e2");
      expect(j.json.matches.length).toBeLessThanOrEqual(2);
    } finally {
      await svc.stop();
    }
  });

  test("help documents find command", async () => {
    const r = await cli(["find", "--help", "--json"], { ROBBER_PORT: "49871" });
    expect(r.code).toBe(0);
    expect(r.json.options.top).toBeDefined();
    expect(r.json.options.form).toBeDefined();
  });
});
