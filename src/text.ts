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

const WAIT_KNOWN_FLAGS = new Set(["--json", "--text", "--url", "--el", "--net-idle", "--timeout", "--help", "-h"]);
export function globalFlags(argv: string[]) {
  const isWait = argv.find((a) => !a.startsWith("-")) === "wait";
  const rest: string[] = [];
  let json = false, text = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") { json = true; continue; }
    if (a === "--text") {
      if (isWait && i + 1 < argv.length && !WAIT_KNOWN_FLAGS.has(argv[i + 1]!)) {
        rest.push(a, argv[++i]!);
      } else {
        text = true;
      }
      continue;
    }
    rest.push(a);
  }
  return { json, text, rest };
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
       ...(s.halt ? [`HALTED: ${s.halt.reason} (run \`robber service resume\`)`] : []),
       ...(s.hostHalts ?? []).map((h: any) => `Waiting for you on ${h.host}: ${h.reason} (solve it, then "Solved, resume" in the popup)`),
       ...(s.extensionInstalled === false ? ["Extension folder not installed: run `robber extension install`."] : []),
       ...(s.portMismatch ? [`Note: config port is ${s.configuredPort}; restart the service to apply it.`] : [])].join("\n")
    : (s.portInUse ? `Service: not running. ${s.error}\nHint: ${s.hint}` : `Service: not running (port ${s.port}). Start it with \`robber service start\`.`)
      + (s.extensionInstalled === false ? "\nExtension folder not installed: run `robber extension install`." : ""),
};
VIEWS["service start"] = VIEWS["service status"]!;
VIEWS["service resume"] = (r) => r.wasHalted ? `Resumed (cleared HALT: ${r.reason ?? "unknown"}).` : "Service was not halted; queue resumed.";
VIEWS.doctor = (d) => [...d.checks.flatMap((c: any) => [`${c.ok ? "ok  " : "FAIL"}  ${c.name}: ${c.detail}`, ...(c.ok ? [] : [`      fix: ${c.fix}`])]),
  "", d.ok ? "All checks passed." : "Some checks failed."].join("\n");
VIEWS["extension install"] = (r) => [`Extension ${r.version} ${r.changed ? "installed" : "unchanged"} at ${r.path}`, `ID: ${r.extensionId}`,
  ...(r.backup ? [`Previous folder kept at ${r.backup}`] : []),
  ...(r.reloaded?.sent ? ["Extension reload requested"] : r.reloaded?.error ? [`Automatic reload unavailable: ${r.reloaded.error}`] : []),
  "", ...r.steps.map((s: string, i: number) => `${i + 1}. ${s}`)].join("\n");

VIEWS["extension pair"] = (r) => [`Pairing code: ${r.code}`, `Valid until ${new Date(r.expiresAt).toLocaleTimeString()} (10 min), single use.${r.paired ? " Pairing again replaces the current secret." : ""}`,
  "", ...r.steps.map((s: string, i: number) => `${i + 1}. ${s}`)].join("\n");
VIEWS["net record start"] = (r) => [`Recording: ${r.recordingId}`, `Filter: ${r.filter?.join(",") ?? "all request types"}`, "Debugger attached until `robber net record stop`."].join("\n");
VIEWS["net record stop"] = (r) => `Stopped ${r.recordingId}: ${r.requests} requests captured.`;
VIEWS["net show"] = (r) => r.endpoints
  ? ["Recording: " + r.recordingId, ...r.endpoints.flatMap((e: any) => [
      e.method + " " + e.host + e.path + " · " + e.count + " request(s)",
      ...(e.graphql ? ["  GraphQL: " + e.graphql] : []),
      "  Query params: " + (e.query.join(", ") || "-"),
      "  Body params: " + (e.body.join(", ") || "-"),
      "  Statuses: " + (e.statuses.join(", ") || "-"),
      "  Needs: " + ([e.needs.cookies.length && "cookies " + e.needs.cookies.join(", "), e.needs.headers.length && "headers " + e.needs.headers.join(", ")].filter(Boolean).join("; ") || "none"),
      ...(e.sample ? ["  Sample response (" + (e.sample.status ?? "?") + "): " + (e.sample.body.trim() ? cut(e.sample.body.replace(/\s+/g, " "), 200) : "(empty)")] : []),
    ])].join("\n")
  : [`Recording: ${r.recordingId}`, ...r.requests.map((x: any) => `${x.method} ${x.url} · ${x.status ?? "pending"}`)].join("\n");
VIEWS["queue list"] = (r) => r.jobs.length
  ? r.jobs.map((j: any) => `#${String(j.id).padEnd(5)} ${j.state.padEnd(10)} ${j.tool.padEnd(10)} ${j.createdAt}${j.error ? `  ${j.code ? j.code + ": " : ""}${j.error}` : ""}`).join("\n")
  : "(no jobs)";

VIEWS.version = (v) => `robber ${v.version}`;
const cut = (t: string, n: number) => (t.length > n ? t.slice(0, n - 1) + "…" : t);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const LINKS_SHOWN = 20;
// Snapshot on a terminal: header, counts, short text, then one line per element / form / link (links capped).
VIEWS.snap = (s) => !(s.elements && s.links && s.forms && s.unsupported) ? lines(s).join("\n") : [ // --only: partial snapshot
  s.title || "(no title)", s.url,
  [plural(s.elements.length, "element"), plural(s.links.length, "link"), plural(s.forms.length, "form"), `text ${s.textLength} chars${s.truncated ? ` (truncated: --full for all, or --text-from ${s.nextTextFrom ?? 0} for the rest)` : ""}`].join(" · ")
    + (s.omitted ? ` · not shown: ${[s.omitted.elements && plural(s.omitted.elements, "element"), s.omitted.links && plural(s.omitted.links, "link")].filter(Boolean).join(", ")} (--full)` : ""),
  ...(s.text ? ["", cut(s.text, 300)] : []),
  ...(s.elements.length ? ["", "Elements:", ...s.elements.map((e: any) => `  ${e.id} ${e.role} ${JSON.stringify(e.name)}${e.type ? ` ${e.type}` : ""}${e.checked !== undefined ? (e.checked ? " [x]" : " [ ]") : ""}${e.value ? ` = ${cut(e.value, 40)}` : ""}${typeof e.files === "number" ? ` (${plural(e.files, "file")})` : ""}${e.disabled ? " (disabled)" : ""}`)] : []),
  ...(s.forms.length ? ["", "Forms:", ...s.forms.map((f: any) => `  ${f.id} ${f.method.toUpperCase()} ${f.action}  fields ${f.fields.join(" ") || "-"}${f.hidden?.length ? `  hidden ${f.hidden.join(" ")}` : ""}`)] : []),
  ...(s.links.length ? ["", `Links (${s.links.length}):`, ...s.links.slice(0, LINKS_SHOWN).map((l: any) => `  ${l.id} ${JSON.stringify(cut(l.text, 50))} ${cut(l.href, 80)}`),
    ...(s.links.length > LINKS_SHOWN ? [`  … ${s.links.length - LINKS_SHOWN} more (--json for all)`] : [])] : []),
  ...(s.unsupported.length ? ["", `Unsupported: ${s.unsupported.map((u: any) => [u.kind, u.size ?? u.src ?? u.locator].filter(Boolean).join(" ")).join("; ")}`] : []),
].join("\n");
VIEWS.open = VIEWS.snap;

const fmtVal = (v: any) => (v === undefined ? "" : typeof v === "boolean" ? (v ? "[x]" : "[ ]") : cut(String(v), 40));
const fmtDiff = (d: any): string => {
  if (d?.preview) {
    return [
      `Preview (not executed): ${d.summary || `${d.action} ${d.id}`}`,
      ...(d.reasons?.length ? [`Reasons: ${d.reasons.join(", ")}`] : []),
      ...(d.hint ? [`Hint: ${d.hint}`] : []),
    ].join("\n");
  }
  if (Array.isArray(d?.elements) && Array.isArray(d?.links)) return VIEWS.snap!(d);
  const out: string[] = [
    d.urlChanged ? `${d.urlChanged.from} -> ${d.urlChanged.to}` : d.url || "(no url)",
    ...(d.titleChanged ? [`Title: ${d.titleChanged.from} -> ${d.titleChanged.to}`] : []),
  ];
  const elLine = (e: any) => `  ${e.id} ${e.role} ${JSON.stringify(e.name)}${e.type ? ` ${e.type}` : ""}${e.value ? ` = ${cut(e.value, 40)}` : ""}`;
  if (d.appeared?.length) out.push("", "Appeared:", ...d.appeared.map(elLine));
  if (d.disappeared?.length) out.push("", "Disappeared:", ...d.disappeared.map(elLine));
  if (d.changed?.length) out.push("", "Changed:", ...d.changed.map((c: any) => {
    const keys = Object.keys(c.to || {});
    const delta = keys.map((k) => `${k}: ${fmtVal(c.from?.[k])} -> ${fmtVal(c.to?.[k])}`).join(", ");
    return `  ${c.id} ${c.role} ${JSON.stringify(c.name)} (${delta})`;
  }));
  if (d.validation?.length) out.push("", "Validation:", ...d.validation.map((v: any) => `  ${v.id ? v.id + " " : ""}${v.name ? v.name + ": " : ""}${v.message}`));
  if (d.requests?.length) out.push("", `Requests (${d.requests.length}):`, ...d.requests.map((r: any) => `  ${r.type} ${cut(r.url, 90)} (${r.durationMs}ms)`));
  if (!d.urlChanged && !d.titleChanged && !d.appeared?.length && !d.disappeared?.length && !d.changed?.length && !d.validation?.length && !d.requests?.length) {
    out.push("(no visible changes)");
  }
  return out.join("\n");
};
VIEWS.follow = fmtDiff;
VIEWS.click = fmtDiff;
VIEWS.fill = fmtDiff;
VIEWS.submit = fmtDiff;
VIEWS.upload = fmtDiff;
VIEWS.press = fmtDiff;
VIEWS.type = fmtDiff;
VIEWS.wait = (r) => `Matched: ${(r.matched ?? []).join(", ")} (${r.elapsedMs}ms)\n${r.url ?? ""}`;
VIEWS.find = (r) => [
  `Find ${JSON.stringify(r.intent)} · ${r.found ? "found" : "NOT FOUND (no element clears the threshold with a matching word)"} · laya: ${r.laya ? "true" : "false (text fallback)"}`,
  ...((r.matches?.length ? r.matches : r.candidates ?? []).length
    ? (r.matches?.length ? r.matches : r.candidates).map((m: any) => `  ${m.id} (${m.confidence.toFixed(2)}) ${m.role} ${JSON.stringify(m.name)}${m.type ? ` ${m.type}` : ""}${m.formId ? ` [${m.formId}]` : ""}${m.locators?.[0] ? `  ${cut(m.locators[0], 50)}` : ""}`)
    : ["  (no matching candidates)"]),
].join("\n");
VIEWS["form fill"] = (r) => {
  if (!r?.preview) {
    return [
      fmtDiff(r),
      ...(r?.lowConfidence?.length ? ["", "Low confidence (skipped):", ...r.lowConfidence.map((l: any) => `  ${JSON.stringify(l.key)} ~ ${l.id} ${JSON.stringify(l.name)} (${l.confidence.toFixed(2)})`)] : []),
      ...(r?.unmatched?.length ? ["", `Unmatched: ${r.unmatched.join(", ")}`] : []),
    ].join("\n");
  }
  return [
    `Form ${r.formId} · laya: ${r.laya ? "true" : "false (text fallback)"}`,
    ...(r.plan?.length ? ["Plan:", ...r.plan.map((p: any) => `  ${JSON.stringify(p.key)} -> ${p.id} ${p.role} ${JSON.stringify(p.name)} (${p.confidence.toFixed(2)}) = ${cut(String(p.value), 40)}`)] : ["Plan: (none)"]),
    ...(r.lowConfidence?.length ? ["Low confidence (skipped):", ...r.lowConfidence.map((l: any) => `  ${JSON.stringify(l.key)} ~ ${l.id} ${JSON.stringify(l.name)} (${l.confidence.toFixed(2)})`)] : []),
    ...(r.unmatched?.length ? [`Unmatched: ${r.unmatched.join(", ")}`] : []),
    ...(r.hint ? [`Hint: ${r.hint}`] : []),
  ].join("\n");
};

// Only line feeds produced by the renderer are allowed to reach a terminal.
const terminalSafe = (s: string) => s.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
export const renderText = (key: string, v: unknown) => terminalSafe(VIEWS[key] ? VIEWS[key]!(v) : lines(v).join("\n"));

export const errorText = (e: CliError) => terminalSafe(`Error: ${e.message}\nHint: ${e.hint ?? "Run `robber --help`."}`);
