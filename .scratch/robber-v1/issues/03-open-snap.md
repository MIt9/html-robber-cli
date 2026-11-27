# 03: `open` + compact `snap`

**What to build:** `robber open <url>` opens the page in the user's Chrome (own `robber` tab group by default, or the active tab with `--tab active`) and returns a compact snapshot; `robber snap` returns the snapshot of the current tab. This is the core recon output every later command builds on.

**Blocked by:** 02b

**Status:** verified live 2026-11-27

- [x] Snapshot contains: title, url, main text truncated ~2k chars (`--full` lifts truncation), deduped links (text + href), interactive elements, forms (action, method, field ids)
- [x] Elements: snapshot-scoped id (`e1`…), role, accessible name, type, value, disabled
- [x] Each element carries a stable locator: role + name → `data-testid`/`id` → CSS path fallback
- [x] Open shadow DOM and same-origin iframes included; cross-origin iframes, canvas, closed shadow DOM appear as `unsupported` markers
- [x] Extension keeps id → node map for the latest snapshot
- [x] Own tab group by default; `--tab active` attaches to user's active tab without moving it
- [x] `snap` targets robber's current tab (last opened/attached); clear error with hint if it was closed
- [x] Values of password fields and hidden inputs are never returned (shown as `"***"` / presence only); `open`/`snap` are read-only jobs in the 02b queue
- [x] Readable text view on TTY
- [x] Verified live on 3 real sites of different kinds (static, SPA, logged-in)

### Carried over from 02/02b live check
- [x] Fast reconnect: while the worker is alive the extension retries after ~1s, 2s, 5s (then backoff); `chrome.alarms` stays as fallback. After `service stop/start` commands work within a few seconds, not ~40s
- [x] Commands needing the extension wait up to ~10s for it to (re)connect and authenticate before failing with `NOT_CONNECTED`
- [x] `robber --version` (and `version` in `--help --json`)
- [x] When the extension folder is missing, `doctor`, `service status` and top-level help say explicitly: run `robber extension install`
