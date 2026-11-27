# 14: Site cache `site show|clear`

**What to build:** Every visit enriches a per-host site map on disk, so a repeat visit costs almost nothing. `robber site show <host>` returns it; `site clear` removes it.

**Blocked by:** 03, 11, 13

**Status:** implemented (tests pass with fake extension; no live verification claimed)

- [x] Per-host file under state dir: pages (url, title), forms, element locators, embedded data keys, endpoints
- [x] Updated from `open`/`snap`/`net` results; deduped
- [x] Passes through redaction; no secret values on disk
- [x] `site clear <host>` deletes the file

Cache files are mode `0600` in a mode `0700` directory. Page field names, locator metadata, and endpoint summaries are kept; form values, embedded payloads, and response bodies are not cached. A page snapshot or network summary that cannot be safely normalized is skipped; cache I/O errors are logged without changing the live command result.
