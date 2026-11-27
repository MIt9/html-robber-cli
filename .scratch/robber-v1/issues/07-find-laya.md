# 07: `find` via Laya

**What to build:** `robber find "<intent>"` returns the top elements matching the intent with confidence, picked locally by Laya from snapshot candidates. Low confidence returns a short candidate list instead of a guess.

**Blocked by:** 03

**Status:** verified live 2026-11-27

- [x] Service starts/reuses the `laya-cli serve` daemon; flags come from config (`laya.router`)
- [x] Candidates built from snapshot: role, name, type, nearby label, form context
- [x] Returns top-3 (`--top N`) with confidence and `confident` flag; below `laya.threshold` → top-10, `confident: false`, no action
- [x] `--form <id>` limits candidates to one form
- [x] Laya unavailable → text-match ranking, `laya: false`; `LAYA_UNAVAILABLE` only if nothing can be returned
- [x] Measured: `--router` speed and quality on 1–2 Ukrainian pages; defaults for `laya.router` and `laya.threshold` chosen from 3–4 real sites and recorded in SPEC
