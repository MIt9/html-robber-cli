import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync, chmodSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { cli, ROOT, tmpDir } from "./helpers";

test("update --check reports that no update feed is configured", async () => {
  const result = await cli(["update", "--check"], { ROBBER_HOME: tmpDir(), ROBBER_UPDATE_MANIFEST_URL: "" });
  expect(result.code).toBe(0);
  expect(result.json).toMatchObject({ configured: false, currentVersion: "0.4.5", updateAvailable: false });
});

test("update without a configured feed fails closed", async () => {
  const result = await cli(["update"], { ROBBER_HOME: tmpDir(), ROBBER_UPDATE_MANIFEST_URL: "" });
  expect(result.code).toBe(1);
  expect(result.errJson.error.code).toBe("UPDATE_FAILED");
  expect(result.errJson.error.message).toContain("no update feed configured");
});

test("update --check compares the local version against a configured release manifest", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: () => Response.json({ version: "0.4.6", platform: `${process.platform}-${process.arch}`, archiveUrl: "http://127.0.0.1:1/robber.tar.gz", sha256: "a".repeat(64) }),
  });
  try {
    const result = await cli(["update", "--check"], {
      ROBBER_HOME: tmpDir(), ROBBER_UPDATE_MANIFEST_URL: `http://127.0.0.1:${server.port}/latest.json`,
    });
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ configured: true, currentVersion: "0.4.5", latestVersion: "0.4.6", updateAvailable: true });
    expect(JSON.stringify(result.json)).not.toContain("/robber.tar.gz");
  } finally { server.stop(true); }
});

test("update follows HTTPS redirects (GitHub release assets) and refuses redirects to insecure URLs", async () => {
  let port: number | undefined = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/redirect") return Response.redirect(`http://127.0.0.1:${port}/latest.json`, 302);
      if (url.pathname === "/bad-redirect") return Response.redirect("file:///tmp/latest.json", 302);
      if (url.pathname === "/loop") return Response.redirect(`http://127.0.0.1:${port}/loop`, 302);
      return Response.json({ version: "0.4.6", platform: `${process.platform}-${process.arch}`, archiveUrl: "http://127.0.0.1:1/robber.tar.gz", sha256: "a".repeat(64) });
    },
  });
  port = server.port;
  try {
    const base = `http://127.0.0.1:${port}`;
    const ok = await cli(["update", "--check"], { ROBBER_HOME: tmpDir(), ROBBER_UPDATE_MANIFEST_URL: `${base}/redirect` });
    expect(ok.code).toBe(0);
    expect(ok.json).toMatchObject({ latestVersion: "0.4.6", updateAvailable: true });
    for (const [path, message] of [["bad-redirect", "HTTPS"], ["loop", "too many redirects"]] as const) {
      const r = await cli(["update", "--check"], { ROBBER_HOME: tmpDir(), ROBBER_UPDATE_MANIFEST_URL: `${base}/${path}` });
      expect(r.code).toBe(1);
      expect(r.errJson.error.message).toContain(message);
    }
  } finally { server.stop(true); }
});

test("update rejects malformed or untrusted feed URLs without downloading", async () => {
  const result = await cli(["update", "--check"], { ROBBER_HOME: tmpDir(), ROBBER_UPDATE_MANIFEST_URL: "file:///tmp/latest.json" });
  expect(result.code).toBe(1);
  expect(result.errJson.error.code).toBe("UPDATE_FAILED");
});

test("update refuses to modify a source checkout even when a newer release exists", async () => {
  let manifestReads = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: () => { manifestReads++; return Response.json({ version: "99.0.0", platform: `${process.platform}-${process.arch}`, archiveUrl: "http://127.0.0.1:1/release.tar.gz", sha256: "b".repeat(64) }); },
  });
  try {
    const result = await cli(["update"], { ROBBER_HOME: tmpDir(), ROBBER_UPDATE_MANIFEST_URL: `http://127.0.0.1:${server.port}/latest.json` });
    expect(result.code).toBe(1);
    expect(result.errJson.error.code).toBe("UPDATE_FAILED");
    expect(result.errJson.error.message).toContain("compiled installation");
    expect(manifestReads).toBe(1);
  } finally { server.stop(true); }
});

test("release packager refuses an untrusted non-HTTPS publisher URL before building", () => {
  const result = Bun.spawnSync(["bun", "scripts/release.ts", "http://publisher.invalid/releases/"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).not.toBe(0);
  expect(Buffer.from(result.stderr).toString()).toContain("Publisher base URL must be HTTPS");
});

test("compiled update replaces only an isolated install after checksum and version checks", async () => {
  const temp = mkdtempSync(join(tmpdir(), "robber-e2e-update-"));
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    const project = join(temp, "project");
    mkdirSync(join(project, "scripts"), { recursive: true });
    cpSync(join(ROOT, "src"), join(project, "src"), { recursive: true });
    cpSync(join(ROOT, "extension"), join(project, "extension"), { recursive: true });
    copyFileSync(join(ROOT, "scripts", "build.ts"), join(project, "scripts", "build.ts"));
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    writeFileSync(join(project, "package.json"), JSON.stringify(pkg));
    const build = (version: string) => {
      pkg.version = version;
      writeFileSync(join(project, "package.json"), JSON.stringify(pkg));
      const manifestPath = join(project, "extension", "manifest.json");
      const extManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      extManifest.version = version;
      writeFileSync(manifestPath, JSON.stringify(extManifest));
      const result = Bun.spawnSync(["bun", "scripts/build.ts"], { cwd: project, stdout: "pipe", stderr: "pipe" });
      if (result.exitCode !== 0) throw new Error(Buffer.from(result.stderr).toString());
      return join(project, "bin", "robber");
    };
    const oldBinary = join(temp, "robber-0.4.1");
    copyFileSync(build("0.4.1"), oldBinary);
    const newBinary = build("0.4.2");
    const archive = join(temp, "release.tar.gz");
    const packed = Bun.spawnSync(["tar", "-czf", archive, "-C", join(project, "bin"), "robber"], { stdout: "pipe", stderr: "pipe" });
    if (packed.exitCode !== 0) throw new Error(Buffer.from(packed.stderr).toString());
    const archiveBytes = readFileSync(archive);
    const sha256 = createHash("sha256").update(archiveBytes).digest("hex");
    let badChecksum = false;
    server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: (request) => request.url.endsWith("latest.json")
        ? Response.json({ version: "0.4.2", platform: `${process.platform}-${process.arch}`, archiveUrl: `http://127.0.0.1:${server!.port}/release.tar.gz`, sha256: badChecksum ? "0".repeat(64) : sha256 })
        : new Response(archiveBytes),
    });
    const feed = `http://127.0.0.1:${server.port}/latest.json`;
    const runUpdate = async (binary: string, home: string) => {
      const child = Bun.spawn([binary, "update"], { env: { ...process.env, ROBBER_HOME: home, ROBBER_UPDATE_MANIFEST_URL: feed }, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { stdout: Buffer.from(stdout), stderr: Buffer.from(stderr), exitCode };
    };
    const installed = join(temp, "installed-good", "robber"), homeGood = join(temp, "home-good");
    mkdirSync(join(temp, "installed-good"), { recursive: true }); mkdirSync(homeGood);
    copyFileSync(oldBinary, installed); chmodSync(installed, 0o755);
    const success = await runUpdate(installed, homeGood);
    if (success.exitCode !== 0) throw new Error(`update failed: ${success.stderr.toString()}`);
    expect(success.exitCode).toBe(0);
    expect(JSON.parse(Buffer.from(success.stdout).toString())).toMatchObject({ updated: true, extensionRefreshed: true, restartService: true });
    expect(JSON.parse(Buffer.from(Bun.spawnSync([installed, "--version"], { stdout: "pipe" }).stdout).toString()).version).toBe("0.4.2");
    expect(readdirUpdateBackup(join(temp, "installed-good"))).toBe(true);
    expect(JSON.parse(readFileSync(join(homeGood, "extension", "manifest.json"), "utf8")).version).toBe("0.4.2");

    badChecksum = true;
    const installedBad = join(temp, "installed-bad", "robber"), homeBad = join(temp, "home-bad");
    mkdirSync(join(temp, "installed-bad"), { recursive: true }); mkdirSync(homeBad);
    copyFileSync(oldBinary, installedBad); chmodSync(installedBad, 0o755);
    const failure = await runUpdate(installedBad, homeBad);
    expect(failure.exitCode).not.toBe(0);
    expect(JSON.parse(Buffer.from(failure.stderr).toString()).error.message).toContain("SHA-256");
    expect(JSON.parse(Buffer.from(Bun.spawnSync([installedBad, "--version"], { stdout: "pipe" }).stdout).toString()).version).toBe("0.4.1");
    expect(readdirUpdateBackup(join(temp, "installed-bad"))).toBe(false);
  } finally { server?.stop(true); rmSync(temp, { recursive: true, force: true }); }
}, 60_000);

function readdirUpdateBackup(dir: string): boolean {
  return readdirSync(dir).some(name => name.includes(".previous-"));
}
