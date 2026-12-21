import { readFileSync, statSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { rpc } from "./client";
import { loadCfg } from "./config";
import { live } from "./ctl";
import { CliError, usage } from "./errors";
import { isMissingTarget, pickTarget, type Kinds, type Picked, type Sel } from "./target";

// One implementation behind click/follow/submit/fill/type/press/upload (CLI) and the same steps in `robber run`.
export type ActKind = "click" | "follow" | "submit" | "fill" | "type" | "press" | "upload";
export type ActParams = Sel & { text?: string; file?: string; key?: string; paths?: string[]; delay?: number; synthetic?: boolean; debugger?: boolean; trigger?: boolean; confirm?: boolean; snap?: boolean };

export const tool = (name: string, args: object) => rpc("call", { tool: name, args }, live(loadCfg()));

export const KEYS = ["Enter", "Tab", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "Space"];
export const canonKey = (k: string) => {
  if (Array.from(k).length === 1 && k >= " " && k !== "\x7f") return k === " " ? "Space" : k;
  const l = k.toLowerCase(), name = KEYS.find((n) => n.toLowerCase() === l) ?? (l === "esc" ? "Escape" : l === "return" ? "Enter" : undefined);
  return name ?? usage(`Unknown key ${JSON.stringify(k)}`, `Use ${KEYS.join(", ")} or one printable character`);
};

// follow targets links; fill/type/upload/press/submit target form elements; click takes either.
const KINDS: Record<ActKind, Kinds> = { follow: ["link"], click: ["element", "link"], submit: ["element"], fill: ["element"], type: ["element"], press: ["element"], upload: ["element"] };

export async function resolveSel(sel: Sel, kind: ActKind, trigger = false): Promise<Picked> {
  // upload lists hidden/off-screen file inputs too; a trigger is a plain button picked like a click target
  const snap = await tool("snap", { full: true, ...(kind === "upload" && !trigger && { hidden: true }) }); // fresh ids, valid for the action that follows
  return pickTarget(snap, { name: sel.name!, role: sel.role, nth: sel.nth }, KINDS[trigger ? "click" : kind]);
}

/** Poll fresh snapshots until an element (or link) with this name exists; TIMEOUT otherwise. Uses the matching tiers of the name selectors. */
export async function waitName(sel: { name: string; role?: string }, timeoutMs: number): Promise<{ url: string; picked: Picked | undefined }> {
  const t0 = Date.now();
  for (let last = "";;) {
    const snap: any = await tool("snap", { full: true });
    try { return { url: snap.url, picked: pickTarget(snap, sel, ["element", "link"]) }; }
    catch (e) {
      if (e instanceof CliError && e.code === "AMBIGUOUS_TARGET") return { url: snap.url, picked: undefined }; // several elements carry the name: it exists
      if (!isMissingTarget(e)) throw e;
      last = (e as Error).message;
    }
    if (Date.now() - t0 >= timeoutMs) throw new CliError("TIMEOUT", `Wait timed out after ${Date.now() - t0}ms; ${last}`, "Increase --timeout or run `robber snap --brief` to see the element names.");
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** USAGE for a file that does not exist; a value that cannot be a path was most likely a --var-file substitution. */
export const missingFile = (src: string, label = "File not found"): never => {
  const contents = src.includes("\n") || src.length > 255;
  return usage(`${label}: ${contents ? JSON.stringify(src.slice(0, 60)) + (src.length > 60 ? "…" : "") : src}${contents ? " (looks like file contents; use --var for a path)" : ""}`);
};

export const TEXT_CAP = 1_048_576; // bytes of text accepted from a file or stdin
/** Read text from a file, or stdin when src is "-". Capped at TEXT_CAP bytes. */
export async function readText(src: string): Promise<string> {
  const tooBig = (n: number) => usage(`Text from ${src === "-" ? "stdin" : src} is ${n} bytes; the limit is ${TEXT_CAP} (1 MiB)`);
  if (src === "-") { const s = await Bun.stdin.text(); if (Buffer.byteLength(s) > TEXT_CAP) tooBig(Buffer.byteLength(s)); return s; }
  const path = resolvePath(src);
  let size = 0;
  try { const st = statSync(path); if (!st.isFile()) usage(`Not a regular file: ${src}`); size = st.size; } catch (e: any) { if (e?.code === "USAGE") throw e; missingFile(src); }
  if (size > TEXT_CAP) tooBig(size);
  return readFileSync(path, "utf8");
}

async function textOf(p: ActParams, kind: "fill" | "type") {
  if (p.file !== undefined && p.text !== undefined) usage("Give the text or --file, not both");
  if (p.file === undefined) return p.text ?? usage(`${kind} needs text, --file <path> or - for stdin`);
  const s = await readText(p.file);
  return kind === "type" ? s.replace(/\r?\n$/, "") : s; // one trailing line break of a file is not meant to be typed
}

export async function act(kind: ActKind, p: ActParams): Promise<any> {
  // validate and read inputs first, so bad input never costs a snapshot
  let body: Record<string, unknown>;
  if (kind === "fill") body = { text: await textOf(p, "fill") };
  else if (kind === "type") {
    const text = await textOf(p, "type");
    if (/[\u0000-\u001f\u007f]/.test(text)) usage("type takes printable characters only", "Use `robber press Enter|Tab ...` for control keys");
    body = { text, delay: p.delay ?? 5, synthetic: !!p.synthetic };
  } else if (kind === "press") body = { key: canonKey(p.key!), synthetic: !!p.synthetic };
  else body = {};
  if (kind === "upload" && !p.paths?.length) usage("upload needs at least one file path");
  if (p.name === undefined && !p.id && kind !== "press") usage("Give an element id or --name <text>");

  const id = p.name !== undefined ? (await resolveSel(p, kind, p.trigger)).id : p.id;
  if (kind === "upload" && p.trigger) return rpc("upload", { trigger: id, paths: p.paths!.map((x) => resolvePath(x)), confirm: !!p.confirm, snap: !!p.snap }, live(loadCfg()));
  if (kind === "upload") return rpc("upload", { id, paths: p.paths!.map((x) => resolvePath(x)), debugger: !!p.debugger, confirm: !!p.confirm, snap: !!p.snap }, live(loadCfg()));
  return tool(kind, { ...(id !== undefined && { id }), ...body, ...(["click", "follow", "submit", "press"].includes(kind) && { confirm: !!p.confirm }), snap: !!p.snap });
}
