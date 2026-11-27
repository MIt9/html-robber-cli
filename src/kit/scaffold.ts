// `robber kit init`: scaffold a domain CLI that reuses robber's public kit.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CliError } from "../errors";
import { validateProfile } from "./profile";
import { renderTemplates } from "./templates";
import { CPANEL_PROFILE } from "./profiles";

/** Resolve the source checkout's public kit entry; compiled installs may need ROBBER_SRC. */
export function kitEntry(): string {
  const candidates = [
    join(import.meta.dir, "index.ts"),
    join(process.env.ROBBER_SRC ?? "", "src", "kit", "index.ts"),
    join(process.cwd(), "src", "kit", "index.ts"),
  ];
  const found = candidates.find(p => p && existsSync(p));
  if (!found) throw new CliError("NOT_FOUND", "robber kit source not found", "Run `kit init` from a robber source checkout or set ROBBER_SRC.");
  return resolve(found);
}

export function loadProfile(path?: string) {
  if (!path) return validateProfile(CPANEL_PROFILE);
  let raw: string;
  try { raw = readFileSync(resolve(path), "utf8"); }
  catch { throw new CliError("NOT_FOUND", `profile not found: ${path}`); }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new CliError("USAGE", `profile is not valid JSON: ${path}`); }
  return validateProfile(parsed);
}

export function writeProject(dir: string, files: Record<string, string>, force = false) {
  const root = resolve(dir);
  if (existsSync(root) && !force) {
    let empty = true;
    try { empty = readdirSync(root).length === 0; } catch { empty = false; }
    if (!empty) throw new CliError("USAGE", `Directory is not empty: ${root}`, "Pass --force to overwrite generated files.");
  }
  for (const [rel, content] of Object.entries(files)) {
    const target = join(root, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, { mode: 0o644 });
  }
  return { dir: root, files: Object.keys(files).sort() };
}

export function initProject(o: { name: string; dir?: string; profile?: string; force?: boolean }) {
  if (!/^[a-z][a-z0-9-]{1,31}$/.test(o.name)) throw new CliError("USAGE", "project name must be 2-32 lowercase letters, digits or dashes");
  const profile = loadProfile(o.profile);
  const dir = o.dir ?? join(process.cwd(), o.name);
  const files = renderTemplates({ name: o.name, kitPath: kitEntry(), profile });
  const written = writeProject(dir, files, !!o.force);
  return { ...written, name: o.name, profile: profile.name, next: ["bun test", `bun src/cli.ts profile`] };
}
