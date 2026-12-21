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
    expect(r.json.options.trigger).toBeDefined();
  });

  const SNAP = {
    title: "Chat", url: "https://chat.test/", text: "", textLength: 0, forms: [], links: [], unsupported: [], embedded: [],
    elements: [
      { id: "e1", role: "button", name: "Add files and more", type: "button", locators: [] },
      { id: "e2", role: "file input", name: "file input", type: "file", files: 0, hidden: true, accept: "image/*", multiple: true, locators: [] },
    ],
  };

  test("snap --hidden asks the extension for hidden inputs and --brief shows their traits; default does not ask", async () => {
    const svc = await startSvc();
    try {
      const asked: any[] = [];
      await pairedExt(svc, { tools: { snap: (a) => { asked.push(a); return SNAP; } } });
      const plain = await svc.run("snap", "--brief");
      expect(plain.code).toBe(0);
      expect(asked[0].hidden).toBeUndefined();
      const r = await svc.run("snap", "--hidden", "--brief", "--grep", "file input");
      expect(r.code).toBe(0);
      expect(asked[1].hidden).toBe(true);
      expect(r.json.elements).toEqual([{ id: "e2", role: "file input", name: "file input", type: "file", hidden: true, accept: "image/*", multiple: true }]);
    } finally {
      await svc.stop();
    }
  });

  test("upload --name resolves a hidden file input from a --hidden snapshot, then uploads by id", async () => {
    const f = join(tmpDir(), "a.txt");
    writeFileSync(f, "x");
    const svc = await startSvc();
    try {
      let asked: any = null, received: any = null;
      await pairedExt(svc, { tools: {
        snap: (a) => { asked = a; return SNAP; },
        inspect: () => ({ action: "upload", tag: "input", type: "file", name: "file input" }),
        upload: (a) => { received = a; return { url: "https://chat.test/", appeared: [], disappeared: [], changed: [], validation: [], requests: [] }; },
      } });
      const r = await svc.run("upload", "--name", "file input", f, "--confirm");
      expect(r.code).toBe(0);
      expect(asked.hidden).toBe(true);
      expect(received.id).toBe("e2");
      expect(received.files[0].name).toBe("a.txt");
    } finally {
      await svc.stop();
    }
  });

  test("upload --trigger previews without touching the page; --confirm sends the trigger id and bytes", async () => {
    const f = join(tmpDir(), "a.txt");
    writeFileSync(f, "hello robber");
    const svc = await startSvc();
    try {
      let asked: any = null, inspected: any = null, received: any = null;
      await pairedExt(svc, { tools: {
        snap: (a) => { asked = a; return SNAP; },
        inspect: (a) => { inspected = a; return { action: a.action, tag: "button", type: "button", name: "Add files and more" }; },
        upload: (a) => { received = a; return { url: "https://chat.test/", appeared: [], disappeared: [], changed: [], validation: [], requests: [], fileInput: { how: "captured", files: 1 } }; },
      } });
      const prev = await svc.run("upload", "--trigger", "Add files and more", f);
      expect(prev.code).toBe(0);
      expect(prev.json).toMatchObject({ preview: true, action: "upload", trigger: "e1" });
      expect(prev.json.summary).toContain("Add files and more");
      expect(asked.hidden).toBeUndefined(); // the trigger is found in a normal snapshot
      expect(inspected).toMatchObject({ action: "click", id: "e1" });
      expect(received).toBeNull();

      const exec = await svc.run("upload", "--trigger", "add files", f, "--confirm");
      expect(exec.code).toBe(0);
      expect(exec.json.fileInput).toMatchObject({ how: "captured" });
      expect(received.trigger).toBe("e1");
      expect(received.id).toBeUndefined();
      expect(received.debugger).toBeUndefined();
      expect(Buffer.from(received.files[0].b64, "base64").toString()).toBe("hello robber");

      const job = (await svc.run("queue", "list")).json.jobs.find((j: any) => j.tool === "upload");
      expect(job.args.trigger).toBe("e1");
      expect(job.args.files[0].b64).toBeUndefined();
    } finally {
      await svc.stop();
    }
  });

  test("upload --trigger rejects --name and --debugger before any snapshot", async () => {
    const f = join(tmpDir(), "a.txt");
    writeFileSync(f, "x");
    const svc = await startSvc();
    try {
      expect((await svc.run("upload", "--trigger", "Plus", "--name", "x", f)).code).toBe(2);
      expect((await svc.run("upload", "--trigger", "Plus", "--debugger", f)).code).toBe(2);
      expect((await svc.run("upload", "--trigger", "Plus")).code).toBe(2); // no path
    } finally {
      await svc.stop();
    }
  });
});
