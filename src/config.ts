import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { usage } from "./errors";
import pkg from "../package.json";

export const VERSION: string = pkg.version;
export const DEFAULT_PORT = 47891;
export const DEFAULT_LAYA_THRESHOLD = 0.55;
export const DEFAULT_LAYA_ROUTER = true;

export type Cfg = { dir: string; port: number; layaThreshold?: number; layaRouter?: boolean };
type FileCfg = { port?: number; "laya.threshold"?: number; "laya.router"?: boolean };
type Source<T> = { value: T; source: "env" | "config" | "default" };

export const stateDir = () => process.env.ROBBER_HOME || join(homedir(), ".html-robber");
const validPort = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1024 && (n as number) <= 65535;
const validThreshold = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
const file = (dir: string) => join(dir, "config.json");

const readFileCfg = (dir: string): FileCfg => {
  try {
    const j = JSON.parse(readFileSync(file(dir), "utf8"));
    const out: FileCfg = {};
    if (validPort(j?.port)) out.port = j.port;
    if (validThreshold(j?.["laya.threshold"])) out["laya.threshold"] = j["laya.threshold"];
    if (typeof j?.["laya.router"] === "boolean") out["laya.router"] = j["laya.router"];
    return out;
  } catch { return {}; }
};

// Priority: env > config.json > default.
export function portSource(dir = stateDir()): Source<number> {
  const env = Number(process.env.ROBBER_PORT);
  if (validPort(env)) return { value: env, source: "env" };
  const f = readFileCfg(dir).port;
  return f ? { value: f, source: "config" } : { value: DEFAULT_PORT, source: "default" };
}

export function layaThresholdSource(dir = stateDir()): Source<number> {
  const raw = process.env.ROBBER_LAYA_THRESHOLD?.trim();
  if (raw !== undefined && raw !== "" && /^(?:0(?:\.\d+)?|1(?:\.0+)?|\.\d+)$/.test(raw)) {
    const env = Number(raw);
    if (validThreshold(env)) return { value: env, source: "env" };
  }
  const f = readFileCfg(dir)["laya.threshold"];
  return f !== undefined ? { value: f, source: "config" } : { value: DEFAULT_LAYA_THRESHOLD, source: "default" };
}

export function layaRouterSource(dir = stateDir()): Source<boolean> {
  const raw = process.env.ROBBER_LAYA_ROUTER?.toLowerCase();
  if (raw === "true" || raw === "1") return { value: true, source: "env" };
  if (raw === "false" || raw === "0") return { value: false, source: "env" };
  const f = readFileCfg(dir)["laya.router"];
  return f !== undefined ? { value: f, source: "config" } : { value: DEFAULT_LAYA_ROUTER, source: "default" };
}

export const loadCfg = (): Cfg => {
  const dir = stateDir();
  return { dir, port: portSource(dir).value, layaThreshold: layaThresholdSource(dir).value, layaRouter: layaRouterSource(dir).value };
};

export const ensureDir = (dir: string) => mkdirSync(dir, { recursive: true, mode: 0o700 });

const KEYS = ["port", "laya.threshold", "laya.router"] as const;
const checkKey = (k?: string) => { if (!k || !(KEYS as readonly string[]).includes(k)) usage(`Unknown config key "${k ?? ""}"`, `Known keys: ${KEYS.join(", ")}`); };

// Local file only, never talks to the service.
export function configCommand(sub: "get" | "set" | "unset", args: string[]) {
  const dir = stateDir();
  const view = () => ({ port: portSource(dir), "laya.threshold": layaThresholdSource(dir), "laya.router": layaRouterSource(dir) });
  const write = (next: FileCfg) => { ensureDir(dir); writeFileSync(file(dir), JSON.stringify(next) + "\n", { mode: 0o600 }); };
  if (sub === "get") { if (args[0] !== undefined) checkKey(args[0]); return view(); }
  checkKey(args[0]);
  const key = args[0] as keyof FileCfg;
  if (sub === "set") {
    const raw = args[1] ?? "";
    const cur = readFileCfg(dir);
    if (key === "port") {
      const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!validPort(n)) usage("port must be an integer 1024..65535", "Example: robber config set port 47891");
      write({ ...cur, port: n });
    } else if (key === "laya.threshold") {
      const trimmed = raw.trim();
      const n = /^(?:0(?:\.\d+)?|1(?:\.0+)?|\.\d+)$/.test(trimmed) ? Number(trimmed) : NaN;
      if (!validThreshold(n)) usage("laya.threshold must be a decimal number between 0 and 1", "Example: robber config set laya.threshold 0.55");
      write({ ...cur, "laya.threshold": n });
    } else {
      const v = raw.toLowerCase();
      if (!["true", "false", "1", "0"].includes(v)) usage("laya.router must be true or false", "Example: robber config set laya.router true");
      write({ ...cur, "laya.router": v === "true" || v === "1" });
    }
  } else {
    const cur = readFileCfg(dir);
    delete cur[key];
    write(cur);
  }
  return view();
}

export const COMPILED = Bun.main.startsWith("/$bunfs/");
