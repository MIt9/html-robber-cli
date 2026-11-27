// Declarative site profile: host/session markers, sensitive keys, tool allowlist, selectors.
import { CliError, usage } from "../errors";
import { MASK, redactUrl } from "../redact";
import { INTERFACES, STATUSES, type Profile } from "./types";

const bounded = (value: unknown, max: number) => Array.isArray(value) && value.length <= max;
const word = (v: unknown, max = 80) => typeof v === "string" && /^[A-Za-z0-9 _.@+-]+$/.test(v.trim()) && v.trim().length <= max;
const key = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const css = (v: unknown) => typeof v === "string" && v.trim().length > 0 && v.length <= 200 && !/[\x00-\x1f]/.test(v);
const regex = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 200 && (() => { try { new RegExp(v); return true; } catch { return false; } })();

export function validateProfile(input: unknown): Profile {
  if (!input || typeof input !== "object" || Array.isArray(input)) usage("profile must be a JSON object");
  const p = input as Record<string, unknown>;
  if (typeof p.name !== "string" || !/^[a-z][a-z0-9-]{1,31}$/.test(p.name)) usage("profile.name must be 2-32 lowercase letters, digits or dashes");
  if (typeof p.version !== "string" || !/^\d+\.\d+\.\d+$/.test(p.version)) usage("profile.version must be semver x.y.z");
  if (!bounded(p.hosts, 20) || !(p.hosts as unknown[]).every(h => typeof h === "string" && /^[a-z0-9.*-]+(?::\d{2,5})?$/i.test(h) && h.length <= 200)) usage("profile.hosts must be at most 20 host patterns without scheme, credentials or path");
  const s = p.session as Record<string, unknown> | undefined;
  if (!s || typeof s !== "object" || !regex(s.pattern) || !bounded(s.queryKeys, 100) || !(s.queryKeys as unknown[]).every(key) || !bounded(s.loginMarkers, 50) || !(s.loginMarkers as unknown[]).every(v => word(v, 120)) || (s.probePath !== undefined && (typeof s.probePath !== "string" || !/^\/[^\s?#]*$/.test(s.probePath) || s.probePath.length > 200))) usage("profile.session needs a valid pattern, queryKeys, loginMarkers and optional probePath");
  if (!bounded(p.sensitiveKeys, 100) || !(p.sensitiveKeys as unknown[]).every(key)) usage("profile.sensitiveKeys must be at most 100 plain keys");
  if (!bounded(p.tools, 500)) usage("profile.tools must be an array of at most 500 tools");
  for (const t of (p.tools as unknown[])) {
    const tool = t as Record<string, unknown>;
    if (!tool || typeof tool !== "object" || !word(tool.name) || !word(tool.category) || !INTERFACES.includes(tool.interface as never) || (tool.status !== undefined && !STATUSES.includes(tool.status as never)) || (tool.aliases !== undefined && (!bounded(tool.aliases, 20) || !(tool.aliases as unknown[]).every(v => word(v))))) usage("each profile tool needs name, category, a valid interface and optional status/aliases");
  }
  if (!p.selectors || typeof p.selectors !== "object" || Array.isArray(p.selectors) || Object.keys(p.selectors).length > 20 || !Object.values(p.selectors).every(css)) usage("profile.selectors must be at most 20 plain CSS strings");
  const se = p.sideEffects as Record<string, unknown> | undefined;
  if (!se || typeof se !== "object" || !bounded(se.confirmPatterns, 50) || !(se.confirmPatterns as unknown[]).every(regex) || se.neverAutoRetry !== true) usage("profile.sideEffects needs confirmPatterns and neverAutoRetry:true");
  return p as unknown as Profile;
}

/** Host match: exact host[:port] or a single trailing/leading `*` wildcard. */
export function matchProfileHost(profile: Profile, host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0]!;
  return profile.hosts.some(pattern => {
    const p = pattern.toLowerCase();
    if (!p.includes("*")) return p === h;
    const escaped = p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`).test(h);
  });
}

/** Apply robber's generic redaction first, then the profile's session pattern. */
export function maskProfileUrl(profile: Profile, url: string): string {
  const base = redactUrl(url);
  let parsed: URL;
  try { parsed = new URL(base); } catch { return base; }
  const keys = new Set([...profile.sensitiveKeys, ...profile.session.queryKeys].map(k => k.toLowerCase()));
  for (const k of [...parsed.searchParams.keys()]) if (keys.has(k.toLowerCase())) parsed.searchParams.set(k, MASK);
  const session = new RegExp(profile.session.pattern, "gi");
  parsed.pathname = parsed.pathname.replace(session, "{session}");
  return parsed.href.replace(/%7Bsession%7D/gi, "{session}");
}

export function profileSecretKeys(profile: Profile): string[] {
  return [...new Set([...profile.sensitiveKeys, ...profile.session.queryKeys])].sort();
}

export function profileError(code: string, message: string, hint?: string): CliError {
  return new CliError(code, message, hint);
}
