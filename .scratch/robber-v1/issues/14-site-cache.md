# 14: Site cache `site show|clear`

**What to build:** Every visit enriches a per-host site map on disk, so a repeat visit costs almost nothing. `robber site show <host>` returns it; `site clear` removes it.

**Blocked by:** 03, 11, 13

**Status:** ready-for-agent

- [ ] Per-host file under state dir: pages (url, title), forms, element locators, embedded data keys, endpoints
- [ ] Updated from `open`/`snap`/`net` results; deduped
- [ ] Passes through redaction; no secret values on disk
- [ ] `site clear <host>` deletes the file
