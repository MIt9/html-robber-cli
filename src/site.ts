import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliError } from "./errors";
import { redactBody, redactUrl } from "./redact";

export type SitePage = {
  url: string;
  title: string;
  forms: Array<{ id: string; action: string; method: string; fields: string[]; hidden?: string[] }>;
  locators: Array<{ id: string; role: string; type?: string; locators: string[] }>;
  embedded: string[];
};
export type SiteCache = { host: string; updatedAt: string; pages: SitePage[]; endpoints: any[] };

export function normalizeSiteHost(input: unknown): string {
  const raw = typeof input === "string" ? input.trim() : "";
  let url: URL;
  try { url = new URL(raw.includes("://") ? raw : "https://" + raw); }
  catch { throw new CliError("USAGE", "site host must be a hostname, optionally with an http(s) scheme"); }
  if (!/^https?:$/.test(url.protocol) || !url.hostname || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new CliError("USAGE", "site host must be only an http(s) hostname, without credentials, path, query, or fragment");
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  return hostname + (url.port ? ":" + url.port : "");
}

const dirPath = (stateDir: string) => join(stateDir, "sites");
const cachePath = (stateDir: string, host: string) => join(dirPath(stateDir), encodeURIComponent(host) + ".json");
const empty = (host: string): SiteCache => ({ host, updatedAt: new Date(0).toISOString(), pages: [], endpoints: [] });

export function readSite(stateDir: string, rawHost: unknown): SiteCache {
  const host = normalizeSiteHost(rawHost), path = cachePath(stateDir, host);
  if (!existsSync(path)) return empty(host);
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 5_000_000) throw new Error("cache file is not a bounded regular file");
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed?.host !== host || !Array.isArray(parsed.pages) || !Array.isArray(parsed.endpoints)) throw new Error("cache structure is invalid");
    return parsed as SiteCache;
  } catch (e: any) {
    if (e?.code === "ENOENT") return empty(host);
    throw new CliError("CANNOT_ACCESS", "cannot read cached site " + host + ": " + (e?.message ?? e));
  }
}

export function writeSite(stateDir: string, site: SiteCache): void {
  const dir = dirPath(stateDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = cachePath(stateDir, site.host), tmp = path + ".tmp";
  try {
    rmSync(tmp, { force: true });
    writeFileSync(tmp, JSON.stringify(site, null, 2) + "\n", { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
    chmodSync(path, 0o600);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export function clearSite(stateDir: string, rawHost: unknown): { host: string; cleared: boolean } {
  const host = normalizeSiteHost(rawHost), path = cachePath(stateDir, host);
  try { unlinkSync(path); return { host, cleared: true }; }
  catch (e: any) {
    if (e?.code === "ENOENT") return { host, cleared: false };
    throw new CliError("CANNOT_ACCESS", "cannot clear cached site " + host + ": " + (e?.message ?? e));
  }
}

export function siteView(stateDir: string, rawHost: unknown): SiteCache {
  const site = readSite(stateDir, rawHost);
  return { ...site, endpoints: site.endpoints.map((endpoint: any) => {
    const { _recordings: _private, ...publicEndpoint } = endpoint;
    return publicEndpoint;
  }) };
}

const unique = (items: string[]) => [...new Set(items)].sort();
const cap = (items: any[], max: number) => items.slice(0, max);

/** Persist only bounded, redacted page metadata; page values and embedded payloads are never cached. */
export function enrichSiteSnapshot(stateDir: string, snapshot: any): void {
  if (!snapshot || typeof snapshot.url !== "string") return;
  let pageUrl: URL;
  try { pageUrl = new URL(snapshot.url); } catch { return; }
  if (!/^https?:$/.test(pageUrl.protocol)) return;
  const host = normalizeSiteHost(pageUrl.host);
  const site = readSite(stateDir, host);
  const url = redactUrl(pageUrl.href);
  const forms = cap((Array.isArray(snapshot.forms) ? snapshot.forms : []).slice(0, 100).map((form: any) => ({
    id: cleanText(form?.id), action: redactUrl(typeof form?.action === "string" ? form.action : pageUrl.href),
    method: cleanMeta(form?.method).toUpperCase().slice(0, 16), fields: cap(unique(Array.isArray(form?.fields) ? form.fields.map(cleanMeta) : []), 100),
    hidden: cap(unique(Array.isArray(form?.hidden) ? form.hidden.map(cleanMeta) : []), 100),
  })), 100);
  const locators = cap((Array.isArray(snapshot.elements) ? snapshot.elements : []).slice(0, 500).map((element: any) => ({
    id: cleanText(element?.id), role: cleanText(element?.role), ...(element?.type && { type: cleanText(element.type) }),
    locators: cap(unique(Array.isArray(element?.locators) ? element.locators.map(cleanText) : []), 20),
  })), 500);
  const embedded = cap(unique((Array.isArray(snapshot.embedded) ? snapshot.embedded : []).map((item: any) => cleanText(item?.name)).filter(Boolean)), 100);
  const next: SitePage = {
    url, title: redactBody(typeof snapshot.title === "string" ? snapshot.title.slice(0, 4096) : "", "text/plain"),
    forms, locators, embedded,
  };
  const key = url;
  const old = site.pages.find(page => page.url === key);
  if (old) {
    // Form ids are unique within one snapshot; across snapshots keep the newest entry per id.
    next.forms = cap([...forms, ...old.forms].filter((form, i, all) => all.findIndex(x => (x.id && x.id === form.id) || JSON.stringify(x) === JSON.stringify(form)) === i), 100);
    next.locators = cap([...old.locators, ...locators].filter((loc, i, all) => all.findIndex(x => x.id === loc.id && x.role === loc.role) === i), 500);
    next.embedded = cap(unique([...old.embedded, ...embedded]), 100);
  }
  site.pages = [next, ...site.pages.filter(page => page.url !== key)].slice(0, 100);
  site.updatedAt = new Date().toISOString();
  writeSite(stateDir, site);
}

/** Prevent arbitrary page strings (including locators) from becoming persisted cache content. */
function cleanText(value: unknown): string {
  return typeof value === "string" ? redactBody(value.slice(0, 2048), "text/plain") : "";
}
function cleanMeta(value: unknown): string {
  return typeof value === "string" ? value.slice(0, 256).replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, "$1 ***") : "";
}

/** Add already-redacted per-recording summaries once, keyed by recording id. */
export function enrichSiteEndpoints(stateDir: string, recordingId: unknown, endpoints: any[]): void {
  if (typeof recordingId !== "string" || !recordingId || recordingId.length > 128 || !Array.isArray(endpoints)) return;
  const byHost = new Map<string, any[]>();
  for (const endpoint of endpoints) {
    if (!endpoint || typeof endpoint.host !== "string") continue;
    let host: string;
    try { host = normalizeSiteHost(endpoint.host); } catch { continue; }
    const list = byHost.get(host) ?? []; list.push(endpoint); byHost.set(host, list);
  }
  for (const [host, items] of byHost) {
    const site = readSite(stateDir, host);
    const records = new Map<string, Record<string, number>>();
    for (const endpoint of site.endpoints) {
      const key = endpointKey(endpoint);
      records.set(key, endpoint._recordings && typeof endpoint._recordings === "object" ? endpoint._recordings : { legacy: Number(endpoint.count) || 0 });
    }
    for (const incoming of items) {
      const key = endpointKey(incoming);
      const counts = records.get(key) ?? {};
      if (!(recordingId in counts)) counts[recordingId] = Math.max(0, Number(incoming.count) || 0);
      records.set(key, counts);
    }
    site.endpoints = [...records.entries()].slice(0, 500).map(([key, counts]) => {
      const source = [...items, ...site.endpoints].find(item => endpointKey(item) === key)!;
      return { ...source, count: Object.values(counts).reduce((a, b) => a + b, 0), _recordings: Object.fromEntries(Object.entries(counts).slice(-100)) };
    });
    site.updatedAt = new Date().toISOString();
    writeSite(stateDir, site);
  }
}

function endpointKey(endpoint: any): string {
  return JSON.stringify([endpoint.method, endpoint.host, endpoint.path, endpoint.graphql ?? null]);
}
