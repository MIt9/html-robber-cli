import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { usage } from "./errors";
import pkg from "../package.json";

export const VERSION: string = pkg.version;
export const DEFAULT_PORT = 47891;

export type Cfg = { dir: string; port: number };
type FileCfg = { port?: number };
type Source<T> = { value: T; source: "env" | "config" | "default" };

export const stateDir = () => process.env.ROBBER_HOME || join(homedir(), ".html-robber");
const validPort = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1024 && (n as number) <= 65535;
const file = (dir: string) => join(dir, "config.json");

const readFileCfg = (dir: string): FileCfg => {
  try { const j = JSON.parse(readFileSync(file(dir), "utf8")); return validPort(j?.port) ? { port: j.port } : {}; } catch { return {}; }
};

// Priority: env ROBBER_PORT > config.json > default.
export function portSource(dir = stateDir()): Source<number> {
  const env = Number(process.env.ROBBER_PORT);
  if (validPort(env)) return { value: env, source: "env" };
  const f = readFileCfg(dir).port;
  return f ? { value: f, source: "config" } : { value: DEFAULT_PORT, source: "default" };
}

export const loadCfg = (): Cfg => { const dir = stateDir(); return { dir, port: portSource(dir).value }; };

export const ensureDir = (dir: string) => mkdirSync(dir, { recursive: true, mode: 0o700 });

const KEYS = ["port"];
const checkKey = (k?: string) => { if (!k || !KEYS.includes(k)) usage(`Unknown config key "${k ?? ""}"`, `Known keys: ${KEYS.join(", ")}`); };

// Local file only, never talks to the service.
export function configCommand(sub: "get" | "set" | "unset", args: string[]) {
  const dir = stateDir();
  const view = () => ({ port: portSource(dir) });
  const write = (next: FileCfg) => { ensureDir(dir); writeFileSync(file(dir), JSON.stringify(next) + "\n", { mode: 0o600 }); };
  if (sub === "get") { if (args[0] !== undefined) checkKey(args[0]); return view(); }
  checkKey(args[0]);
  if (sub === "set") {
    const n = /^\d+$/.test(args[1] ?? "") ? Number(args[1]) : NaN;
    if (!validPort(n)) usage("port must be an integer 1024..65535", "Example: robber config set port 47891");
    write({ ...readFileCfg(dir), port: n });
  } else {
    const { port: _drop, ...rest } = readFileCfg(dir);
    write(rest);
  }
  return view();
}

export const COMPILED = Bun.main.startsWith("/$bunfs/");
