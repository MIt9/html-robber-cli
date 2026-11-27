# 10: `wait`

**What to build:** `robber wait` blocks until a condition holds on the current tab, so agents can drive SPAs reliably.

**Blocked by:** 03

**Status:** verified live 2026-11-27 (URL, text, network idle and timeout); in-flight requests covered by automated test

- [x] Conditions: `--url <glob>`, `--text <s>`, `--el <id>`, `--net-idle`
- [x] `--timeout ms` → `TIMEOUT` with what was last observed
- [x] Returns the matched condition and elapsed time
