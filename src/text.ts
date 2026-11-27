import { CliError, usage } from "./errors";

export type Format = "json" | "text";
export type Flags = { json: boolean; text: boolean };

// Priority: --json/--text > ROBBER_CLI_FORMAT > TTY. Both flags = usage error.
export function chooseFormat(f: Flags, env: Record<string, string | undefined>, tty: boolean): Format {
  if (f.json && f.text) usage("--json and --text are mutually exclusive");
  if (f.json) return "json";
  if (f.text) return "text";
  const e = env.ROBBER_CLI_FORMAT;
  if (e === "json" || e === "text") return e;
  return tty ? "text" : "json";
}

export function globalFlags(argv: string[]) {
  return { json: argv.includes("--json"), text: argv.includes("--text"), rest: argv.filter((a) => a !== "--json" && a !== "--text") };
}

const scalar = (v: unknown) => (v === null || v === undefined ? "-" : typeof v === "object" ? JSON.stringify(v) : String(v));

// Generic readable view: `key: value` lines, {value,source} pairs shown as `value (source)`, nested objects indented.
function lines(v: unknown, indent = ""): string[] {
  if (Array.isArray(v)) return v.length ? v.flatMap((x) => (typeof x === "object" && x ? [`${indent}-`, ...lines(x, indent + "  ")] : [`${indent}- ${scalar(x)}`])) : [`${indent}(none)`];
  if (!v || typeof v !== "object") return [`${indent}${scalar(v)}`];
  return Object.entries(v).flatMap(([k, x]) => {
    if (x && typeof x === "object" && !Array.isArray(x) && "value" in x && "source" in x) return [`${indent}${k}: ${scalar((x as any).value)} (${(x as any).source})`];
    if (x && typeof x === "object") return [`${indent}${k}:`, ...lines(x, indent + "  ")];
    return [`${indent}${k}: ${scalar(x)}`];
  });
}

const VIEWS: Record<string, (v: any) => string> = {
  "service status": (s) => s.running
    ? [`Service: running on 127.0.0.1:${s.port} (v${s.version}, pid ${s.pid})${s.alreadyRunning ? " - was already running" : ""}`,
       `Extension: ${!s.connected ? `not connected (expected id ${s.expectedExtensionId ?? "?"})`
         : s.compatible ? (s.authenticated ? `connected and paired (v${s.extension}, id ${s.extensionId ?? "?"})`
           : s.auth === "failed" ? `connected, auth failed (wrong or revoked secret). Pair again: \`robber extension pair\`.`
           : `connected, not paired. Run \`robber extension pair\` and paste the code into the robber bridge popup.`)
         : `connected but rejected: version mismatch, extension v${s.extension ?? "?"} vs service v${s.version} (same major.minor required). Run \`robber extension install\`, then \`robber extension reload\`.`}`,
       ...(s.queue ? [`Queue: ${Object.entries(s.queue).map(([k, n]) => `${n} ${k}`).join(", ") || "empty"}`] : []),
       ...(s.portMismatch ? [`Note: config port is ${s.configuredPort}; restart the service to apply it.`] : [])].join("\n")
    : s.portInUse ? `Service: not running. ${s.error}\nHint: ${s.hint}` : `Service: not running (port ${s.port}). Start it with \`robber service start\`.`,
};
VIEWS["service start"] = VIEWS["service status"]!;
VIEWS.doctor = (d) => [...d.checks.flatMap((c: any) => [`${c.ok ? "ok  " : "FAIL"}  ${c.name}: ${c.detail}`, ...(c.ok ? [] : [`      fix: ${c.fix}`])]),
  "", d.ok ? "All checks passed." : "Some checks failed."].join("\n");
VIEWS["extension install"] = (r) => [`Extension ${r.version} ${r.changed ? "installed" : "unchanged"} at ${r.path}`, `ID: ${r.extensionId}`,
  ...(r.backup ? [`Previous folder kept at ${r.backup}`] : []), "", ...r.steps.map((s: string, i: number) => `${i + 1}. ${s}`)].join("\n");

VIEWS["extension pair"] = (r) => [`Pairing code: ${r.code}`, `Valid until ${new Date(r.expiresAt).toLocaleTimeString()} (10 min), single use.${r.paired ? " Pairing again replaces the current secret." : ""}`,
  "", ...r.steps.map((s: string, i: number) => `${i + 1}. ${s}`)].join("\n");
VIEWS["queue list"] = (r) => r.jobs.length
  ? r.jobs.map((j: any) => `#${String(j.id).padEnd(5)} ${j.state.padEnd(10)} ${j.tool.padEnd(10)} ${j.createdAt}${j.error ? `  ${j.code ? j.code + ": " : ""}${j.error}` : ""}`).join("\n")
  : "(no jobs)";

export const renderText = (key: string, v: unknown) => (VIEWS[key] ? VIEWS[key]!(v) : lines(v).join("\n"));

export const errorText = (e: CliError) => `Error: ${e.message}\nHint: ${e.hint ?? "Run `robber --help`."}`;
