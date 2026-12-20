import { CliError, usage } from "./errors";
import { buildCandidates, rankWithText, type Candidate } from "./find";

// Name selector: `--name <text> [--role <role>] [--nth <N>]` resolved against a fresh snapshot instead of an id.
export type Sel = { id?: string; name?: string; role?: string; nth?: number };
export type Picked = { id: string; role: string; name: string };
export type Kinds = ("element" | "link")[];

const norm = (s: string) => s.trim().replace(/\s+/g, " ");
const brief = (c: { id: string; role: string; name: string }): Picked => ({ id: c.id, role: c.role, name: norm(c.name).slice(0, 80) });
const list = (cs: Picked[]) => cs.map((c) => `${c.id} ${c.role} ${JSON.stringify(c.name)}`).join("; ");

// Tiers, first non-empty wins: exact name, case-insensitive name, case-insensitive prefix, case-insensitive substring.
export function pickTarget(snap: any, sel: { name: string; role?: string; nth?: number }, kinds: Kinds): Picked {
  const q = norm(sel.name), ql = q.toLowerCase(), role = sel.role?.trim().toLowerCase();
  if (!q) usage("--name must not be empty");
  const pool = buildCandidates(snap).filter((c) => kinds.includes(c.kind) && norm(c.name) && (!role || c.role.toLowerCase() === role));
  const tiers: ((n: string) => boolean)[] = [(n) => n === q, (n) => n.toLowerCase() === ql, (n) => n.toLowerCase().startsWith(ql), (n) => n.toLowerCase().includes(ql)];
  for (const t of tiers) {
    const hit: Candidate[] = pool.filter((c) => t(norm(c.name)));
    if (!hit.length) continue;
    const found = hit.map(brief);
    if (sel.nth !== undefined) {
      if (sel.nth > found.length) throw notFound(`--nth ${sel.nth}: only ${found.length} element(s) match ${JSON.stringify(q)}`, found);
      return found[sel.nth - 1]!;
    }
    if (found.length > 1) throw new CliError("AMBIGUOUS_TARGET", `${found.length} elements match ${JSON.stringify(q)}: ${list(found)}`, "Narrow it with --role <role>, a longer --name, or pick one with --nth <N> (1 = first in the list above).", { candidates: found });
    return found[0]!;
  }
  // nearest by the same text ranking `find` uses; when that finds nothing (typos), by edit distance
  const left = buildCandidates(snap).filter((c) => kinds.includes(c.kind) && norm(c.name) && (!role || c.role.toLowerCase() === role));
  let near = rankWithText(left, q).filter((m) => m.confidence > 0).slice(0, 5).map(brief);
  if (!near.length) near = typoMatches(left, ql).map(brief);
  throw notFound(`No element named ${JSON.stringify(q)}${role ? ` with role ${role}` : ""} in the current snapshot${near.length ? `. Nearest: ${list(near)}` : ""}`, near);
}

const lev = (a: string, b: string) => {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length]!;
};
// Names within edit distance max(2, 30% of the query) of the query or of the same-length start of the name, or sharing a 3+ char prefix; best first.
function typoMatches(pool: Candidate[], ql: string): Candidate[] {
  const max = Math.min(Math.max(2, Math.floor(ql.length * 0.3)), ql.length - 1);
  return pool.map((c) => {
    const n = norm(c.name).toLowerCase().slice(0, 200);
    let p = 0; while (p < n.length && p < ql.length && n[p] === ql[p]) p++;
    return { c, p, d: Math.min(lev(ql, n), lev(ql, n.slice(0, ql.length))) };
  }).filter((x) => x.d <= max || x.p >= 3).sort((a, b) => a.d - b.d || b.p - a.p).slice(0, 5).map((x) => x.c);
}

const notFound = (msg: string, candidates: Picked[]) =>
  new CliError("NOT_FOUND", msg, "Run `robber snap --brief` to see element names.", { selector: true, candidates });

/** True for the NOT_FOUND raised by a name selector (what `optional` run steps skip on). */
export const isMissingTarget = (e: unknown) => e instanceof CliError && e.code === "NOT_FOUND" && e.extra.selector === true;
