# 10: `wait`

**What to build:** `robber wait` blocks until a condition holds on the current tab, so agents can drive SPAs reliably.

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] Conditions: `--url <glob>`, `--text <s>`, `--el <id>`, `--net-idle`
- [ ] `--timeout ms` → `TIMEOUT` with what was last observed
- [ ] Returns the matched condition and elapsed time
