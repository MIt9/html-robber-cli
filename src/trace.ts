// Redacted, replay-safe scenario export from the job queue and cached site map.
import { redactJson } from "./redact";
import { readSite } from "./site";
import { view as jobView } from "./queue";

const parsed = (raw: unknown): unknown => {
  if (typeof raw !== "string" || !raw.trim()) return raw;
  try { return JSON.parse(raw); } catch { return raw.slice(0, 2000); }
};

export function exportTrace(stateDir: string, jobs: unknown[], host?: string) {
  const steps = jobs.map((j) => jobView(j as never)).slice(-200).reverse().map((j) => ({
    id: j.id,
    tool: j.tool,
    kind: j.kind,
    state: j.state,
    ...(j.code && { code: j.code }),
    args: redactJson(parsed(j.args) ?? {}),
    ...(j.result != null && { result: redactJson(parsed(j.result)) }),
    ...(j.error && { error: String(j.error).slice(0, 500) }),
    at: j.createdAt,
  }));
  let site: ReturnType<typeof readSite> | null = null;
  if (typeof host === "string" && host.trim()) {
    try { site = readSite(stateDir, host); } catch { site = null; }
  }
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    ...(site && { host: site.host, pages: site.pages.map((p) => ({ url: p.url, title: p.title, forms: p.forms, embedded: p.embedded })), endpoints: site.endpoints }),
    steps,
    notes: ["Redacted: no raw request bodies, page values or session ids. Replay only with explicit confirmation."],
  };
}
