import { describe, expect, test } from "bun:test";
import { pairedExt, startSvc } from "./helpers";

const pagesOf = async (svc: any, text: string, limit: number) => {
  let got = "", from = 0;
  for (let i = 0; i < 1000; i++) {
    const r = await svc.run("snap", "--text-from", String(from), "--text-limit", String(limit));
    expect(r.json.textFrom).toBe(from);
    expect(r.json.textEnd - from).toBe(r.json.text.length);
    expect(r.json.text.isWellFormed()).toBe(true); // no lone surrogate: the page survives a UTF-8 consumer
    got += r.json.text;
    if (r.json.nextTextFrom === undefined) return got;
    from = r.json.nextTextFrom;
  }
  throw new Error("paging did not terminate");
};

const SNAP = { title: "Long", url: "https://shop.test/long", textLength: 0, elements: [], links: [], forms: [], unsupported: [] };

describe("text paging is lossless", () => {
  test("concatenating --text-from pages reproduces the whole text, spaces at page edges included", async () => {
    const svc = await startSvc();
    try {
      const text = Array.from({ length: 700 }, (_, i) => `word${i}`).join(" ") + " ";  // trailing space survives
      await pairedExt(svc, { tools: { snap: () => ({ ...SNAP, text, textLength: text.length }) } });
      for (const limit of [1000, 999]) expect(await pagesOf(svc, text, limit)).toBe(text);
      // astral characters: a window edge must not cut a surrogate pair
      const emoji = "ab\u{1F600}".repeat(12);
      await pairedExt(svc, { tools: { snap: () => ({ ...SNAP, text: emoji, textLength: emoji.length }) } });
      for (const limit of [1, 2, 3, 7]) expect(await pagesOf(svc, emoji, limit)).toBe(emoji);
    } finally { await svc.stop(); }
  }, 30_000);
});
