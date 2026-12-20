import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pairedExt, startSvc, tmpDir } from "./helpers";

// 1x1 transparent PNG, widened to 3x2 in the IHDR so width/height parsing is checked
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
png.writeUInt32BE(3, 16); png.writeUInt32BE(2, 20);

describe("shot", () => {
  test("writes the PNG with mode 600 and returns path/bytes/size without image data", async () => {
    const svc = await startSvc();
    try {
      await pairedExt(svc, { tools: { shot: () => ({ dataUrl: `data:image/png;base64,${png.toString("base64")}` }) } });
      const out = join(tmpDir(), "sub", "a.png");
      const r = await svc.run("shot", "--out", out);
      expect(r.code).toBe(0);
      expect(r.json).toEqual({ path: out, bytes: png.length, width: 3, height: 2 });
      expect(r.out).not.toContain("base64");
      expect(readFileSync(out).equals(png)).toBe(true);
      expect(statSync(out).mode & 0o777).toBe(0o600);
      const d = await svc.run("shot");
      expect(d.code).toBe(0); expect(d.json.path.startsWith(join(svc.dir, "shots"))).toBe(true); expect(existsSync(d.json.path)).toBe(true);
      const q = await svc.run("queue", "list");
      expect(q.out).not.toContain("base64"); // the image is not kept in queue.db
    } finally { await svc.stop(); }
  });

  test("an extension answer without a PNG is EXTENSION_ERROR", async () => {
    const svc = await startSvc();
    try {
      await pairedExt(svc, { tools: { shot: () => ({ dataUrl: "nope" }) } });
      expect((await svc.run("shot")).errJson.error.code).toBe("EXTENSION_ERROR");
    } finally { await svc.stop(); }
  });
});
