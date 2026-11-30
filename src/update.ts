import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { CliError } from "./errors";
import { COMPILED, VERSION } from "./config";

type Manifest = { version: string; platform: string; archiveUrl: string; sha256: string };
const platform = `${process.platform}-${process.arch}`;
const fail = (message: string) => { throw new CliError("UPDATE_FAILED", message, "Check ROBBER_UPDATE_MANIFEST_URL and the release feed documentation."); };

function safeUrl(raw: unknown): URL {
  if (typeof raw !== "string") return fail("update feed is missing a URL") as never;
  let url: URL;
  try { url = new URL(raw); } catch { return fail("update feed contains an invalid URL") as never; }
  const loopback = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
  if (url.username || url.password || !(url.protocol === "https:" || (loopback && url.protocol === "http:"))) return fail("update URLs must use HTTPS (HTTP is accepted only for loopback testing)") as never;
  return url;
}

async function fetchBounded(url: URL, limit: number): Promise<Buffer> {
  let response: Response;
  try { response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000) }); }
  catch { return fail("could not fetch update metadata or archive") as never; }
  if (!response.ok) return fail(`update server returned HTTP ${response.status}`) as never;
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) return fail("update download exceeds the size limit") as never;
  if (!response.body) return fail("update server returned an empty body") as never;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) { await reader.cancel().catch(() => {}); return fail("update download exceeds the size limit") as never; }
      chunks.push(value);
    }
  } catch { return fail("update download ended unexpectedly") as never; }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), size);
}

function parseManifest(bytes: Buffer): Manifest {
  let value: any;
  try { value = JSON.parse(bytes.toString("utf8")); } catch { return fail("update feed is not valid JSON") as never; }
  if (!value || typeof value.version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value.version) ||
      typeof value.archiveUrl !== "string" || !/^[a-f\d]{64}$/i.test(value.sha256) || typeof value.platform !== "string") {
    return fail("update feed must include version, platform, archiveUrl, and sha256") as never;
  }
  safeUrl(value.archiveUrl);
  return value;
}

function newer(remote: string, current: string): boolean {
  const parts = (v: string) => v.split(/[.-]/).slice(0, 3).map(n => Number(n));
  const a = parts(remote), b = parts(current);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return remote.includes("-") ? false : current.includes("-");
}

export async function updateCommand(checkOnly: boolean): Promise<unknown> {
  const manifestUrl = process.env.ROBBER_UPDATE_MANIFEST_URL?.trim();
  if (!manifestUrl) {
    if (!checkOnly) fail("no update feed configured; set ROBBER_UPDATE_MANIFEST_URL to your HTTPS latest.json URL");
    return { configured: false, currentVersion: VERSION, updateAvailable: false, hint: "Set ROBBER_UPDATE_MANIFEST_URL to an HTTPS release manifest URL." };
  }
  const feed = safeUrl(manifestUrl);
  const manifest = parseManifest(await fetchBounded(feed, 32_768));
  if (manifest.platform !== platform) return fail(`release is for ${manifest.platform}; this installation is ${platform}`) as never;
  const updateAvailable = newer(manifest.version, VERSION);
  const summary = { configured: true, currentVersion: VERSION, latestVersion: manifest.version, updateAvailable };
  if (checkOnly || !updateAvailable) return summary;
  if (!COMPILED) return fail("self-update is available only for a compiled installation; rebuild from source or install a release tarball") as never;

  const archiveUrl = safeUrl(manifest.archiveUrl);
  const archive = await fetchBounded(archiveUrl, 200 * 1024 * 1024);
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual.toLowerCase() !== manifest.sha256.toLowerCase()) return fail("release archive SHA-256 does not match the update manifest") as never;

  const dir = mkdtempSync(join(tmpdir(), "robber-update-"));
  const archivePath = join(dir, "release.tar.gz");
  let stagedPath: string | undefined;
  try {
    writeFileSync(archivePath, archive, { mode: 0o600 });
    const listing = spawnSync("tar", ["-tzf", archivePath], { encoding: "utf8", maxBuffer: 1024 * 1024 });
    if (listing.status !== 0) fail("release archive is not a valid tar.gz");
    const entries = listing.stdout.trim().split(/\r?\n/).filter(Boolean);
    if (entries.length !== 1 || entries[0] !== "robber") fail("release archive must contain only the top-level robber executable");
    const verbose = spawnSync("tar", ["-tvzf", archivePath], { encoding: "utf8", maxBuffer: 1024 * 1024 });
    const fileEntry = verbose.stdout.trim();
    const sizeMatch = /^(-)\S*\s+\d+\s+\S+\s+\S+\s+(\d+)\s+/.exec(fileEntry);
    if (verbose.status !== 0 || !sizeMatch || Number(sizeMatch[2]) > 200 * 1024 * 1024) fail("release archive must contain one bounded regular executable");
    const extraction = spawnSync("tar", ["-xzf", archivePath, "-C", dir, "--no-same-owner", "--no-same-permissions"], { encoding: "utf8", maxBuffer: 1024 * 1024 });
    if (extraction.status !== 0) fail("could not extract release archive");
    const target = process.execPath;
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink()) fail("refusing to replace an executable that is not a regular file");
    const incoming = join(dir, "robber");
    if (!existsSync(incoming) || !lstatSync(incoming).isFile()) fail("release archive has no executable");
    chmodSync(incoming, 0o755);
    const versionCheck = spawnSync(incoming, ["--version"], { encoding: "utf8", timeout: 15_000 });
    if (versionCheck.status !== 0 || !versionCheck.stdout.includes(manifest.version)) fail("release executable version does not match the update manifest");
    const staged = `${target}.update-${process.pid}`;
    stagedPath = staged;
    const backup = `${target}.previous-${process.pid}`;
    if (existsSync(staged) || existsSync(backup)) fail("update staging path already exists; remove stale update files and retry");
    writeFileSync(staged, readFileSync(incoming), { mode: 0o755, flag: "wx" });
    chmodSync(staged, 0o755);
    renameSync(target, backup);
    try { renameSync(staged, target); }
    catch (error) { renameSync(backup, target); throw error; }
    const extension = spawnSync(target, ["extension", "install"], { encoding: "utf8", timeout: 30_000, env: process.env });
    const reload = extension.status === 0 ? spawnSync(target, ["extension", "reload"], { encoding: "utf8", timeout: 30_000, env: process.env }) : null;
    return { ...summary, updated: true, backup, extensionRefreshed: extension.status === 0, extensionReloadSent: reload?.status === 0, restartService: true,
      reloadExtension: reload?.status === 0 ? "Restart the service to use the new CLI version." : "Reload robber bridge in chrome://extensions; restart the service to use the new CLI version." };
  } catch (error) {
    if (error instanceof CliError) throw error;
    fail(`safe update failed: ${String((error as any)?.message ?? error)}`);
  } finally { if (stagedPath) rmSync(stagedPath, { force: true }); rmSync(dir, { recursive: true, force: true }); }
}
