import { readFileSync, statSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { missingFile, readText, TEXT_CAP, type ActKind, type ActParams } from "./act";
import { CliError, usage } from "./errors";
import { isMissingTarget, type Picked, type Sel } from "./target";

// Recipe: {"steps":[{"do":"<kind>", ...fields}]}. Fields per kind below; `optional` and `outward` are allowed on every step, `approved` on click/follow/submit/press/upload.
const SEL = ["id", "name", "role", "nth"];
const FIELDS: Record<string, string[]> = {
  open: ["url", "tab"],
  click: SEL, follow: SEL, submit: SEL, upload: [...SEL, "path"],
  fill: [...SEL, "text", "file"],
  type: [...SEL, "text", "file", "delay", "synthetic"],
  press: ["key", "synthetic", ...SEL],
  wait: ["url", "text", "el", "netIdle", "timeout", "name", "role"], // name/role: an element with that name exists
  verify: ["contains", "absentText", "url", "el", ...SEL.slice(1)], // name/role/nth: assert that an element with that name exists
};
const TYPE: Record<string, "s" | "n" | "b" | "s|a"> = {
  url: "s", tab: "s", id: "s", name: "s", role: "s", nth: "n", text: "s", file: "s", key: "s", delay: "n", timeout: "n", contains: "s", absentText: "s", el: "s",
  path: "s|a", synthetic: "b", netIdle: "b", optional: "b", outward: "b", approved: "b",
};
const ACTS = ["click", "follow", "submit", "fill", "type", "press", "upload"];
const FLAGGABLE = ["upload"]; // `approved` applies to upload only: a recipe author may pre-approve sending a named local file, never a click, submit or key press
const TOP = ["steps", "description"];

export type Step = { do: string; optional?: boolean; outward?: boolean; approved?: boolean; [k: string]: unknown };

export async function readVars(vars: string[] = [], files: string[] = []) {
  const out: Record<string, string> = {};
  const split = (kv: string, flag: string) => {
    const i = kv.indexOf("=");
    if (i < 1 || !/^[A-Za-z_][\w.-]*$/.test(kv.slice(0, i))) usage(`--${flag} needs key=value, got ${JSON.stringify(kv)}`);
    return [kv.slice(0, i), kv.slice(i + 1)] as const;
  };
  for (const kv of vars) { const [k, v] = split(kv, "var"); out[k] = v; }
  for (const kv of files) { const [k, p] = split(kv, "var-file"); out[k] = await readText(p); }
  return out;
}

// Single pass, so a value that itself contains {{...}} (an article body) is never expanded again.
const VAR = /\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}/g;
function subst(v: unknown, vars: Record<string, string>, at: string): unknown {
  if (typeof v === "string") return v.replace(VAR, (_m, k: string) => Object.hasOwn(vars, k) ? vars[k]! : usage(`Undefined variable {{${k}}} in ${at}`, `Pass --var ${k}=<value> or --var-file ${k}=<path>`));
  if (Array.isArray(v)) return v.map((x) => subst(x, vars, at));
  return v;
}

export function loadRecipe(path: string, vars: Record<string, string>): Step[] {
  let raw: any;
  try { raw = JSON.parse(readFileSync(resolvePath(path), "utf8")); }
  catch (e: any) { return usage(e?.code === "ENOENT" ? `Recipe not found: ${path}` : `Recipe is not valid JSON: ${path}`); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Array.isArray(raw.steps) || !raw.steps.length) usage('A recipe is {"steps":[{"do":"open","url":"..."}, ...]} with at least one step');
  for (const k of Object.keys(raw)) if (!TOP.includes(k)) usage(`Unknown recipe key "${k}"`, `Allowed: ${TOP.join(", ")}`);
  return raw.steps.map((s: any, i: number): Step => {
    const at = `step ${i}`;
    if (!s || typeof s !== "object" || Array.isArray(s)) usage(`${at} must be an object`);
    const kind = s.do;
    if (typeof kind !== "string" || !Object.hasOwn(FIELDS, kind)) usage(`${at}: "do" must be one of ${Object.keys(FIELDS).join(", ")}`);
    const out: any = {};
    for (const [k, v] of Object.entries(s)) {
      if (k !== "do" && k !== "optional" && k !== "outward" && k !== "approved" && !FIELDS[kind]!.includes(k)) usage(`${at} (${kind}): unknown field "${k}"`, `Allowed: ${FIELDS[kind]!.join(", ")}, optional, outward${FLAGGABLE.includes(kind) ? ", approved" : ""}`);
      const t = k === "do" ? "s" : TYPE[k]!, ok = t === "s" ? typeof v === "string" : t === "n" ? Number.isInteger(v) : t === "b" ? typeof v === "boolean" : typeof v === "string" || (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string"));
      if (!ok) usage(`${at} (${kind}): "${k}" must be ${{ s: "a string", n: "an integer", b: "true or false", "s|a": "a string or a list of strings" }[t]}`);
      out[k] = subst(v, vars, `${at} field "${k}"`);
    }
    const has = (k: string) => out[k] !== undefined;
    if (out.nth !== undefined && out.nth < 1) usage(`${at} (${kind}): "nth" counts from 1`);
    if ((has("role") || has("nth")) && !has("name")) usage(`${at} (${kind}): "role" and "nth" need "name"`);
    if (has("id") && has("name")) usage(`${at} (${kind}): give "id" or "name", not both`);
    if (ACTS.includes(kind) && kind !== "press" && !has("id") && !has("name")) usage(`${at} (${kind}): needs "name" (or "id")`);
    if (kind === "open" && !has("url")) usage(`${at} (open): needs "url"`);
    if (kind === "press" && !has("key")) usage(`${at} (press): needs "key"`);
    if (kind === "upload" && !has("path")) usage(`${at} (upload): needs "path"`);
    if ((kind === "fill" || kind === "type") && has("text") === has("file")) usage(`${at} (${kind}): give exactly one of "text" or "file"`);
    if (kind === "wait" && !["url", "text", "el", "netIdle", "name"].some(has)) usage(`${at} (wait): needs at least one of url, text, el, netIdle, name`);
    if (out.approved === true) {
      if (out.outward === true) usage(`${at} (${kind}): "approved" cannot be combined with "outward": true`, "Outward steps always need --confirm; approve only steps that are not outward.");
      if (!FLAGGABLE.includes(kind)) usage(`${at} (${kind}): "approved" applies only to ${FLAGGABLE.join(", ")} steps`);
    }
    if (kind === "verify" && !["contains", "absentText", "url", "el", "name"].some(has)) usage(`${at} (verify): needs at least one of contains, absentText, url, el, name`);
    return out;
  });
}

const clip = (v: unknown): unknown => typeof v === "string" && v.length > 80 ? `${v.slice(0, 80)}… (${v.length} chars)` : v;
const briefResult = (r: any) => !r || typeof r !== "object" ? {} : Object.fromEntries(["url", "title", "urlChanged", "matched", "elapsedMs", "validation"].filter((k) => r[k] !== undefined && !(Array.isArray(r[k]) && !r[k].length)).map((k) => [k, r[k]]));

export type Deps = {
  act: (kind: ActKind, p: ActParams) => Promise<any>;
  resolve: (sel: Sel, kind: ActKind) => Promise<Picked>;
  /** open / wait / verify: the same code path as the CLI command */
  exec: (key: "open" | "wait" | "verify", args: string[], opts: Record<string, unknown>) => Promise<any>;
};

export async function runRecipe(path: string, o: { vars: Record<string, string>; confirm: boolean; dryRun: boolean; keepGoing: boolean }, deps: Deps) {
  const steps = loadRecipe(path, o.vars), recipe = resolvePath(path);
  if (o.dryRun) {
    const plan = [];
    for (const [i, s] of steps.entries()) {
      const { do: kind, ...rest } = s, shown: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rest)) shown[k] = Array.isArray(v) ? v.map(clip) : clip(v);
      if (typeof s.file === "string") { // check now what a real run would read
        let size = 0;
        try { size = statSync(resolvePath(s.file)).size; } catch { missingFile(s.file, `step ${i}: file not found`); }
        if (size > TEXT_CAP) usage(`step ${i}: ${s.file} is ${size} bytes; the limit is ${TEXT_CAP} (1 MiB)`);
        shown.bytes = size;
      }
      plan.push({ index: i, do: kind, ...shown });
    }
    return { dryRun: true, recipe, total: steps.length, outward: steps.flatMap((s, i) => (s.outward ? [i] : [])), approved: steps.flatMap((s, i) => (s.approved && !s.outward ? [i] : [])), steps: plan };
  }

  const done: Record<string, unknown>[] = [], failed: number[] = [];
  const result = (extra: object = {}) => ({ ok: failed.length === 0, recipe, total: steps.length, completed: done.filter((d) => d.status === "ok").length, skipped: done.filter((d) => d.status === "skipped").length, steps: done, ...extra });
  const finish = (extra: object = {}) => {
    if (!failed.length) return result(extra);
    throw new CliError("STEPS_FAILED", `${failed.length} step(s) failed: ${failed.join(", ")}`, "See steps[].error.", result(extra));
  };

  for (const [i, s] of steps.entries()) {
    const kind = s.do, sel: Sel = { id: s.id as string | undefined, name: s.name as string | undefined, role: s.role as string | undefined, nth: s.nth as number | undefined };
    try {
      let target: Picked | undefined;
      if (sel.name !== undefined && kind !== "open" && kind !== "wait") { // wait --name waits for the element to appear, so it is not resolved up front
        try { target = await deps.resolve(sel, (ACTS.includes(kind) ? kind : "click") as ActKind); }
        catch (e) { if (s.optional && isMissingTarget(e)) { done.push({ index: i, do: kind, status: "skipped", reason: (e as Error).message }); continue; } throw e; }
      }
      const who = target ?? (sel.id ? { id: sel.id } : undefined);
      // `outward` steps never run without --confirm: stop here, nothing about this step is sent.
      if (s.outward && !o.confirm) {
        return finish({ stoppedBefore: i, remaining: steps.length - i, preview: { preview: true, outward: true, step: i, do: kind, ...(who && { target: who }), summary: `Would ${kind}${target ? ` ${target.role} ${JSON.stringify(target.name)}` : sel.id ? ` ${sel.id}` : ""} (step marked outward)`, hint: "Re-run with --confirm to execute this step and the ones after it." } });
      }
      // `approved` (not outward): the recipe author pre-approved this step, so it runs with confirm even without --confirm.
      const approved = !!s.approved && !s.outward;
      const r = await runStep(s, who?.id, approved || (o.confirm && !!s.outward), deps);
      if (r?.preview) { // flagged by the side-effect rules
        if (!o.confirm) return finish({ stoppedBefore: i, remaining: steps.length - i, preview: { ...r, step: i } });
        done.push({ index: i, do: kind, status: "ok", confirmed: true, ...(target && { target }), ...briefResult(await runStep(s, who?.id, true, deps)) });
      } else done.push({ index: i, do: kind, status: "ok", ...(target && { target }), ...(s.outward && { confirmed: true }), ...(approved && { approved: true }), ...briefResult(r) });
    } catch (e) {
      const err = e instanceof CliError ? e : new CliError("INTERNAL", String((e as Error)?.message ?? e));
      done.push({ index: i, do: kind, status: "failed", error: { code: err.code, message: err.message, ...(err.hint && { hint: err.hint }) } });
      failed.push(i);
      if (!o.keepGoing) throw new CliError(err.code, `Step ${i} (${kind}) failed: ${err.message}`, err.hint, { ...err.extra, step: i, ...result() });
    }
  }
  return finish();
}

async function runStep(s: Step, id: string | undefined, confirm: boolean, deps: Deps): Promise<any> {
  const kind = s.do;
  if (kind === "open") return deps.exec("open", [String(s.url)], { brief: true, ...(s.tab !== undefined && { tab: s.tab }) });
  if (kind === "wait") return deps.exec("wait", [], { ...(s.url !== undefined && { url: s.url }), ...(s.text !== undefined && { text: s.text }), ...(s.el !== undefined && { el: s.el }), ...(s.name !== undefined && { name: s.name }), ...(s.role !== undefined && { role: s.role }), "net-idle": !!s.netIdle, ...(s.timeout !== undefined && { timeout: String(s.timeout) }) });
  if (kind === "verify") {
    if (s.name === undefined && !["contains", "absentText", "url", "el"].some((k) => s[k] !== undefined)) usage("verify needs an assertion");
    const r = await deps.exec("verify", [], { ...(s.contains !== undefined && { contains: s.contains }), ...(s.absentText !== undefined && { "absent-text": s.absentText }), ...(s.url !== undefined && { url: s.url }), ...((id ?? s.el) !== undefined && { el: id ?? s.el }) });
    if (!r?.ok) throw new CliError("VERIFY_FAILED", `Verification failed (${Object.entries(r?.checks ?? {}).filter(([, v]) => !v).map(([k]) => k).join(", ") || "no check passed"})`, undefined, { checks: r?.checks });
    return r;
  }
  const paths = typeof s.path === "string" ? [s.path] : (s.path as string[] | undefined);
  return deps.act(kind as ActKind, { ...(id !== undefined && { id }), text: s.text as string | undefined, file: s.file as string | undefined, key: s.key as string | undefined, paths, delay: s.delay as number | undefined, synthetic: !!s.synthetic, confirm });
}
