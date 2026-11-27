# 03: `open` + compact `snap`

**What to build:** `robber open <url>` opens the page in the user's Chrome (own `robber` tab group by default, or the active tab with `--tab active`) and returns a compact snapshot; `robber snap` returns the snapshot of the current tab. This is the core recon output every later command builds on.

**Blocked by:** 02b

**Status:** implemented (commit "feat: open + compact snap (ticket 03)") — awaiting review + live check

- [ ] Snapshot contains: title, url, main text truncated ~2k chars (`--full` lifts truncation), deduped links (text + href), interactive elements, forms (action, method, field ids)
- [ ] Elements: snapshot-scoped id (`e1`…), role, accessible name, type, value, disabled
- [ ] Each element carries a stable locator: role + name → `data-testid`/`id` → CSS path fallback
- [ ] Open shadow DOM and same-origin iframes included; cross-origin iframes, canvas, closed shadow DOM appear as `unsupported` markers
- [ ] Extension keeps id → node map for the latest snapshot
- [ ] Own tab group by default; `--tab active` attaches to user's active tab without moving it
- [ ] `snap` targets robber's current tab (last opened/attached); clear error with hint if it was closed
- [ ] Values of password fields and hidden inputs are never returned (shown as `"***"` / presence only); `open`/`snap` are read-only jobs in the 02b queue
- [ ] Readable text view on TTY
- [ ] Verified live on 3 real sites of different kinds (static, SPA, logged-in)

### Carried over from 02/02b live check
- [ ] Fast reconnect: while the worker is alive the extension retries after ~1s, 2s, 5s (then backoff); `chrome.alarms` stays as fallback. After `service stop/start` commands work within a few seconds, not ~40s
- [ ] Commands needing the extension wait up to ~10s for it to (re)connect and authenticate before failing with `NOT_CONNECTED`
- [ ] `robber --version` (and `version` in `--help --json`)
- [ ] When the extension folder is missing, `doctor`, `service status` and top-level help say explicitly: run `robber extension install`
