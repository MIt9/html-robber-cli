import { CliError } from "./errors";

export type Candidate = {
  id: string;
  kind: "element" | "link";
  role: string;
  name: string;
  type?: string;
  href?: string;
  formId?: string;
  formAction?: string;
  locators?: string[];
  stateText: string;
};

export type FindMatch = {
  id: string;
  kind: "element" | "link";
  role: string;
  name: string;
  type?: string;
  href?: string;
  formId?: string;
  confidence: number;
  locators?: string[];
};

export type FindResult = {
  intent: string;
  laya: boolean;
  confident: boolean;
  found: boolean;
  threshold: number;
  matches: FindMatch[];
  candidates?: FindMatch[]; // weak leads, only when nothing qualified (found: false)
};

const QUESTIONS = JSON.stringify({
  match: {
    type: "score",
    instructions: "How well does this UI element match the user intent?",
    criteria: ["completely unrelated", "weakly related", "partially matches", "strong match", "exact target element"],
  },
});

export function buildCandidates(snap: any, formId?: string): Candidate[] {
  const forms: any[] = Array.isArray(snap?.forms) ? snap.forms : [];
  if (formId) {
    const f = forms.find((x) => x.id === formId);
    if (!f) throw new CliError("NOT_FOUND", `No form ${formId} in the current snapshot.`, "Run `robber snap` to see form ids.");
  }

  const formByField = new Map<string, any>();
  for (const f of forms) for (const fid of f.fields ?? []) formByField.set(fid, f);

  const allowedIds = formId ? new Set<string>(forms.find((x) => x.id === formId)?.fields ?? []) : null;
  const out: Candidate[] = [];

  for (const e of snap?.elements ?? []) {
    if (allowedIds && !allowedIds.has(e.id)) continue;
    const f = formByField.get(e.id);
    const parts = [e.role, e.name ? JSON.stringify(e.name) : "", e.type ?? ""].filter(Boolean);
    out.push({
      id: e.id,
      kind: "element",
      role: e.role ?? "element",
      name: e.name ?? "",
      ...(e.type && { type: e.type }),
      ...(f && { formId: f.id, formAction: f.action }),
      ...(e.locators && { locators: e.locators }),
      stateText: parts.join(" "),
    });
  }

  if (!allowedIds) {
    for (const l of snap?.links ?? []) {
      const parts = ["link", l.text ? JSON.stringify(l.text) : ""].filter(Boolean);
      out.push({
        id: l.id,
        kind: "link",
        role: "link",
        name: l.text ?? "",
        href: l.href,
        ...(l.locators && { locators: l.locators }),
        stateText: parts.join(" "),
      });
    }
  }
  return out;
}

const tokens = (s: string) => (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(Boolean);

export function rankWithText(candidates: Candidate[], intent: string): FindMatch[] {
  const q = intent.trim().toLowerCase();
  const qToks = tokens(intent);
  const scored = candidates.map((c) => {
    const hay = `${c.name} ${c.role} ${c.type ?? ""} ${c.href ?? ""} ${c.formAction ?? ""}`.toLowerCase();
    const nameLow = c.name.toLowerCase();
    let score = 0;
    if (q && nameLow === q) score = 0.98;
    else if (q && nameLow.includes(q)) score = 0.85;
    else if (q && hay.includes(q)) score = 0.72;
    else if (qToks.length) {
      let hits = 0;
      for (const t of qToks) {
        if (nameLow.includes(t)) hits += 1;
        else if (hay.includes(t)) hits += 0.6;
      }
      score = Math.min(0.8, (hits / qToks.length) * 0.75);
    }
    return {
      id: c.id,
      kind: c.kind,
      role: c.role,
      name: c.name,
      ...(c.type && { type: c.type }),
      ...(c.href && { href: c.href }),
      ...(c.formId && { formId: c.formId }),
      confidence: Math.round(score * 1000) / 1000,
      ...(c.locators && { locators: c.locators }),
    };
  });
  return scored.sort((a, b) => b.confidence - a.confidence);
}

// A score alone is not enough: Laya can rate an unrelated link 0.6. The intent must share a word (prefix match, 3+ letters)
// with the candidate's name, role, type or href. ponytail: semantic synonyms ("cart" vs "basket") need the name to share a word.
export function lexicallyRelevant(c: Pick<Candidate, "name" | "role" | "type" | "href">, intent: string): boolean {
  const all = tokens(intent), long = all.filter((t) => t.length >= 3), q = long.length ? long : all;
  const hay = tokens(`${c.name} ${c.role} ${c.type ?? ""} ${c.href ?? ""}`).filter((t) => t.length >= 3 || q.includes(t));
  return q.some((a) => hay.some((b) => a.startsWith(b) || b.startsWith(a)));
}

let lastDaemonFailAt = 0;
const DAEMON_COOLDOWN_MS = 60_000;

async function spawnTimed(args: string[], timeoutMs: number, stdinText?: string): Promise<{ code: number; out: string } | null> {
  try {
    const p = Bun.spawn(args, {
      ...(stdinText !== undefined && { stdin: new Blob([stdinText]) }),
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false;
    const t = setTimeout(() => { timedOut = true; try { p.kill(); } catch { /* gone */ } }, timeoutMs);
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    clearTimeout(t);
    return timedOut ? null : { code, out };
  } catch {
    return null;
  }
}

async function ensureLayaDaemon(router: boolean): Promise<boolean> {
  const statusArgs = ["laya-cli", "serve", "status", ...(router ? ["--router"] : [])];
  const st0 = await spawnTimed(statusArgs, 3_000);
  if (st0?.code === 0) return true;
  if (Date.now() - lastDaemonFailAt < DAEMON_COOLDOWN_MS) return false;

  // Start the resident daemon; Router load takes ~15-25s on first start.
  try {
    const child = Bun.spawn(["laya-cli", "serve", ...(router ? ["--router"] : []), "--idle-timeout", "1800"], { stdout: "ignore", stderr: "ignore" });
    child.unref();
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const st = await spawnTimed(statusArgs, 3_000);
      if (st?.code === 0) return true;
    }
  } catch { /* fall through */ }
  lastDaemonFailAt = Date.now();
  return false;
}

export function parseLayaScores(out: string, expectedCount: number): number[] | null {
  const lines = out.trim().split("\n").filter(Boolean);
  if (lines.length !== expectedCount) return null;
  const scores: number[] = [];
  for (const line of lines) {
    const obj = JSON.parse(line);
    if (obj.error) return null;
    const raw = obj.match_score !== undefined ? Number(obj.match_score) / 4 : Number(obj.match ?? obj.match_p ?? obj.answers?.match?.value ?? 0);
    scores.push(Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0);
  }
  return scores;
}

export async function scoreWithLayaCli(candidates: Candidate[], intent: string, opts: { router: boolean }): Promise<number[] | null> {
  if (process.env.ROBBER_LAYA_DISABLE === "1" || !candidates.length) return null;
  const up = await ensureLayaDaemon(opts.router);
  if (!up) return null;

  const jsonl = candidates.map((c) => JSON.stringify({ state: `Intent: ${intent} | Candidate: ${c.stateText}` })).join("\n");
  const args = [
    "laya-cli", "predict",
    "--input", "-",
    "--state-field", "state",
    "--questions-inline", QUESTIONS,
    ...(opts.router ? ["--router"] : []),
    "--format", "jsonl",
    "--flatten",
  ];
  const res = await spawnTimed(args, 30_000, jsonl);
  if (!res || res.code !== 0) return null;
  try {
    return parseLayaScores(res.out, candidates.length);
  } catch {
    return null;
  }
}

export async function findElements(
  snap: any,
  intent: string,
  opts: {
    top?: number;
    formId?: string;
    threshold?: number;
    router?: boolean;
    ranking?: boolean; // form fill: keep the ranked list even when nothing qualifies (it applies its own threshold)
    scoreWithLaya?: (candidates: Candidate[], intent: string) => Promise<number[] | null>;
  } = {},
): Promise<FindResult> {
  const top = opts.top ?? 3;
  const threshold = opts.threshold ?? 0.55;
  const candidates = buildCandidates(snap, opts.formId);
  if (!candidates.length) {
    return { intent, laya: false, confident: false, found: false, threshold, matches: [] };
  }

  const textRanked = rankWithText(candidates, intent);
  const textScoreOf = new Map(textRanked.map((m) => [m.id, m.confidence]));

  // Pre-filter to at most 30 candidates for Laya latency on link-heavy pages.
  const pool = opts.scoreWithLaya || candidates.length <= 30
    ? candidates
    : (() => {
        const picked = new Set<string>(textRanked.slice(0, 20).map((m) => m.id));
        for (const c of candidates) if (c.kind === "element" && picked.size < 30) picked.add(c.id);
        return candidates.filter((c) => picked.has(c.id));
      })();

  const scorer = opts.scoreWithLaya ?? ((c, q) => scoreWithLayaCli(c, q, { router: opts.router ?? true }));
  const scores = await scorer(pool, intent).catch(() => null);

  let ranked: FindMatch[];
  let usedLaya = false;
  if (Array.isArray(scores) && scores.length === pool.length) {
    usedLaya = true;
    const layaScoreOf = new Map(pool.map((c, i) => [c.id, scores[i] ?? 0]));
    ranked = candidates
      .map((c) => {
        const ls = layaScoreOf.get(c.id);
        const ts = textScoreOf.get(c.id) ?? 0;
        const mixed = ls !== undefined ? (opts.scoreWithLaya ? ls : ls * 0.65 + ts * 0.35) : ts * 0.35;
        // Exact or substring name matches remain confident even when Laya scores conservatively.
        const conf = !opts.scoreWithLaya && ts >= 0.85 ? Math.max(mixed, ts) : mixed;
        return {
          id: c.id,
          kind: c.kind,
          role: c.role,
          name: c.name,
          ...(c.type && { type: c.type }),
          ...(c.href && { href: c.href }),
          ...(c.formId && { formId: c.formId }),
          confidence: Math.round(conf * 1000) / 1000,
          ...(c.locators && { locators: c.locators }),
        };
      })
      .sort((a, b) => b.confidence - a.confidence);
  } else {
    ranked = textRanked;
  }

  const byId = new Map(candidates.map((c) => [c.id, c]));
  const good = ranked.filter((m) => m.confidence >= threshold && lexicallyRelevant(byId.get(m.id)!, intent));
  if (opts.ranking) return { intent, laya: usedLaya, confident: good.length > 0, found: good.length > 0, threshold, matches: ranked.slice(0, good.length ? top : 10) };
  return good.length
    ? { intent, laya: usedLaya, confident: true, found: true, threshold, matches: [...good, ...ranked.filter((m) => !good.includes(m))].slice(0, top) } // qualifying matches first
    : { intent, laya: usedLaya, confident: false, found: false, threshold, matches: [], candidates: ranked.slice(0, 5) };
}
