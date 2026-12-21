import { createHash } from "node:crypto";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { rpc } from "./client";
import { configCommand, loadCfg } from "./config";
import { live, serviceCommand } from "./ctl";
import { doctor } from "./doctor";
import { CliError, usage } from "./errors";
import { extensionCommand, folderState } from "./ext";
import { updateCommand } from "./update";
import { doctorProject, initProject, kitEntry, loadProfile, packageProject, writeDocs } from "./kit/scaffold";
import { maskProfileUrl } from "./kit/profile";
import { act, KEYS, resolveSel, tool, waitName, TEXT_CAP, type ActKind } from "./act";
import { readVars, runRecipe } from "./run";
import { capability, capabilitySet, capabilitySummary } from "./kit/capabilities";

// One table drives dispatch, --help, --help --json, argument validation and the COMMANDS.md parity test.
export type Opt = { type: "string" | "boolean"; multiple?: boolean; description: string; values?: readonly string[]; default?: string | boolean };
export type Arg = { name: string; description: string; required?: boolean; variadic?: boolean };
export type Ctx = { args: string[]; opts: Record<string, unknown> };
export type Cmd = {
  description: string;
  args?: Arg[];
  options?: Record<string, Opt>;
  sideEffect: "none" | "nav" | "confirm" | "local";
  output: string;
  examples: string[];
  hidden?: boolean;
  run: (c: Ctx) => unknown;
};

const KEY_ARG: Arg = { name: "key", description: "Config key (port, laya.threshold, laya.router)" };
const ID_ARG: Arg = { name: "id", description: "Job id (from `robber queue list`)", required: true };
const STATES = ["queued", "running", "done", "failed", "cancelled", "unverified"] as const;
const queue = (p: object) => rpc("queue", p, live(loadCfg())); // the running port, even after `config set port`
const withExtFolder = async (s: any) => {
  const extensionInstalled = folderState(loadCfg().dir).installed;
  return { ...s, extensionInstalled, ...(!extensionInstalled && { extensionInstallHint: "Run `robber extension install`." }) };
};

// http(s) only: javascript:, file:, chrome: never reach the browser. Bare `host/path` gets https://.
export function normUrl(raw: string) {
  const s = raw.trim(), schemed = s.includes("://") || /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(s);
  let u: URL | null = null;
  try { u = new URL(schemed ? s : `https://${s}`); } catch { /* invalid */ }
  if (!u || !/^https?:$/.test(u.protocol) || !u.hostname) usage(`Not an http(s) url: ${raw}`, "Example: robber open https://example.com");
  return u!.href;
}
const FULL: Opt = { type: "boolean", description: "No truncation: whole main text, all elements and links" };
const SNAP_FLAG: Opt = { type: "boolean", description: "Return the full snapshot instead of a diff" };
const PARTS = ["text", "links", "elements", "forms"];
const ONLY: Opt = { type: "string", description: "Comma-separated parts to return, untruncated and without locators: text,links,elements,forms" };
const BRIEF: Opt = { type: "boolean", description: "Compact view: title, url, forms with field names, interactive elements as {id, role, name, type?}; no locators, values or long text; elements inside overlays/dialogs are left out" };
const GREP: Opt = { type: "string", description: "With --brief: keep only elements whose role/name/type match this case-insensitive regex, and add the matching page text lines (max 20) as textLines" };
const OVERLAYS: Opt = { type: "boolean", description: "With --brief: also list elements inside fixed-position overlays/dialogs (cookie banners, modals, floating widgets)" };
const HIDDEN: Opt = { type: "boolean", description: "Also list hidden, off-screen and shadow-DOM <input type=file> (role \"file input\", with hidden/offscreen, accept, multiple, files) so `upload <id>` can target them; ids stay valid for the next upload" };
const TEXT_FROM: Opt = { type: "string", description: "Read page text from this character offset (needs/implies --only text); returns {text, textFrom, textEnd, nextTextFrom?} so a truncated page can be read to the end" };
const TEXT_LIMIT: Opt = { type: "string", description: "Characters of text returned with --text-from (default 10000)" };
const MATCH: Opt = { type: "string", description: "With --only: keep links/elements whose text, name or href matches this case-insensitive regex" };

const nonNeg = (opts: Record<string, unknown>, k: string) => {
  if (opts[k] === undefined) return undefined;
  const n = Number(opts[k]);
  if (!Number.isInteger(n) || n < 0 || String(opts[k]).trim() === "") usage(`--${k} must be a non-negative integer`);
  return n;
};
const TEXT_WINDOW = 10_000;

// `open` / `snap`: --only, --brief and --text-from trim the full snapshot on the CLI side, so agents do not pay for locators and unused parts.
async function pageView(name: string, args: Record<string, unknown>, opts: Record<string, unknown>) {
  const textFrom = nonNeg(opts, "text-from"), textLimit = nonNeg(opts, "text-limit");
  if (textLimit === 0) usage("--text-limit must be at least 1");
  const windowed = textFrom !== undefined || textLimit !== undefined, brief = !!opts.brief;
  if (opts.hidden) args = { ...args, hidden: true };
  if (opts.overlays && !brief) usage("--overlays needs --brief");
  if (opts.grep !== undefined && !brief) usage("--grep needs --brief");
  if (opts.only === undefined && !brief && !windowed) {
    if (opts["text-out"] !== undefined) usage("--text-out needs --only text");
    if (opts.match !== undefined) usage("--match needs --only");
    const r: any = await tool(name, { ...args, full: !!opts.full });
    return r?.truncated && typeof r.text === "string" ? { ...r, nextTextFrom: r.text.length } : r; // read the rest with --text-from
  }
  if (brief && (opts.only !== undefined || windowed || opts["text-out"] !== undefined || opts.match !== undefined)) usage("--brief cannot be combined with --only, --match, --text-from, --text-limit or --text-out");
  const only = opts.only === undefined ? (brief ? [] : ["text"]) : String(opts.only).split(",").map((v) => v.trim()).filter(Boolean);
  if (opts.only !== undefined && (!only.length || only.some((v) => !PARTS.includes(v)))) usage(`--only takes a comma-separated list of ${PARTS.join(",")}`);
  if (opts["text-out"] !== undefined && !only.includes("text")) usage("--text-out needs --only to include text");
  if (windowed && !only.includes("text")) usage("--text-from/--text-limit need --only to include text");
  let re: RegExp | undefined, gre: RegExp | undefined;
  try { if (opts.match !== undefined) re = new RegExp(String(opts.match), "i"); } catch { usage("--match is not a valid regular expression"); }
  try { if (opts.grep !== undefined) gre = new RegExp(String(opts.grep), "i"); } catch { usage("--grep is not a valid regular expression"); }
  const s: any = await tool(name, { ...args, full: true });
  const out: Record<string, unknown> = { title: s.title, url: s.url, textLength: s.textLength };
  if (brief) { // forms with field names; interactive elements as {id, role, name, type?}; no locators, values or long text
    const all = [...s.elements, ...s.links.map((l: any) => ({ id: l.id, role: "link", name: l.text, overlay: l.overlay }))];
    const shown = all.filter((e: any) => opts.overlays || !e.overlay);
    const nameOf = new Map(all.map((e: any) => [e.id, e.name]));
    out.forms = s.forms.map((f: any) => ({ id: f.id, action: f.action, method: f.method, fields: f.fields.map((id: string) => ({ id, name: nameOf.get(id) ?? "" })) }));
    out.elements = shown.filter((e: any) => !gre || gre.test(`${e.role} ${e.name} ${e.type ?? ""}`))
      .map((e: any) => ({ id: e.id, role: e.role, name: String(e.name ?? "").slice(0, 80), ...(e.type && { type: e.type }), ...(e.overlay && { overlay: true }), ...(e.hidden && { hidden: true }), ...(e.offscreen && { offscreen: true }), ...(e.accept && { accept: e.accept }), ...(e.multiple && { multiple: true }) }));
    if (all.length > shown.length) out.overlaysOmitted = all.length - shown.length;
    if (gre) out.textLines = String(s.text ?? "").split("\n").filter((l) => gre!.test(l)).slice(0, 20).map((l) => l.trim().slice(0, 200));
    return out;
  }
  for (const part of only) {
    if (part === "text" && windowed) {
      // Offsets are UTF-16 units; a window never cuts a surrogate pair, so consecutive pages tile exactly.
      const text = String(s.text ?? ""), split = (i: number) => i > 0 && i < text.length && /[\uDC00-\uDFFF]/.test(text[i]!) && /[\uD800-\uDBFF]/.test(text[i - 1]!);
      let from = textFrom ?? 0; if (split(from)) from--;
      let end = Math.min(text.length, from + (textLimit ?? TEXT_WINDOW)); if (split(end)) end++;
      Object.assign(out, { text: text.slice(from, end), textFrom: from, textEnd: end, ...(end < text.length && { nextTextFrom: end }) });
    } else out[part] = part === "links" || part === "elements"
      ? s[part].filter((e: any) => !re || re.test(`${e.text ?? e.name ?? ""} ${e.href ?? ""}`)).map(({ locators, ...e }: any) => e)
      : s[part];
  }
  if (opts["text-out"] !== undefined) {
    const path = resolvePath(String(opts["text-out"]));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `# ${s.title}\n\nURL: ${s.url}\n\n${out.text}\n`);
    delete out.text;
    out.path = path;
  }
  return out;
}
const TEXT_OUT: Opt = { type: "string", description: "With --only text: write `# title`, `URL: url` and the page text to this markdown file (parent dir is created, file overwritten); stdout then carries {title, url, textLength, path} instead of the text" };
const PROFILE_OPT: Opt = { type: "string", description: "Site profile JSON (default: built-in cPanel profile)" };
const profileOf = (opts: Record<string, unknown>) => loadProfile(typeof opts.profile === "string" ? opts.profile : undefined);
const CONFIRM: Opt = { type: "boolean", description: "Execute even if side-effect rules flag this action (otherwise returns a preview)" };
const SYNTHETIC: Opt = { type: "boolean", description: "Send synthetic DOM key events instead of trusted debugger events (no debugger banner; some sites ignore untrusted keys)" };
const EL_ARG: Arg = { name: "id", description: "Element or link id from the latest snapshot (e.g. e1)", required: true };
const SUBMIT_ARG: Arg = { name: "id", description: "Form id (f1) or element id inside a form (e.g. e1)", required: true };
// Name selector: instead of an id, resolve an element by its name in a fresh snapshot (no STALE_REF round trip).
const OPT_EL_ARG: Arg = { ...EL_ARG, description: "Element or link id from the latest snapshot (e.g. e1); omit when using --name", required: false };
const OPT_SUBMIT_ARG: Arg = { ...SUBMIT_ARG, description: "Form id (f1) or element id inside a form (e.g. e1); omit when using --name", required: false };
const SEL_OPTS: Record<string, Opt> = {
  name: { type: "string", description: "Select by accessible name instead of an id: exact, then case-insensitive, then prefix, then substring; resolved against a fresh snapshot" },
  role: { type: "string", description: "With --name: only elements with this role (button, textbox, link, ...)" },
  nth: { type: "string", description: "With --name: pick the Nth match (1 = first) when several match; otherwise AMBIGUOUS_TARGET lists them" },
};
const FILE_OPT: Opt = { type: "string", description: `Read the text from this file (or - for stdin) instead of the argument; at most ${TEXT_CAP} bytes (1 MiB)` };
function selOf(args: string[], opts: Record<string, unknown>) {
  const name = typeof opts.name === "string" ? opts.name : undefined;
  if (name === undefined) {
    if (opts.role !== undefined || opts.nth !== undefined) usage("--role and --nth need --name");
    return { sel: { id: args[0] }, rest: args.slice(1) };
  }
  const nth = opts.nth === undefined ? undefined : Number(opts.nth);
  if (nth !== undefined && (!Number.isInteger(nth) || nth < 1)) usage("--nth must be a positive integer (1 = first match)");
  return { sel: { name, ...(typeof opts.role === "string" && { role: opts.role }), ...(nth !== undefined && { nth }) }, rest: args };
}
const idOnly = (kind: ActKind) => ({ args, opts }: Ctx) => {
  const { sel, rest } = selOf(args, opts);
  if (rest.length) usage("Pass an element id or --name, not both");
  return act(kind, { ...sel, confirm: !!opts.confirm, snap: !!opts.snap });
};
// fill/type text: the argument, `-` (stdin) or --file <path>
function textOf(rest: string[], opts: Record<string, unknown>): { text?: string; file?: string } {
  if (opts.file !== undefined) { if (rest.length) usage("Give the text or --file, not both"); return { file: String(opts.file) }; }
  if (rest.length !== 1) usage("Expected exactly one text argument, or --file <path>, or - for stdin");
  return rest[0] === "-" ? { file: "-" } : { text: rest[0] };
}

const SNAP_OUT = "{title, url, text, textLength, truncated?, nextTextFrom? (when truncated), elements:[{id, role, name, type?, value?, checked?, disabled?, files?:number, locators:string[]}], links:[{id, text, href, locators:string[]}], forms:[{id, action, method, fields, hidden?}], unsupported:[{kind, ...}], embedded:[{name, bytes}], omitted?}; elements/links inside fixed-position overlays or dialogs carry overlay:true; with --hidden file inputs are role \"file input\" and may carry hidden/offscreen/accept/multiple";
const DIFF_OUT = "{url, urlChanged?, titleChanged?, appeared, disappeared, changed, validation, requests}; {preview:true, ...} when flagged without --confirm; or full snapshot with --snap; STALE_REF (exit 5)";

export const COMMANDS: Record<string, Cmd> = {
  open: {
    description: "Open a page in robber's tab group, or attach to the active tab, and return its compact snapshot",
    args: [{ name: "url", description: "http(s) url; a bare host/path gets https://", required: true }],
    options: {
      focus: { type: "boolean", description: "After load, bring the tab to the front and focus its window. WARNING: brings Chrome to the front over other apps. web.telegram.org only gets its tab activated automatically, without window focus" },
      tab: { type: "string", description: "`active`: attach to the current tab without navigating it; the URL argument is ignored", values: ["active"] },
      full: FULL, only: ONLY, match: MATCH, "text-out": TEXT_OUT, brief: BRIEF, grep: GREP, overlays: OVERLAYS, hidden: HIDDEN, "text-from": TEXT_FROM, "text-limit": TEXT_LIMIT,
    },
    sideEffect: "nav", output: `${SNAP_OUT}; with --brief: {title, url, textLength, forms, elements:[{id, role, name, type?}], overlaysOmitted?, textLines?}; with --only: {title, url, textLength} plus the chosen parts (text windowed by --text-from/--text-limit: {text, textFrom, textEnd, nextTextFrom?}) (with --text-out: text goes to the file, {path} added); NOT_CONNECTED (exit 4); CANNOT_ACCESS for pages robber cannot read`,
    examples: ["robber open https://example.com", "robber open example.com/login --tab active", "robber open example.com/job --only text,links --match apply", "robber open example.com/job --only text --text-out out/job.md", "robber open example.com --brief --grep login", "robber open example.com/long --text-from 2000 --text-limit 8000"],
    run: ({ args, opts }) => pageView("open", { url: normUrl(args[0]!), tab: opts.tab === "active" ? "active" : "group", ...(opts.focus ? { focus: true } : {}) }, opts),
  },
  focus: {
    description: "Bring robber's current tab to the front and focus its window (for sites that render only while visible, e.g. web.telegram.org); changes which tab you see. WARNING: brings Chrome to the front over other apps; open on web.telegram.org only activates the tab automatically",
    sideEffect: "local", output: "{focused:true, tabId, url}; NO_TAB when the tab was closed or nothing was opened yet",
    examples: ["robber focus", "robber open https://web.telegram.org/k/ --focus --brief"],
    run: () => tool("focus", {}),
  },
  snap: {
    description: "Compact snapshot of robber's current tab (last opened or attached); ids e1.. are valid until the next snapshot",
    options: { full: FULL, only: ONLY, match: MATCH, brief: BRIEF, grep: GREP, overlays: OVERLAYS, hidden: HIDDEN, "text-from": TEXT_FROM, "text-limit": TEXT_LIMIT },
    sideEffect: "none", output: `${SNAP_OUT}; with --brief: {title, url, textLength, forms, elements:[{id, role, name, type?}], overlaysOmitted?, textLines?}; with --only: {title, url, textLength} plus the chosen parts (text windowed by --text-from/--text-limit: {text, textFrom, textEnd, nextTextFrom?}); NO_TAB when the tab was closed or nothing was opened yet`,
    examples: ["robber snap", "robber snap --full", "robber snap --only text", "robber snap --brief", "robber snap --brief --overlays", "robber snap --hidden --brief --grep \"file input\"", "robber snap --text-from 10000"],
    run: ({ opts }) => pageView("snap", {}, opts),
  },
  data: {
    description: "List or return JSON data embedded in robber's current page",
    args: [{ name: "name", description: "Embedded data block name from `robber snap`" }],
    options: { "max-bytes": { type: "string", description: "Maximum JSON bytes returned (default 65536)" } },
    sideEffect: "none", output: "{embedded:[{name,bytes}]} or {name,bytes,data,truncated}; NO_TAB",
    examples: ["robber data", "robber data __NEXT_DATA__", "robber data __NEXT_DATA__ --max-bytes 20000"],
    run: ({ args, opts }) => {
      const maxBytes = opts["max-bytes"] === undefined ? 65536 : Number(opts["max-bytes"]);
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 40 || maxBytes > 10_000_000) usage("--max-bytes must be an integer 40..10000000");
      return tool("data", { name: args[0], maxBytes });
    },
  },
  shot: {
    description: "Screenshot robber's current tab as a PNG file (briefly makes that tab the active one in its window, then restores the previously active tab)",
    options: { out: { type: "string", description: "Write the PNG to this path (parent dir is created, file overwritten); default <state dir>/shots/shot-<time>.png. Files are created with mode 600" } },
    sideEffect: "local", output: "{path, bytes, width, height}; the image is never embedded in the JSON; NO_TAB; CANNOT_ACCESS when the window is minimized or the page cannot be captured",
    examples: ["robber shot", "robber shot --out /tmp/form.png"],
    run: async ({ opts }) => {
      const r: any = await tool("shot", {});
      const head = "data:image/png;base64,", d = String(r?.dataUrl ?? "");
      if (!d.startsWith(head)) throw new CliError("EXTENSION_ERROR", "The extension returned no PNG image");
      const png = Buffer.from(d.slice(head.length), "base64");
      const path = opts.out !== undefined ? resolvePath(String(opts.out)) : join(loadCfg().dir, "shots", `shot-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, png, { mode: 0o600 });
      return { path, bytes: png.length, ...(png.length >= 24 && { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }) };
    },
  },
  "net record start": {
    description: "Record network requests from robber's current tab",
    options: { filter: { type: "string", description: "Comma-separated request types: xhr,fetch,doc" } },
    sideEffect: "local", output: "{recordingId, filter}; debugger attached while recording",
    examples: ["robber net record start", "robber net record start --filter xhr,fetch,doc"],
    run: ({ opts }) => {
      const filter = typeof opts.filter === "string" ? opts.filter.split(",").map((v) => v.trim()).filter(Boolean) : undefined;
      if (filter && (!filter.length || filter.some((v) => !["xhr", "fetch", "doc"].includes(v)) || new Set(filter).size !== filter.length)) usage("--filter must be a comma-separated list of xhr,fetch,doc");
      return tool("netRecordStart", { ...(filter && { filter }) });
    },
  },
  "net record stop": {
    description: "Stop network recording and detach the debugger",
    args: [{ name: "id", description: "Recording id (defaults to the latest active recording)" }],
    sideEffect: "local", output: "{recordingId, requests}",
    examples: ["robber net record stop", "robber net record stop rec-1"],
    run: ({ args }) => tool("netRecordStop", { ...(args[0] && { id: args[0] }) }),
  },
  "net show": {
    description: "Show captured network requests or a grouped endpoint summary",
    args: [{ name: "id", description: "Recording id (defaults to the latest recording)" }],
    options: { summary: { type: "boolean", description: "Group requests by endpoint" }, raw: { type: "boolean", description: "Show unredacted values for this command only; raw values are never stored on disk" } },
    sideEffect: "none", output: "{recordingId, requests:[...]}; or grouped endpoints with --summary; values redacted unless --raw (transient, never stored)",
    examples: ["robber net show", "robber net show rec-1 --summary", "robber net show --raw"],
    run: ({ args, opts }) => {
      if (opts.raw && opts.summary) usage("--raw cannot be combined with --summary");
      return tool("netShow", { ...(args[0] && { id: args[0] }), summary: !!opts.summary, raw: !!opts.raw });
    },
  },
  "site show": {
    description: "Show the cached reconnaissance map for a host",
    args: [{ name: "host", description: "Hostname from a page previously visited with robber", required: true }],
    sideEffect: "none", output: "{host, updatedAt, pages, endpoints}; redacted metadata only (no page values, secrets or session ids)",
    examples: ["robber site show example.com", "robber site show https://shop.example.com"],
    run: ({ args }) => rpc("siteShow", { host: args[0] }, live(loadCfg())),
  },
  "site clear": {
    description: "Remove the cached reconnaissance map for a host",
    args: [{ name: "host", description: "Hostname whose cached map should be removed", required: true }],
    sideEffect: "local", output: "{host, cleared}",
    examples: ["robber site clear example.com"],
    run: ({ args }) => rpc("siteClear", { host: args[0] }, live(loadCfg())),
  },
  wait: {
    description: "Wait until one or more conditions hold on robber's current tab",
    options: {
      url: { type: "string", description: "Wait until tab URL matches glob pattern" },
      text: { type: "string", description: "Wait until visible page text contains substring" },
      el: { type: "string", description: "Wait until element id exists and is connected" },
      "net-idle": { type: "boolean", description: "Wait until page finishes loading and resource requests settle" },
      name: { type: "string", description: "Wait until an element or link with this accessible name exists in a fresh snapshot (same matching as the name selectors: exact, case-insensitive, prefix, substring); sees aria-labels that --text cannot" },
      role: { type: "string", description: "With --name: only elements with this role (button, textbox, link, ...)" },
      timeout: { type: "string", description: "Timeout in ms (100..595000, default 15000)" },
    },
    sideEffect: "none", output: "{ok:true, matched, elapsedMs, url}; TIMEOUT on expiry with last observed state (for --name: the nearest names)",
    examples: ['robber wait --url "*/dashboard" --net-idle', 'robber wait --text "Order confirmed" --timeout 5000', 'robber wait --name "Post text" --role textbox --timeout 20000'],
    run: ({ opts }) => {
      const url = typeof opts.url === "string" ? opts.url : undefined;
      const text = typeof opts.text === "string" ? opts.text : undefined;
      const el = typeof opts.el === "string" ? opts.el : undefined;
      const netIdle = !!opts["net-idle"];
      const name = typeof opts.name === "string" ? opts.name : undefined, role = typeof opts.role === "string" ? opts.role : undefined;
      if (role !== undefined && name === undefined) usage("--role needs --name");
      if (!url && !text && !el && !netIdle && name === undefined) usage("Specify at least one condition (--url, --text, --el, --net-idle, or --name)");
      const timeoutMs = opts.timeout !== undefined ? Number(opts.timeout) : 15000;
      if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 595_000) usage("--timeout must be an integer 100..595000 ms");
      const t0 = Date.now();
      const base = url || text || el || netIdle ? rpc("call", { tool: "wait", args: { ...(url && { url }), ...(text && { text }), ...(el && { el }), ...(netIdle && { netIdle }), timeoutMs }, timeoutMs }, live(loadCfg())) : undefined;
      if (name === undefined) return base;
      // --name is polled from here (fresh snapshots) once the other conditions hold, within the same overall timeout
      return (async () => {
        const r: any = await base;
        const { url: at } = await waitName({ name, role }, Math.max(0, timeoutMs - (Date.now() - t0)));
        return { ok: true, matched: [...(r?.matched ?? []), "name"], elapsedMs: Date.now() - t0, url: at ?? r?.url };
      })();
    },
  },
  find: {
    description: "Rank snapshot elements matching an intent via local Laya (or text fallback); returns the top-3, or found:false with no matches",
    args: [{ name: "intent", description: "Natural language description of the element to find", required: true }],
    options: {
      top: { type: "string", description: "Max matches to return when confident (default 3)" },
      form: { type: "string", description: "Limit candidates to one form id (e.g. f1)" },
    },
    sideEffect: "none", output: "{intent, laya:boolean, found:boolean, confident:boolean, threshold, matches:[{id, kind, role, name, type?, href?, formId?, confidence, locators?}], candidates?}; found:false with matches:[] when no element both clears the threshold and shares a word with the intent (candidates = weak leads, do not act on them)",
    examples: ['robber find "checkout button"', 'robber find "email" --form f1 --top 3'],
    run: ({ args, opts }) => rpc("find", { intent: args[0]!, ...(opts.top !== undefined && { top: opts.top }), ...(opts.form !== undefined && { form: opts.form }) }, live(loadCfg())),
  },
  follow: {
    description: "Follow a link from the latest snapshot by its id and return what changed (previews if flagged unless --confirm)",
    args: [OPT_EL_ARG],
    options: { ...SEL_OPTS, confirm: CONFIRM, snap: SNAP_FLAG },
    sideEffect: "nav", output: DIFF_OUT + "; AMBIGUOUS_TARGET / NOT_FOUND with candidates for --name",
    examples: ["robber follow e3", "robber follow e3 --confirm", "robber follow e3 --snap", 'robber follow --name "Pricing"'],
    run: idOnly("follow"),
  },
  click: {
    description: "Click an interactive element from the latest snapshot by its id (previews if flagged unless --confirm)",
    args: [OPT_EL_ARG],
    options: { ...SEL_OPTS, confirm: CONFIRM, snap: SNAP_FLAG },
    sideEffect: "confirm", output: DIFF_OUT + "; AMBIGUOUS_TARGET / NOT_FOUND with candidates for --name",
    examples: ["robber click e2", "robber click e2 --confirm", "robber click e2 --snap", 'robber click --name "Add tag" --role button', 'robber click --name "Delete" --nth 2'],
    run: idOnly("click"),
  },
  fill: {
    description: "Set an input, textarea, select or contenteditable value by its snapshot id and fire input/change events",
    args: [OPT_EL_ARG, { name: "text", description: "Value or option text/value to set; `-` reads it from stdin", required: false }],
    options: { ...SEL_OPTS, file: FILE_OPT, snap: SNAP_FLAG },
    sideEffect: "none", output: DIFF_OUT + "; AMBIGUOUS_TARGET / NOT_FOUND with candidates for --name",
    examples: ['robber fill e1 "alice@example.com"', 'robber fill e1 "hello" --snap', 'robber fill --name Title "My post"', 'robber fill --name Body --file article.md', "cat article.md | robber fill --name Body -"],
    run: ({ args, opts }) => {
      const { sel, rest } = selOf(args, opts);
      return act("fill", { ...sel, ...textOf(rest, opts), snap: !!opts.snap });
    },
  },
  press: {
    description: "Press a key (Enter, Tab, Escape, Backspace, Delete, Arrow keys, Home, End, Space or one character such as ,) on an element or the focused one; trusted key events when the debugger can attach (previews Enter/Space that would activate something flagged unless --confirm)",
    args: [{ name: "key", description: `One of ${KEYS.join(", ")} (case-insensitive; esc, return accepted) or a single printable character`, required: true }, { name: "id", description: "Element id from the latest snapshot to focus first (default: the focused element); or use --name" }],
    options: { ...SEL_OPTS, confirm: CONFIRM, snap: SNAP_FLAG, synthetic: SYNTHETIC },
    sideEffect: "confirm", output: DIFF_OUT + "; {input:'trusted'|'synthetic'} added to the diff",
    examples: ["robber press Enter e4", "robber press , e4", "robber press ArrowDown e4", "robber press Enter e4 --confirm", 'robber press , --name Tags'],
    run: ({ args, opts }) => {
      const { sel, rest } = selOf(args.slice(1), opts);
      if (rest.length) usage("Pass an element id or --name, not both");
      return act("press", { ...sel, key: args[0]!, confirm: !!opts.confirm, snap: !!opts.snap, synthetic: !!opts.synthetic });
    },
  },
  type: {
    description: "Type text into an element key by key (keydown/keypress/input/keyup per character, a comma is a real comma keystroke) so comboboxes and autocompletes react; appends at the caret, unlike fill",
    args: [OPT_EL_ARG, { name: "text", description: "Text to type (no newlines or control characters: use `press Enter`); `-` reads it from stdin", required: false }],
    options: { ...SEL_OPTS, file: FILE_OPT, delay: { type: "string", description: "Milliseconds between keystrokes (default 5)" }, snap: SNAP_FLAG, synthetic: SYNTHETIC },
    sideEffect: "none", output: DIFF_OUT + "; {input:'trusted'|'synthetic'} added to the diff",
    examples: ['robber type e4 "robot,cli,"', 'robber type e4 "react" --delay 20', 'robber type --name Tags "robot,cli,"', "robber type --name Tags --file tags.txt"],
    run: ({ args, opts }) => {
      const { sel, rest } = selOf(args, opts);
      return act("type", { ...sel, ...textOf(rest, opts), delay: nonNeg(opts, "delay"), snap: !!opts.snap, synthetic: !!opts.synthetic });
    },
  },
  "form fill": {
    description: "Map JSON data keys to form fields by meaning; previews plan unless --confirm is passed",
    args: [{ name: "formId", description: "Form id from the latest snapshot (e.g. f1)", required: true }],
    options: {
      data: { type: "string", description: "JSON object of field keys to values (required)" },
      confirm: CONFIRM,
      snap: SNAP_FLAG,
    },
    sideEffect: "confirm", output: "{preview:true, formId, plan, lowConfidence, unmatched} without --confirm; diff with --confirm",
    examples: [`robber form fill f1 --data '{"email":"a@b.com"}'`, `robber form fill f1 --data '{"email":"a@b.com"}' --confirm`],
    run: ({ args, opts }) => {
      if (typeof opts.data !== "string" || !opts.data.trim()) usage("--data '<json>' is required", `Example: robber form fill ${args[0]!} --data '{"email":"a@b.com"}'`);
      let parsed: unknown;
      try { parsed = JSON.parse(opts.data as string); } catch { usage("--data must be valid JSON", "Pass a JSON object like '{\"email\":\"a@b.com\"}'"); }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) usage("--data must be a JSON object");
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (!["string", "number", "boolean"].includes(typeof v)) usage(`Field "${k}" value must be a string, number or boolean`);
      }
      return rpc("formFill", { formId: args[0]!, data: parsed, confirm: !!opts.confirm, snap: !!opts.snap }, live(loadCfg()));
    },
  },
  submit: {
    description: "Submit a form by form id (f1) or element id (previews if flagged unless --confirm)",
    args: [OPT_SUBMIT_ARG],
    options: { ...SEL_OPTS, confirm: CONFIRM, snap: SNAP_FLAG },
    sideEffect: "confirm", output: DIFF_OUT + "; AMBIGUOUS_TARGET / NOT_FOUND with candidates for --name",
    examples: ["robber submit f1", "robber submit f1 --confirm", "robber submit f1 --confirm --snap", 'robber submit --name "Create account" --role button'],
    run: idOnly("submit"),
  },
  upload: {
    description: "Attach local files to a file input by snapshot id, --name, or via --trigger (previews unless --confirm); hidden, off-screen and shadow-DOM inputs work",
    args: [OPT_EL_ARG, { name: "path", description: "Local file path(s) to upload (with --name or --trigger, every argument is a path)", required: true, variadic: true }],
    options: {
      ...SEL_OPTS,
      trigger: { type: "string", description: "Name of a button that makes the page create or reveal its file input (e.g. \"Add files and more\"); robber clicks it, takes the input without opening the native file dialog, sets the files and presses Escape to close any menu. --role/--nth pick the button; not with an id, --name or --debugger" },
      debugger: { type: "boolean", description: "Use chrome.debugger DOM.setFileInputFiles fallback" },
      confirm: CONFIRM,
      snap: SNAP_FLAG,
    },
    sideEffect: "confirm", output: "{preview:true, files} without --confirm (nothing is clicked); diff + fileInput:{how, files, accept?, multiple?} with --trigger --confirm; NOT_FOUND / UPLOAD_TOO_LARGE",
    examples: ["robber upload e1 ./avatar.png", "robber upload e1 ./avatar.png --confirm", 'robber upload --name "Cover image" ./cover.png --confirm', "robber snap --hidden --brief --grep file   # then: robber upload e75 ./a.png --confirm", 'robber upload --trigger "Add files and more" ./a.png --confirm'],
    run: ({ args, opts }) => {
      if (opts.trigger !== undefined) {
        if (opts.name !== undefined || opts.debugger) usage("--trigger cannot be combined with --name or --debugger", "--role and --nth pick the trigger button");
        if (!String(opts.trigger).trim()) usage("--trigger must not be empty");
        const { sel } = selOf(args, { ...opts, name: String(opts.trigger) });
        return act("upload", { ...sel, paths: args, trigger: true, confirm: !!opts.confirm, snap: !!opts.snap });
      }
      const { sel, rest } = selOf(args, opts);
      return act("upload", { ...sel, paths: rest, debugger: !!opts.debugger, confirm: !!opts.confirm, snap: !!opts.snap });
    },
  },
  run: {
    description: "Run a recipe (JSON list of steps: open, click, fill, type, press, upload, follow, submit, wait, verify) and return a per-step summary",
    args: [{ name: "recipe", description: "Recipe JSON file: {\"steps\":[{\"do\":\"open\",\"url\":\"...\"}, ...]}", required: true }],
    options: {
      var: { type: "string", multiple: true, description: "key=value for {{key}} in the recipe (repeatable); use this, not --var-file, to pass a file path (e.g. for a \"file\" field)" },
      "var-file": { type: "string", multiple: true, description: `key=path (or key=- for stdin): the file's CONTENTS (at most ${TEXT_CAP} bytes), not its path, become {{key}}; so \"file\": \"{{key}}\" would name a file called like the text (repeatable)` },
      confirm: { type: "boolean", description: "Execute steps marked \"outward\": true, and steps the side-effect rules flag (click/follow/submit/press/upload); every other step is unaffected" },
      "dry-run": { type: "boolean", description: "Print the resolved plan (variables substituted, long text truncated) without touching the browser" },
      "keep-going": { type: "boolean", description: "Continue after a failed step (the run still ends with STEPS_FAILED); outward/flagged steps still stop the run without --confirm" },
    },
    sideEffect: "confirm",
    output: "{ok, recipe, total, completed, skipped, steps:[{index, do, status:'ok'|'skipped'|'failed', target?, url?, ...}]}; stopped before an outward or rule-flagged step without --confirm: adds {stoppedBefore:<index>, remaining:<steps not run, including that one>, preview}, exit 0; a failing step ends the run with that step's error code plus {step, steps}; --dry-run: {dryRun:true, steps}",
    examples: ["robber run examples/fill-form.json --var url=https://example.com/contact --var name=Alice --dry-run", "robber run examples/fill-form.json --var url=https://example.com/contact --var name=Alice --var-file message=./message.txt", "robber run publish.json --var-file body=article.md --confirm"],
    run: async ({ args, opts }) => runRecipe(args[0]!, {
      vars: await readVars(opts.var as string[] | undefined, opts["var-file"] as string[] | undefined),
      confirm: !!opts.confirm, dryRun: !!opts["dry-run"], keepGoing: !!opts["keep-going"],
    }, { act, resolve: resolveSel, exec: (key, a, o) => COMMANDS[key]!.run({ args: a, opts: o }) as Promise<any> }),
  },
  "service start": {
    description: "Start the local service in the background (no-op if already running)",
    options: { wait: { type: "string", description: "Milliseconds to wait for the extension to connect after a fresh start (0..60000, default 8000, 0 = do not wait; only when an extension is already paired; env ROBBER_START_WAIT_MS sets the default)" } },
    sideEffect: "local", output: "Service status; alreadyRunning:true when it was running; waitedMs when it waited for the extension (connected shows the outcome)", examples: ["robber service start", "robber service start --wait 0"],
    run: async ({ opts }) => {
      const wait = opts.wait === undefined ? Number(process.env.ROBBER_START_WAIT_MS ?? 8000) : Number(opts.wait);
      if (!Number.isInteger(wait) || wait < 0 || wait > 60_000) usage("--wait must be an integer 0..60000 ms");
      let s: any = await serviceCommand("start");
      if (!s.alreadyRunning && s.paired && !s.connected && wait > 0) { // a paired extension reconnects a few seconds after a restart; nothing to wait for before pairing
        const t0 = Date.now();
        while (!s.connected && Date.now() - t0 < wait) {
          await new Promise((r) => setTimeout(r, 250));
          s = (await serviceCommand("status").catch(() => s)) as any;
        }
        s = { ...s, waitedMs: Date.now() - t0 };
      }
      return withExtFolder(s);
    },
  },
  "service stop": {
    description: "Stop the local service",
    sideEffect: "local", output: "{stopped}", examples: ["robber service stop"],
    run: () => serviceCommand("stop"),
  },
  "service status": {
    description: "Show whether the service runs, its port, version and extension connection",
    sideEffect: "none", output: "{running, port, version, connected, extensionInstalled, extensionInstallHint?, halt, ...}; portInUse:true when a foreign process holds the port", examples: ["robber service status"],
    run: async () => withExtFolder(await serviceCommand("status")),
  },
  "service resume": {
    description: "Clear HALT state after resolving a login wall, captcha or checkpoint and resume the queue",
    sideEffect: "local", output: "{resumed:true, wasHalted, reason?, queue}", examples: ["robber service resume"],
    run: () => serviceCommand("resume"),
  },
  "service run": {
    description: "Run the service in the foreground (used by `service start`)",
    sideEffect: "local", output: "Runs until stopped", examples: ["robber service run"], hidden: true,
    run: () => serviceCommand("run"),
  },
  "config get": {
    description: "Show config values with their source (env, config, default)",
    args: [KEY_ARG], sideEffect: "none", output: "{port:{value,source}}", examples: ["robber config get", "robber config get port"],
    run: ({ args }) => configCommand("get", args),
  },
  "config set": {
    description: "Set a config value in the state dir config file",
    args: [{ ...KEY_ARG, required: true }, { name: "value", description: "New value", required: true }],
    sideEffect: "local", output: "All config values after the change", examples: ["robber config set port 47900"],
    run: ({ args }) => configCommand("set", args),
  },
  "config unset": {
    description: "Remove a config value so the default (or env) applies",
    args: [{ ...KEY_ARG, required: true }], sideEffect: "local", output: "All config values after the change", examples: ["robber config unset port"],
    run: ({ args }) => configCommand("unset", args),
  },
  doctor: {
    description: "Check versions, port, state dir modes, service, extension connection and files, Chrome; exit 1 on any failure",
    sideEffect: "none", output: "{ok, checks:[{name, ok, detail, fix}]}", examples: ["robber doctor"],
    run: () => doctor(),
  },
  update: {
    description: "Check for and safely install a newer robber release from a configured integrity-checked feed",
    options: { check: { type: "boolean", description: "Check for updates without installing" } },
    sideEffect: "local", output: "{configured, currentVersion, latestVersion?, updateAvailable}; update installs a verified release archive",
    examples: ["robber update --check", "robber update"],
    run: ({ opts }) => updateCommand(!!opts.check),
  },
  "extension install": {
    description: "Copy the bundled extension to <state dir>/extension and ask the connected extension to reload itself; falls back to manual Load unpacked steps",
    options: { open: { type: "boolean", description: "Also open chrome://extensions in Google Chrome when automatic reload is not possible" } },
    sideEffect: "local", output: "{path, version, extensionId, changed, backup, clipboard, opened, reloaded:{sent,error?}, steps}",
    examples: ["robber extension install", "robber extension install --open"],
    run: ({ opts }) => extensionCommand("install", { open: !!opts.open }),
  },
  "extension path": {
    description: "Show where the unpacked extension lives and whether it matches this binary",
    sideEffect: "none", output: "{path, installed, upToDate}", examples: ["robber extension path"],
    run: () => extensionCommand("path"),
  },
  "extension reload": {
    description: "Ask the connected extension to reload itself (after `extension install`); works even when its version was rejected",
    sideEffect: "local", output: "{sent:true}; NOT_CONNECTED (exit 4) when no extension is connected", examples: ["robber extension reload"],
    run: () => extensionCommand("reload"),
  },
  "extension pair": {
    description: "Print a one-time pairing code (10 min, single use) to paste into the robber popup; replaces any earlier pairing",
    sideEffect: "local", output: "{code, expiresAt, paired, steps}", examples: ["robber extension pair"],
    run: () => extensionCommand("pair"),
  },
  "extension unpair": {
    description: "Revoke the pairing secret; the extension must pair again before it gets any job",
    sideEffect: "local", output: "{unpaired:true, wasPaired}", examples: ["robber extension unpair"],
    run: () => extensionCommand("unpair"),
  },
  "extension ping": {
    description: "Round trip through the queue to the paired extension: returns its version and open tab count",
    options: { timeout: { type: "string", description: "Milliseconds to wait for the extension's answer (100-600000)", default: "10000" } },
    sideEffect: "none", output: "{version, tabs}; NOT_CONNECTED (exit 4) when no paired extension is connected; TIMEOUT (exit 1)",
    examples: ["robber extension ping"],
    run: ({ opts }) => extensionCommand("ping", { timeout: opts.timeout as string }),
  },
  "queue list": {
    description: "Show the latest 50 jobs (newest first) with state and counts per state",
    options: { state: { type: "string", description: "Only jobs in this state", values: STATES } },
    sideEffect: "none", output: "{jobs:[{id, tool, kind, state, result, code, error, attempts, createdAt, startedAt, finishedAt}], counts}",
    examples: ["robber queue list", "robber queue list --state unverified"],
    run: ({ opts }) => queue({ op: "list", state: opts.state }),
  },
  "queue show": {
    description: "Show one job with its args, result or error",
    args: [ID_ARG], sideEffect: "none", output: "{id, tool, kind, state, args, result, code, error, ...}; NOT_FOUND",
    examples: ["robber queue show 12"],
    run: ({ args }) => queue({ op: "show", id: args[0] }),
  },
  "queue cancel": {
    description: "Cancel a job that has not started yet (state queued); its waiting caller gets CANCELLED",
    args: [ID_ARG], sideEffect: "local", output: "The cancelled job; INVALID_STATE when it is not queued",
    examples: ["robber queue cancel 12"],
    run: ({ args }) => queue({ op: "cancel", id: args[0] }),
  },
  "session tabs": {
    description: "List Chrome tabs with host and session-masked URLs (no navigation)",
    options: { profile: PROFILE_OPT },
    sideEffect: "none", output: "{tabs:[{id, windowId, active, status, host, title, url}]}; urls masked",
    examples: ["robber session tabs", "robber session tabs --profile ./profile.json"],
    run: ({ opts }) => tool("tabsList", { sessionPattern: profileOf(opts).session.pattern }),
  },
  "session select": {
    description: "Pin a specific tab after checking its host and page, then use it for snap and recon",
    args: [{ name: "id", description: "Tab id from `robber session tabs`", required: true }],
    options: {
      profile: PROFILE_OPT,
      "expect-page": { type: "string", description: "Expected title or page text fragment" },
      "expect-text": { type: "string", description: "Expected visible text fragment" },
    },
    sideEffect: "none", output: "{tabId, host, title, url, verified:true}; CANNOT_ACT when host/page do not match",
    examples: ["robber session select 42", "robber session select 42 --expect-page cPanel --profile ./profile.json"],
    run: ({ args, opts }) => {
      const p = profileOf(opts);
      return tool("selectTab", {
        id: args[0], hostPatterns: p.hosts, sessionPattern: p.session.pattern,
        ...(typeof opts["expect-page"] === "string" && { expectPage: opts["expect-page"] }),
        ...(typeof opts["expect-text"] === "string" && { expectText: opts["expect-text"] }),
      });
    },
  },
  "session check": {
    description: "Probe the pinned tab's session path and report validity with remediation hints",
    options: {
      profile: PROFILE_OPT,
      timeout: { type: "string", description: "Probe timeout in ms (500-10000, default 4000)" },
    },
    sideEffect: "none", output: "{host, session:'***', state:'active'|'expired'|'blocked_by_host_policy'|'unknown', status, reason, url, tabId}",
    examples: ["robber session check", "robber session check --profile ./profile.json --timeout 6000"],
    run: ({ opts }) => {
      const p = profileOf(opts);
      const raw = opts.timeout === undefined ? 4000 : Number(opts.timeout);
      if (!Number.isInteger(raw) || raw < 500 || raw > 10_000) usage("--timeout must be an integer 500..10000 ms");
      return tool("sessionCheck", {
        sessionPattern: p.session.pattern, loginMarkers: p.session.loginMarkers,
        probePath: p.session.probePath ?? "/", timeoutMs: raw,
      });
    },
  },
  inventory: {
    description: "List profile-allowed tools and categories on the pinned page without session ids or field values",
    options: {
      profile: PROFILE_OPT,
      category: { type: "string", description: "Only show one category" },
      top: { type: "string", description: "Max tools to return (default 100)" },
    },
    sideEffect: "none", output: "{host, tools:[{name, category, interface, available, href}], categories, omitted}",
    examples: ["robber inventory", "robber inventory --category 'FTP Accounts' --top 20"],
    run: async ({ opts }) => {
      const p = profileOf(opts);
      const r: any = await tool("inventory", { sessionPattern: p.session.pattern, toolSelector: p.selectors.toolLink || "a[href]", allowlist: p.tools });
      const top = opts.top === undefined ? 100 : Number(opts.top);
      if (!Number.isInteger(top) || top < 1 || top > 500) usage("--top must be an integer 1..500");
      return {
        ...r,
        tools: r.tools.filter((t: any) => !opts.category || t.category === opts.category).slice(0, top),
      };
    },
  },
  "table show": {
    description: "Read a visible table from the latest snapshot as structured rows with pagination info",
    args: [EL_ARG],
    options: { profile: PROFILE_OPT },
    sideEffect: "none", output: "{headers, rows, rowCount, truncated, pagination, incomplete}; STALE_REF when the table is gone",
    examples: ["robber table show e42", "robber table show e42 --profile ./profile.json"],
    run: ({ args, opts }) => tool("tableRead", { id: args[0], sessionPattern: profileOf(opts).session.pattern }),
  },
  "form inspect": {
    description: "Inspect a form's structure, hidden field names and validation without printing values",
    args: [EL_ARG],
    options: { profile: PROFILE_OPT },
    sideEffect: "none", output: "{id, action, method, fields:[{id, tag, type, name, hidden, hasValue}], hidden, validation}",
    examples: ["robber form inspect f1", "robber form inspect e12"],
    run: ({ args, opts }) => tool("formInspect", { id: args[0], sessionPattern: profileOf(opts).session.pattern }),
  },
  verify: {
    description: "Assert visible text, absence, URL glob or element presence on the pinned page",
    options: {
      contains: { type: "string", description: "Expected visible text substring" },
      "absent-text": { type: "string", description: "Text that must be absent" },
      url: { type: "string", description: "Expected URL glob" },
      el: { type: "string", description: "Element id from the latest snapshot that must exist" },
      profile: PROFILE_OPT,
    },
    sideEffect: "none", output: "{ok, matched, checks, url}",
    examples: ['robber verify --contains "Account created"', 'robber verify --absent-text "Delete User" --url "*/ftpaccounts/*"'],
    run: ({ opts }) => {
      if (!opts.contains && !opts["absent-text"] && !opts.url && !opts.el) usage("Specify at least one assertion (--contains, --absent-text, --url or --el)");
      return tool("verify", {
        ...(typeof opts.contains === "string" && { text: opts.contains }),
        ...(typeof opts["absent-text"] === "string" && { absentText: opts["absent-text"] }),
        ...(typeof opts.url === "string" && { url: opts.url }),
        ...(typeof opts.el === "string" && { el: opts.el }),
        sessionPattern: profileOf(opts).session.pattern,
      });
    },
  },
  capabilities: {
    description: "Build a capability set from a profile and observed site endpoints (never bypass hosting restrictions)",
    options: { profile: PROFILE_OPT, host: { type: "string", description: "Host whose cached endpoints count as observations" } },
    sideEffect: "none", output: "{capabilities, summary, observed}",
    examples: ["robber capabilities", "robber capabilities --host example.com --profile ./profile.json"],
    run: async ({ opts }) => {
      const p = profileOf(opts);
      let observed: any[] = [];
      if (typeof opts.host === "string" && opts.host) {
        try { const site: any = await rpc("siteShow", { host: opts.host }, live(loadCfg())); observed = site.endpoints ?? []; } catch { observed = []; }
      }
      const caps = p.tools.map((t) => {
        const slug = t.name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
        const hit = observed.find((e) => String(e.path).toLowerCase().includes(slug.split("_")[0] ?? ""));
        const evidence = hit ? `observed ${hit.method} ${hit.path} for ${opts.host}` : "";
        return capability({ id: slug, interface: t.interface, status: t.status ?? "experimental", ...(evidence && { liveVerified: true, evidence }) });
      });
      const set = capabilitySet(caps);
      return { capabilities: set.capabilities, summary: capabilitySummary(set), observed: observed.length };
    },
  },
  "download list": {
    description: "List browser download metadata from the paired extension (no file contents)",
    options: { profile: PROFILE_OPT },
    sideEffect: "none", output: "{downloads:[{id, filename, url, state, bytesReceived, totalBytes, error?}]}",
    examples: ["robber download list"],
    run: ({ opts }) => tool("downloadList", { sessionPattern: profileOf(opts).session.pattern }),
  },
  "download hash": {
    description: "Hash a downloaded local file with a size cap before comparing artifacts",
    args: [{ name: "path", description: "Local file to hash (max 100 MB)", required: true }],
    sideEffect: "none", output: "{path, bytes, sha256}",
    examples: ["robber download hash /tmp/report.csv"],
    run: async ({ args }) => {
      const path = resolvePath(args[0]!);
      let size = 0;
      try { const st = statSync(path); if (!st.isFile()) usage("not a regular file"); size = st.size; }
      catch { usage("file not found"); }
      if (size > 100_000_000) usage("file exceeds the 100 MB hash cap");
      const bytes = Buffer.from(await Bun.file(path).arrayBuffer());
      return { path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    },
  },
  "doctor live": {
    description: "Run a redacted live recon against a URL and record evidence that can mark capabilities live-verified",
    args: [{ name: "url", description: "http(s) URL to open in robber's tab", required: true }],
    options: {
      profile: PROFILE_OPT,
      out: { type: "string", description: "Write the redacted evidence bundle to a file (mode 600)" },
    },
    sideEffect: "nav", output: "{live, url, host, session, tools, evidence, capabilities, verifiedAt}; evidence file with --out",
    examples: ["robber doctor live https://example.com", "robber doctor live https://host:2083/cpsess1/ --out ./evidence.json"],
    run: async ({ args, opts }) => {
      const p = profileOf(opts), url = normUrl(args[0]!);
      const snap: any = await tool("open", { url, tab: "group", full: false });
      const session: any = await tool("sessionCheck", {
        sessionPattern: p.session.pattern, loginMarkers: p.session.loginMarkers,
        probePath: p.session.probePath ?? "/", timeoutMs: 4000,
      }).catch((e: any) => ({ state: "unknown", reason: String(e?.message ?? e) }));
      const inv: any = await tool("inventory", {
        sessionPattern: p.session.pattern, toolSelector: p.selectors.toolLink || "a[href]", allowlist: p.tools,
      }).catch(() => ({ tools: [], categories: [] }));
      const masked = maskProfileUrl(p, String(snap.url || url));
      let host = String(session.host || "");
      if (!host) { try { host = new URL(String(snap.url || url)).host; } catch { host = ""; } }
      const evidence = {
        title: String(snap.title || "").slice(0, 300),
        textLength: Number(snap.textLength) || 0,
        elements: Array.isArray(snap.elements) ? snap.elements.length : 0,
        links: Array.isArray(snap.links) ? snap.links.length : 0,
        sessionState: session.state ?? "unknown",
        toolNames: (inv.tools || []).map((t: any) => t.name).slice(0, 100),
      };
      const verifiedAt = new Date().toISOString();
      const note = `live recon at ${verifiedAt}: ${session.state ?? "unknown"}, ${evidence.toolNames.length} tools`;
      const caps = capabilitySet([
        capability({ id: "session.check", interface: "local_network", status: "experimental",
          ...(session.state && session.state !== "unknown" && { liveVerified: true, evidence: note }) }),
        capability({ id: "inventory", interface: "extension_page", status: "experimental",
          ...(evidence.toolNames.length > 0 && { liveVerified: true, evidence: note }) }),
      ]);
      const result = {
        live: true, url: masked, host,
        session: session.state ?? "unknown", tools: evidence.toolNames.length,
        evidence, capabilities: capabilitySummary(caps), verifiedAt,
      };
      if (opts.out !== undefined) {
        if (typeof opts.out !== "string" || !opts.out.trim() || opts.out.length > 500) usage("--out must be a short file path");
        const path = resolvePath(opts.out as string);
        writeFileSync(path, JSON.stringify({ ...result, raw: null }, null, 2) + "\n", { mode: 0o600 });
        return { ...result, path };
      }
      return result;
    },
  },
  "trace export": {
    description: "Export a redacted, replay-safe scenario from queued jobs and the cached site map",
    options: {
      host: { type: "string", description: "Include the cached site map for this host" },
      out: { type: "string", description: "Write the scenario to a file (mode 600) instead of stdout" },
    },
    sideEffect: "local", output: "Scenario JSON; with --out: {path, version, steps, host}",
    examples: ["robber trace export", "robber trace export --host example.com --out ./scenario.json"],
    run: async ({ opts }) => {
      const scenario: any = await rpc("traceExport", { ...(typeof opts.host === "string" && { host: opts.host }) }, live(loadCfg()));
      if (opts.out === undefined) return scenario;
      if (typeof opts.out !== "string" || !opts.out.trim() || opts.out.length > 500) usage("--out must be a short file path");
      const path = resolvePath(opts.out as string);
      writeFileSync(path, JSON.stringify(scenario, null, 2) + "\n", { mode: 0o600 });
      return { path, version: scenario.version, steps: scenario.steps.length, ...(scenario.host && { host: scenario.host }) };
    },
  },
  "kit init": {
    description: "Scaffold a domain-specific CLI that reuses robber's public kit, profile and redaction rules",
    args: [{ name: "name", description: "Project name (lowercase slug)", required: true }],
    options: {
      dir: { type: "string", description: "Target directory (default: ./<name>)" },
      profile: { type: "string", description: "Profile JSON file (default: built-in cPanel profile)" },
      force: { type: "boolean", description: "Overwrite generated files in a non-empty directory" },
    },
    sideEffect: "local", output: "{dir, files, name, profile, next}",
    examples: ["robber kit init mypanel", "robber kit init mypanel --dir ../mypanel --profile ./profile.json"],
    run: ({ args, opts }) => initProject({
      name: args[0]!,
      ...(typeof opts.dir === "string" && { dir: opts.dir }),
      ...(typeof opts.profile === "string" && { profile: opts.profile }),
      force: !!opts.force,
    }),
  },
  "kit profile validate": {
    description: "Validate a site profile and print the normalized result",
    args: [{ name: "path", description: "Profile JSON file", required: true }],
    sideEffect: "none", output: "Normalized profile JSON; USAGE when invalid",
    examples: ["robber kit profile validate ./profile.json"],
    run: ({ args }) => loadProfile(args[0]),
  },
  "kit docs": {
    description: "Regenerate a scaffolded project's README, SECURITY, RECOVERY, COMMANDS and CI",
    args: [{ name: "dir", description: "Project directory", required: true }],
    options: { profile: PROFILE_OPT, force: { type: "boolean", description: "Overwrite existing generated docs" } },
    sideEffect: "local", output: "{dir, files}",
    examples: ["robber kit docs ./mypanel --force"],
    run: ({ args, opts }) => writeDocs(args[0], {
      name: basename(resolvePath(args[0])), kitPath: kitEntry(), profile: profileOf(opts),
    }, !!opts.force),
  },
  "kit doctor": {
    description: "Check a scaffolded project's files, profile and kit entry",
    args: [{ name: "dir", description: "Project directory", required: true }],
    sideEffect: "none", output: "{ok, checks:[{name, ok}]}",
    examples: ["robber kit doctor ./mypanel"],
    run: ({ args }) => doctorProject(args[0]),
  },
  "kit package": {
    description: "Pack a scaffolded project into a .tar.gz for HTTPS publishing",
    args: [{ name: "dir", description: "Project directory", required: true }],
    options: { out: { type: "string", description: "Archive path (default: <dir>.tar.gz)" } },
    sideEffect: "local", output: "{path, bytes}",
    examples: ["robber kit package ./mypanel --out ./mypanel.tar.gz"],
    run: ({ args, opts }) => packageProject(args[0], typeof opts.out === "string" ? opts.out : undefined),
  },
  "kit mask": {
    description: "Mask a URL with a site profile's session pattern and sensitive keys",
    args: [{ name: "url", description: "URL to mask", required: true }],
    options: { profile: { type: "string", description: "Profile JSON file (default: built-in cPanel profile)" } },
    sideEffect: "none", output: "Masked URL string",
    examples: ["robber kit mask 'https://host:2083/cpsess123/x?post_login=42'"],
    run: ({ args, opts }) => maskProfileUrl(loadProfile(typeof opts.profile === "string" ? opts.profile : undefined), args[0]!),
  },
};

// Longest command key matching the leading words.
export function resolve(words: string[]): { key: string; rest: string[] } | null {
  for (let n = Math.min(3, words.length); n > 0; n--) {
    const key = words.slice(0, n).join(" ");
    if (Object.hasOwn(COMMANDS, key)) return { key, rest: words.slice(n) };
  }
  return null;
}

export const groupOf = (prefix: string) => Object.keys(COMMANDS).filter((k) => k.startsWith(prefix + " ") && !COMMANDS[k]!.hidden);
