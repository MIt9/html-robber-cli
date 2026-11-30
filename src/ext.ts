// Bundled extension: pinned ID, files, install into <state dir>/extension, `extension install|path|reload`.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { rpc } from "./client";
import { ensureDir, loadCfg, type Cfg } from "./config";
import { live } from "./ctl";
import { CliError, usage } from "./errors";

// Chrome extension ID = first 16 bytes of sha256(DER public key), hex nibbles 0-9a-f -> a-p.
export const extensionId = (keyB64: string) =>
  createHash("sha256").update(Buffer.from(keyB64, "base64")).digest("hex").slice(0, 32).replace(/./g, (c) => String.fromCharCode(97 + parseInt(c, 16)));

// Same major.minor = compatible; patch never blocks. Same rule as extension/protocol.js.
export const compatible = (a: unknown, b: unknown) => {
  const mm = (v: unknown) => /^(\d+)\.(\d+)(?:\.|$)/.exec(String(v ?? ""))?.slice(1, 3).join(".");
  return !!mm(a) && mm(a) === mm(b);
};
export const checkVersions = (pkgV: string, extV: string) => {
  if (!compatible(pkgV, extV)) throw new Error(`extension ${extV} and package ${pkgV} differ in major.minor: bump both together`);
};

export type Files = Record<string, Buffer>;
declare const EXT_BUNDLE_JSON: string | undefined; // injected by scripts/build.ts (--define): {relpath: base64}

// Relative path -> content. Dotfiles (our .version) and the extension's own test/ are not part of it.
export function readDir(dir: string, rel = ""): Files {
  const out: Files = {};
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    if (e.name.startsWith(".") || (!rel && e.name === "test")) continue;
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) Object.assign(out, readDir(dir, p));
    else if (e.isFile()) out[p] = readFileSync(join(dir, p));
  }
  return out;
}

// Embedded in the compiled binary, else ../extension of the source checkout.
export const bundled = (): Files => typeof EXT_BUNDLE_JSON !== "undefined"
  ? Object.fromEntries(Object.entries(JSON.parse(EXT_BUNDLE_JSON) as Record<string, string>).map(([k, v]) => [k, Buffer.from(v, "base64")]))
  : readDir(join(import.meta.dir, "..", "extension"));

export function manifestOf(files: Files): { version: string; key?: string; icons?: Record<string, string> } {
  try { const m = JSON.parse(files["manifest.json"]!.toString("utf8")); if (typeof m.version === "string") return m; } catch { /* fall through */ }
  throw new CliError("INTERNAL", "Extension bundle has no valid manifest.json");
}

// Chrome refuses an unpacked extension whose manifest references missing files. Catch that at build/install
// time instead of letting a self-reload disable the extension with a "Could not load icon" error.
export function validateBundle(files: Files) {
  const m = manifestOf(files);
  const missing = Object.values(m.icons ?? {}).filter((p) => !files[p]);
  if (missing.length) throw new CliError("INTERNAL", `Extension bundle is missing icon file(s): ${missing.join(", ")}`, "Rebuild the binary so the current extension files are embedded, then run `robber extension install` again.");
}

// The only ID /ext accepts. A bundle without `key` pins nothing and the service then accepts no extension (fail closed).
export const pinnedId = (files: Files = bundled()) => { const k = manifestOf(files).key; return k ? extensionId(k) : null; };

export const extDir = (stateDir: string) => join(stateDir, "extension");
const same = (a: Files, b: Files) => { const k = Object.keys(a); return k.length === Object.keys(b).length && k.every((f) => b[f]?.equals(a[f]!)); };

export function folderState(stateDir: string, files: Files = bundled()) {
  const path = extDir(stateDir);
  let cur: Files = {};
  try { cur = readDir(path); } catch { /* not installed */ }
  const installed = "manifest.json" in cur;
  let version: string | null = null;
  if (installed) try { version = manifestOf(cur).version; } catch { /* broken manifest */ }
  return { path, installed, version, bundledVersion: manifestOf(files).version, upToDate: installed && same(cur, files) };
}

// Replace dest via temp dir + rename; a differing existing folder is kept as <dest>.bak (one generation).
export function installExtension(files: Files, dest: string) {
  validateBundle(files);
  const version = manifestOf(files).version;
  let cur: Files = {};
  try { cur = readDir(dest); } catch { /* absent */ }
  if (same(cur, files)) return { changed: false, backup: null as string | null, version };
  const tmp = `${dest}.new-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  for (const [f, buf] of Object.entries(files)) { mkdirSync(dirname(join(tmp, f)), { recursive: true }); writeFileSync(join(tmp, f), buf); }
  let backup: string | null = null;
  if (existsSync(dest)) {
    if (Object.keys(cur).length) { backup = `${dest}.bak`; rmSync(backup, { recursive: true, force: true }); renameSync(dest, backup); } else rmSync(dest, { recursive: true, force: true });
  }
  renameSync(tmp, dest);
  return { changed: true, backup, version };
}

const quiet = (cmd: string[], stdin?: Buffer) => { try { return Bun.spawnSync(cmd, { stdin, stdout: "ignore", stderr: "ignore" }).exitCode === 0; } catch { return false; } };

// Best-effort self-reload. The extension reloads from the files installExtension just wrote.
// Failures are reported, never thrown: first-time installs and unpaired extensions still get the manual steps.
async function tryReload(cfg: Cfg): Promise<{ sent: boolean; error?: string }> {
  try { await rpc("reloadExtension", {}, live(cfg)); return { sent: true }; }
  catch (e) { return { sent: false, error: e instanceof Error ? e.message : String(e) }; }
}

export async function extensionCommand(cmd: "install" | "path" | "reload" | "pair" | "unpair" | "ping", opts: { open?: boolean; timeout?: string } = {}, cfg: Cfg = loadCfg()): Promise<unknown> {
  const path = extDir(cfg.dir);
  if (cmd === "path") { const f = folderState(cfg.dir); return { path, installed: f.installed, upToDate: f.upToDate }; }
  // the running port, even after `config set port`
  if (cmd === "reload") return rpc("reloadExtension", {}, live(cfg));
  if (cmd === "unpair") return rpc("unpair", {}, live(cfg));
  if (cmd === "ping") {
    const t = opts.timeout ?? "10000";
    if (!/^\d+$/.test(t)) usage("--timeout must be a number of milliseconds (100-600000)");
    return rpc("call", { tool: "ping", timeoutMs: Number(t) }, live(cfg));
  }
  if (cmd === "pair") {
    const r = await rpc("pair", {}, live(cfg));
    return { ...r, steps: [
      "In Chrome click the robber bridge icon to open its popup (puzzle piece menu if it is not pinned)",
      `Paste the code ${r.code} into "Pairing code" and click Pair`,
      "Check: `robber extension ping` returns the extension version",
    ] };
  }
  const files = bundled();
  ensureDir(cfg.dir); // 700: doctor checks it
  const r = installExtension(files, path);
  const reloaded = await tryReload(cfg); // harmless when nothing changed; fixes a stale-but-connected extension
  const clipboard = !reloaded.sent && quiet(["pbcopy"], Buffer.from(path)); // only needed for a manual load
  const opened = !!opts.open && quiet(["open", "-a", "Google Chrome", "chrome://extensions"]);
  return {
    path, version: r.version, extensionId: pinnedId(files), changed: r.changed, backup: r.backup, clipboard, opened, reloaded,
    steps: reloaded.sent ? [
      "The connected extension was asked to reload from the installed files",
      "Check: `robber doctor` shows the extension connected",
    ] : [
      "Open chrome://extensions in Chrome" + (opened ? " (opened for you)" : ""),
      "Turn on Developer mode (switch in the top right)",
      r.changed ? `Click Load unpacked and select ${path}` + (clipboard ? " (path is in your clipboard: Cmd+Shift+G, Cmd+V)" : "") + "; if robber bridge is already listed, click its Reload button instead"
        : `Already loaded from ${path}? Nothing changed. Otherwise click Load unpacked and select it`,
      ...(reloaded.error ? [`Automatic reload failed: ${reloaded.error}`] : []),
      "Check: `robber doctor` shows the extension connected",
    ],
  };
}
