# 08: `form fill`

**What to build:** `robber form fill <formId> --data '<json>'` maps data keys to form fields by meaning. Without `--confirm` it shows the mapping plan; with it, it fills the form (no submit).

**Blocked by:** 05, 07

**Status:** ready-for-agent

- [ ] Keys matched to fields via Laya using label/name/placeholder
- [ ] Without `--confirm`: plan (key → field id, confidence) + unmatched keys; nothing typed
- [ ] With `--confirm`: fills input, textarea, native select, checkbox, radio; returns diff
- [ ] Low-confidence matches listed separately, not filled
- [ ] Verified live on a real multi-field form
