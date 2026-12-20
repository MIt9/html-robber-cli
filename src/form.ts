import { CliError } from "./errors";
import { findElements, type Candidate } from "./find";

const SKIP_ROLES = new Set(["button"]);
const SKIP_TYPES = new Set(["submit", "reset", "button", "image", "file", "hidden"]);
const SECRET_FIELD = /(^|[^a-z])(pass(word|phrase|wd|code)?|pwd|pin|otp|ssn|cvv|cvc|csc|cc[-_]?|card[-_]?|credit[-_]?card|secret|token|api[-_]?key|auth|session|csrf|xsrf|pan|one[-_]?time[-_]?code)([^a-z]|$)|creditcard|apikey/i;

export type PlannedField = {
  key: string;
  id: string;
  role: string;
  name: string;
  confidence: number;
  value: string | boolean;
  rawValue: string | boolean;
};

export type LowConfidenceEntry = {
  key: string;
  id: string;
  role: string;
  name: string;
  confidence: number;
};

export type FormFillPlan = {
  preview: true;
  formId: string;
  laya: boolean;
  threshold: number;
  plan: PlannedField[];
  lowConfidence: LowConfidenceEntry[];
  unmatched: string[];
  hint: string;
};

export async function planFormFill(
  snap: any,
  formId: string,
  data: Record<string, unknown>,
  opts: {
    threshold?: number;
    router?: boolean;
    scoreWithLaya?: (candidates: Candidate[], intent: string) => Promise<number[] | null>;
  } = {},
): Promise<FormFillPlan> {
  const forms: any[] = Array.isArray(snap?.forms) ? snap.forms : [];
  const form = forms.find((f) => f.id === formId);
  if (!form) throw new CliError("NOT_FOUND", `No form ${formId} in the current snapshot.`, "Run `robber snap` to see form ids.");

  const threshold = opts.threshold ?? 0.55;
  const formFieldIds = new Set<string>(form.fields ?? []);
  const formEls = (snap?.elements ?? []).filter(
    (e: any) => formFieldIds.has(e.id) && !SKIP_ROLES.has(e.role) && !SKIP_TYPES.has((e.type ?? "").toLowerCase()),
  );
  const subSnap = { ...snap, elements: formEls, links: [], forms: [form] };

  const used = new Set<string>();
  const plan: PlannedField[] = [];
  const lowConfidence: LowConfidenceEntry[] = [];
  const unmatched: string[] = [];
  let usedLaya = false;

  for (const [key, raw] of Object.entries(data)) {
    const val: string | boolean = typeof raw === "boolean" ? raw : String(raw ?? "");

    const res = await findElements(subSnap, key, {
      top: formEls.length || 1,
      formId,
      ranking: true,
      threshold,
      router: opts.router,
      scoreWithLaya: opts.scoreWithLaya,
    });
    if (res.laya) usedLaya = true;

    let bestUnused = res.matches.find((m) => !used.has(m.id));
    // If no field matched the key well, check if the string value matches an unused radio option label when no non-radio field scored higher.
    if (typeof val === "string" && (!bestUnused || bestUnused.confidence < threshold || bestUnused.role === "radio")) {
      const radioHit = formEls.find(
        (e: any) => !used.has(e.id) && e.role === "radio" && e.name?.trim().toLowerCase() === val.trim().toLowerCase(),
      );
      if (radioHit && (!bestUnused || bestUnused.role === "radio" || bestUnused.confidence < threshold)) {
        used.add(radioHit.id);
        plan.push({ key, id: radioHit.id, role: radioHit.role, name: radioHit.name, confidence: 0.9, value: true, rawValue: true });
        continue;
      }
    }

    if (!bestUnused || bestUnused.confidence === 0) {
      unmatched.push(key);
      continue;
    }
    if (bestUnused.confidence < threshold) {
      lowConfidence.push({ key, id: bestUnused.id, role: bestUnused.role, name: bestUnused.name, confidence: bestUnused.confidence });
      continue;
    }

    used.add(bestUnused.id);
    const snapEl = formEls.find((e: any) => e.id === bestUnused.id);
    const isSecret = bestUnused.type === "password" || snapEl?.value === "***" || SECRET_FIELD.test(`${key} ${bestUnused.name}`);
    plan.push({
      key,
      id: bestUnused.id,
      role: bestUnused.role,
      name: bestUnused.name,
      confidence: bestUnused.confidence,
      value: isSecret ? "***" : val,
      rawValue: val,
    });
  }

  return {
    preview: true,
    formId,
    laya: usedLaya,
    threshold,
    plan,
    lowConfidence,
    unmatched,
    hint: "Re-run with --confirm to fill these fields.",
  };
}
