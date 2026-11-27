import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capability, capabilitySet, capabilitySummary, createRegistry, defineTool, maskProfileUrl, matchProfileHost, markLiveVerified, validateProfile } from "../src/kit";
import { CPANEL_PROFILE } from "../src/kit/profiles";
import { cli } from "./helpers";

const profile = validateProfile(CPANEL_PROFILE);

test("profile validation rejects unsafe hosts and missing neverAutoRetry", () => {
  expect(() => validateProfile({ ...CPANEL_PROFILE, hosts: ["https://user@host/path"] })).toThrow();
  expect(() => validateProfile({ ...CPANEL_PROFILE, session: { ...CPANEL_PROFILE.session, pattern: "[" } })).toThrow();
  expect(() => validateProfile({ ...CPANEL_PROFILE, sideEffects: { confirmPatterns: [], neverAutoRetry: false } })).toThrow();
  expect(() => validateProfile({ ...CPANEL_PROFILE, tools: [{ name: "x", category: "y", interface: "magic" }] })).toThrow();
});

test("profile URL masking and host matching", () => {
  const masked = maskProfileUrl(profile, "https://s1.shared.spaceship.host:2083/cpsess7654321/frontend/index.html?post_login=42&password=secret");
  expect(masked).not.toContain("cpsess7654321");
  expect(masked).not.toContain("42");
  expect(masked).not.toContain("secret");
  expect(masked).toContain("{session}");
  expect(matchProfileHost(profile, "s2.shared.spaceship.host:2083")).toBe(true);
  expect(matchProfileHost(profile, "evil.example.com")).toBe(false);
});

test("capabilities never bypass restrictions and require live evidence", () => {
  expect(() => capabilitySet([], { bypassHostingRestrictions: true })).toThrow();
  expect(() => capability({ id: "probe", interface: "local_network", liveVerified: true })).toThrow();
  const set = capabilitySet([capability({ id: "probe", interface: "local_network", status: "experimental" })]);
  expect(capabilitySummary(set)).toMatchObject({ total: 1, liveVerified: 0, bypassHostingRestrictions: false });
  const live = markLiveVerified(set, ["probe"], "GET /cpsess9/ responded 200 on a real page");
  expect(live.liveVerified).toBe(1);
});

test("tool registry dispatches by name and fails closed", async () => {
  const reg = createRegistry([defineTool({ name: "ping", description: "ping", sideEffect: "none", handler: () => ({ ok: true }) })]);
  expect(reg.names()).toEqual(["ping"]);
  expect(await reg.run("ping", {}, { profile })).toEqual({ ok: true });
  await expect(reg.run("missing", {}, { profile })).rejects.toThrow("Unknown tool");
});

test("kit CLI validates profiles, masks URLs and scaffolds a runnable project", async () => {
  const dir = mkdtempSync(join(tmpdir(), "robber-kit-"));
  try {
    const profilePath = join(dir, "profile.json");
    writeFileSync(profilePath, JSON.stringify(CPANEL_PROFILE));
    expect((await cli(["kit", "profile", "validate", profilePath])).json.name).toBe("cpanel");
    expect((await cli(["kit", "mask", "https://h:2083/cpsess123/x?post_login=9", "--profile", profilePath])).out).toContain("{session}");

    const project = join(dir, "mypanel");
    const init = await cli(["kit", "init", "mypanel", "--dir", project, "--profile", profilePath]);
    expect(init.code).toBe(0);
    expect(init.json.files).toContain("src/cli.ts");
    expect(init.json.files).toContain("tests/smoke.test.ts");
    expect(readFileSync(join(project, "profile.json"), "utf8")).toContain("cpsess");
    expect((await cli(["kit", "init", "mypanel", "--dir", project])).code).toBe(2); // refuses non-empty dir
    expect((await cli(["kit", "doctor", project])).json.ok).toBe(true);
    expect((await cli(["kit", "docs", project, "--force"])).json.files).toContain("RECOVERY.md");
    const packed = await cli(["kit", "package", project, "--out", join(dir, "mypanel.tar.gz")]);
    expect(packed.code).toBe(0);
    expect(packed.json.bytes).toBeGreaterThan(100);

    const run = Bun.spawnSync(["bun", "test"], { cwd: project, stdout: "pipe", stderr: "pipe" });
    expect(run.exitCode).toBe(0);
    expect(Buffer.from(run.stderr).toString()).toContain("4 pass");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 60_000);
