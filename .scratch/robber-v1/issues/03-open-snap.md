# 03: `open` + compact `snap`

**What to build:** `robber open <url>` opens the page in the user's Chrome (own `robber` tab group by default, or the active tab with `--tab active`) and returns a compact snapshot; `robber snap` returns the snapshot of the current tab. This is the core recon output every later command builds on.

**Blocked by:** 02b

**Status:** ready-for-agent

- [ ] Snapshot contains: title, url, main text truncated ~2k chars (`--full` lifts truncation), deduped links (text + href), interactive elements, forms (action, method, field ids)
- [ ] Elements: snapshot-scoped id (`e1`…), role, accessible name, type, value, disabled
- [ ] Each element carries a stable locator: role + name → `data-testid`/`id` → CSS path fallback
- [ ] Open shadow DOM and same-origin iframes included; cross-origin iframes, canvas, closed shadow DOM appear as `unsupported` markers
- [ ] Extension keeps id → node map for the latest snapshot
- [ ] Own tab group by default; `--tab active` attaches to user's active tab without moving it
- [ ] Readable text view on TTY
- [ ] Verified live on 3 real sites of different kinds (static, SPA, logged-in)
