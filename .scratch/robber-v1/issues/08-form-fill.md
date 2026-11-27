# 08: `form fill`

**What to build:** `robber form fill <formId> --data '<json>'` maps data keys to form fields by meaning. Without `--confirm` it shows the mapping plan; with it, it fills the form (no submit).

**Blocked by:** 05, 07

**Status:** verified live 2026-11-27

- [x] Keys matched to fields via Laya using label/name/placeholder
- [x] Without `--confirm`: plan (key → field id, confidence) + unmatched keys; nothing typed
- [x] With `--confirm`: fills input, textarea, native select, checkbox, radio; returns diff
- [x] Low-confidence matches listed separately, not filled
- [x] Verified live on a real multi-field form
