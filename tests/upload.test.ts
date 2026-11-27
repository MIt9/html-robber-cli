import { describe, expect, test } from "bun:test";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { cli, pairedExt, startSvc, tmpDir } from "./helpers";

describe("upload (ticket 09)", () => {
  test("missing file or directory -> NOT_FOUND; >25MB -> UPLOAD_TOO_LARGE", async () => {
    const dir = tmpDir();
    const svc = await startSvc();
    try {
      const missing = await svc.run("upload", "e1", join(dir, "nope.txt"));
      expect(missing.code).toBe(1);
      expect(missing.errJson.error.code).toBe("NOT_FOUND");

      const sub = join(dir, "sub");
      mkdirSync(sub);
      const isDir = await svc.run("upload", "e1", sub);
      expect(isDir.code).toBe(1);
      expect(isDir.errJson.error.code).toBe("NOT_FOUND");

      const big = join(dir, "big.bin");
      writeFileSync(big, Buffer.alloc(26 * 1024 * 1024));
      const tooBig = await svc.run("upload", "e1", big);
      expect(tooBig.code).toBe(1);
      expect(tooBig.errJson.error.code).toBe("UPLOAD_TOO_LARGE");
    } finally {
      await svc.stop();
    }
  });

  test("without --confirm previews upload; with --confirm sends bytes (never paths) and persists only metadata", async () => {
    const dir = tmpDir();
    const f = join(dir, "hello.txt");
    writeFileSync(f, "hello robber");
    const svc = await startSvc();
    try {
      let received: any = null;
      await pairedExt(svc, {
        tools: {
          inspect: () => ({ action: "upload", tag: "input", type: "file", name: "Avatar" }),
          upload: (a) => {
            received = a;
            return {
              url: "https://shop.test/profile",
              appeared: [],
              disappeared: [],
              changed: [{ id: "e1", role: "textbox", name: "Avatar", from: { files: 0 }, to: { files: 1 } }],
              validation: [],
              requests: [],
            };
          },
        },
      });

      const prev = await svc.run("upload", "e1", f, "--text");
      expect(prev.code).toBe(0);
      expect(prev.out).toContain("Preview (not executed)");
      expect(received).toBeNull();

      const exec = await svc.run("upload", "e1", f, "--confirm", "--text");
      expect(exec.code).toBe(0);
      expect(received.files.length).toBe(1);
      expect(received.files[0].name).toBe("hello.txt");
      expect(Buffer.from(received.files[0].b64, "base64").toString("utf8")).toBe("hello robber");
      expect(received.paths).toBeUndefined();

      const jobs = (await svc.run("queue", "list")).json.jobs;
      const upJob = jobs.find((j: any) => j.tool === "upload");
      expect(upJob.args.files[0].b64).toBeUndefined();
    } finally {
      await svc.stop();
    }
  });

  test("help documents upload command", async () => {
    const r = await cli(["upload", "--help", "--json"], { ROBBER_PORT: "49871" });
    expect(r.code).toBe(0);
    expect(r.json.options.confirm).toBeDefined();
    expect(r.json.options.debugger).toBeDefined();
  });
});
