# robber — commands

Status: `planned` → `implemented` (tests pass, fake extension) → `verified` (worked live on a real site).
Side effect: `none` / `nav` (navigates, no remote state change) / `confirm` (preview unless `--confirm`
when rules flag a side effect).

Global flags: `--json`, `--text`, `--version`, `--snap` (actions: full snapshot instead of diff).

Name selectors: `click`, `follow`, `submit`, `fill`, `type`, `press` and `upload` accept `--name <text>` (+ `--role <role>`, `--nth <N>`) in place of an id. The command takes a fresh snapshot, picks the element (exact name, then case-insensitive equal, then case-insensitive prefix, then substring; first non-empty tier wins) and acts on it, so ids never go stale. Several matches without `--nth` fail with `AMBIGUOUS_TARGET` (candidates with id, role, name); no match fails with `NOT_FOUND` and the nearest names (text ranking first; when that finds nothing, up to 5 names within edit distance max(2, 30% of the length) or sharing a 3+ character prefix, so a typo such as `Publishh` still lists `Publish` in `candidates` and in the message). `--nth` counts from 1 in snapshot order. `follow` matches links only; `click` matches elements and links; the others match elements.

Hidden file inputs: sites such as chatgpt.com keep their `<input type=file>` hidden (`display:none`, off-screen, in a shadow root) or create it only after a button click, so a plain snapshot never lists it. `snap --hidden` (also on `open`) adds them as `{role:"file input", type:"file", files, hidden?:true (not rendered), offscreen?:true (outside the viewport or zero-sized), accept?, multiple?}`; an unlabelled one is named `file input` (use `--nth`, or `accept` to tell them apart); `--brief --hidden` shows `hidden`/`offscreen`/`accept`/`multiple` too. `upload <id>` and `upload --name "file input"` then work on them directly (`--name` snapshots with `--hidden` itself). Open shadow roots are searched; closed shadow roots and cross-origin iframes are not. Later snapshots of the tab keep listing them while ids from a `--hidden` snapshot are in use.

`upload --trigger "<button name>" <path...>` is for inputs that only exist after a click: without `--confirm` it only previews (nothing is clicked). With `--confirm` robber sends the button a pointer click sequence (it refuses links and blocks the form submit a default-type button would cause), swallows `input.click()`/`showPicker()` of file inputs in the page so no native file dialog opens, takes the input the page tried to open (else one that appeared, else the only file input on the page), sets the files with `DataTransfer`, fires `input`/`change`, and presses Escape to close any menu. No debugger banner; never submits or sends. If no input shows up within ~3 s the command fails with `NOT_FOUND` (when several inputs exist, run `snap --hidden` and upload by id; if the app needs a menu item clicked first, click it with a separate step before `upload <id>`).

Redaction: secrets, cookies, query values, numeric user ids in paths and cPanel `cpsess...` sessions are masked; `net show --raw` is transient and never stored.

## Recon

| Command | Args / flags | Result | Side effect | Phase | Status |
|---|---|---|---|---|---|
| `open <url>` | `--tab active`, `--focus` (raise the tab after load), `--full`, `--only`/`--match`, `--text-out <file>` (with `--only text`: page text to a markdown file, stdout gets `{title,url,textLength,path}`), `--text-from <N>` / `--text-limit <N>` (read the text in windows: `{text,textFrom,textEnd,nextTextFrom?}`), `--brief` (title, url, forms with field names, `{id,role,name,type?}` elements; overlays omitted) with `--grep <regex>` and `--overlays`, `--hidden` (also list hidden/off-screen/shadow-DOM `input[type=file]`, see below) (`--wait-net-idle`: planned, see `wait`) | compact snapshot; http(s) only, bare host gets https://; active attaches without navigating and ignores the URL | nav | v1 | verified |
| `snap` | `--full` (no truncation), `--only`/`--match`, `--text-from`/`--text-limit`, `--brief`/`--grep`/`--overlays`/`--hidden` (as `open`); a truncated snapshot carries `nextTextFrom`; windows are lossless (offsets are UTF-16 units and a window never cuts a surrogate pair, so consecutive pages concatenate to the whole text); elements/links inside fixed-position overlays or dialogs carry `overlay:true` | compact snapshot of robber's current tab, including embedded data block names and byte sizes; `NO_TAB` if closed | none | v1 | verified |
| `find "<intent>"` | `--top N` (default 3), `--form <id>` | top-N elements + confidence, `found`/`confident` flags; a match must clear the threshold and share a word with the intent, otherwise `found:false`, `matches:[]` and weak `candidates` for inspection | none | v1 | implemented |
| `data [<name>]` | `--max-bytes N` (default 65536) | list of embedded data blocks, or named block JSON with safe truncation | none | v1 | verified |
| `wait` | `--url <glob>` / `--text <s>` / `--el <id>` / `--net-idle` / `--name <text>` (+ `--role <role>`), `--timeout ms` | matched conditions or `TIMEOUT`; `--name` waits until an element or link with that accessible name exists in a fresh snapshot (same matching tiers as the name selectors; sees aria-labels that `--text` cannot), polled by the CLI after the other conditions hold, within the same timeout; its `TIMEOUT` lists the nearest names | none | v1 | implemented |
| `shot` | `--out <path>` | `{path, bytes, width, height}`: PNG of robber's current tab written with mode 600 (default `<state dir>/shots/shot-<time>.png`); no image data in the JSON. The extension captures robber's tab with `chrome.debugger` (`Page.captureScreenshot`): it works on a background tab, needs no new permission, and Chrome shows its debugging banner during the capture; `CANNOT_ACCESS` if the debugger cannot attach | local (file) | v1 | implemented |
| `focus` | none | `{focused:true, tabId, url}`: makes robber's tab the active one in its window and focuses the window (for sites that render only while visible, e.g. web.telegram.org); `NO_TAB` if closed. `open --focus` does the same after load. WARNING: explicit focus brings Chrome to the front over other apps; for web.telegram.org `open` automatically only activates the tab (no window focus) | local | v1 | implemented |
| `site show <host>` | | cached site map: pages, forms, endpoints, embedded keys, locators (redacted metadata) | none | v1 | implemented |
| `site clear <host>` | | removes cache file | none (local) | v1 | implemented |

## Actions

| Command | Args / flags | Result | Side effect | Phase | Status |
|---|---|---|---|---|---|
| `follow <id>` | `--name`/`--role`/`--nth`, `--confirm`, `--snap` | diff (new url + changes), or preview if flagged | nav | v1 | implemented |
| `click <id>` | `--name`/`--role`/`--nth`, `--confirm`, `--snap` | diff, or preview if flagged | confirm | v1 | implemented |
| `fill <id> <text>` | `--name`/`--role`/`--nth`, `--file <path>`, `--snap`; text `-` or `--file -` reads stdin; file/stdin text is capped at 1 MiB (`USAGE` above that), a literal text of just `-` therefore means stdin | diff (value, validation messages) | none (no submit) | v1 | implemented |
| `press <key> [<id>]` | `--name`/`--role`/`--nth` (instead of the id), `--confirm`, `--snap`, `--synthetic` | diff plus `input:"trusted"\|"synthetic"`; key = Enter, Tab, Escape, Backspace, Delete, ArrowUp/Down/Left/Right, Home, End, Space or one printable character (e.g. `,`); with an id it focuses that element first, otherwise it presses on the focused one; trusted `chrome.debugger` key events (falls back to synthetic DOM events when the debugger cannot attach); Enter/Space that would submit a non-GET form or activate a flagged button/link previews unless `--confirm` | confirm | v1 | implemented |
| `type <id> <text>` | `--name`/`--role`/`--nth`, `--file <path>` (or text `-` for stdin; 1 MiB cap; one trailing line break of a file is dropped), `--delay <ms>` (default 5), `--snap`, `--synthetic` | diff plus `input`; types the text at the caret key by key (a `,` is a real comma keystroke), unlike `fill` which sets the value; no newlines or control characters (use `press`) | none (no Enter) | v1 | implemented |
| `form fill <formId>` | `--data '<json>'`, `--confirm`, `--snap` | without confirm: mapping plan + unmatched keys; with: diff | confirm | v1 | implemented |
| `upload <id> <path...>` | `--name`/`--role`/`--nth` (then every argument is a path), `--trigger <button name>` (every argument is a path; `--role`/`--nth` pick the button), `--debugger`, `--confirm`, `--snap` | diff (files attached); with `--trigger` also `fileInput:{how,files,accept?,multiple?}` | confirm | v1 | implemented |
| `submit <id>` | `--name`/`--role`/`--nth`, `--confirm`, `--snap` | preview, or diff incl. triggered requests | confirm | v1 | implemented |
| `run <recipe>` | `--var key=value` (repeatable), `--var-file key=path` (repeatable; `-` = stdin; 1 MiB cap), `--confirm`, `--dry-run`, `--keep-going` | per-step summary `{ok, total, completed, skipped, steps:[{index,do,status,target?,...}]}`; stops before the first `"outward": true` step or rule-flagged step without `--confirm` with `{stoppedBefore, remaining, preview}` (exit 0); a step with `"approved": true` (upload steps only, never together with `outward`) is pre-approved by the recipe author and runs without `--confirm`, `--dry-run` lists such steps in `approved` (and outward ones in `outward`) for review; recipe `wait` steps take `name`/`role`; `--var-file` substitutes the file's contents, not its path (use `--var` for a `file`/`path` value); a failing step ends the run with its own error code plus `{step, steps}`; `--dry-run` prints the substituted plan and never touches the browser; see README "Recipes" | confirm | v1 | implemented |

## Network

| Command | Args / flags | Result | Side effect | Phase | Status |
|---|---|---|---|---|---|
| `net record start` | `--filter xhr,fetch,doc` | recording id (debugger attached only while recording) | local | v1 | implemented |
| `net record stop [<id>]` | | recording id, request count; debugger detached | local | v1 | implemented |
| `net show [<id>]` | `--summary`, `--raw` | redacted requests, or endpoint facts (params, statuses, GraphQL operation, redacted sample); session ids/user ids masked; text view is readable; `--raw` is transient and never stored | none | v1 | implemented |

## Site cache

| Command | Args / flags | Result | Side effect | Phase | Status |
|---|---|---|---|---|---|
| `site show <host>` | | cached pages, forms, locators, embedded keys and endpoints (redacted metadata; no page values) | none | v1 | implemented |
| `site clear <host>` | | `{host, cleared}` | local | v1 | implemented |

## Lifecycle (per skill)

| Command | Result | Phase | Status |
|---|---|---|---|
| `service start\|stop\|status` | `start --wait <ms>` (default 8000, `ROBBER_START_WAIT_MS`): after a fresh start waits for an already paired extension to connect and adds `waitedMs`; service state, versions | v1 | implemented |
| `service run` | foreground service (hidden; used by `start`) | v1 | implemented |
| `service resume` | clears HALT | v1 | implemented |
| `config get\|set\|unset [key]` | `port` now; `laya.threshold`, `laya.router` with `find` | v1 | implemented |
| `doctor` | checks + `fix` per failure; exit 1 on failure | v1 | implemented |
| `update [--check]` | `ROBBER_UPDATE_MANIFEST_URL` points to publisher HTTPS `latest.json` | current/latest version; verified platform archive update for compiled installs | local | v1 | implemented |
| `extension install\|path\|reload` | unpacked extension location; `install` copies files and asks the connected extension to reload itself (manual load steps as fallback); `reload` asks the connected extension to reload | v1 | implemented |
| `extension pair\|unpair` | one-time pairing code (10 min, single use) to paste into the popup / revoke the secret | v1 | implemented |
| `extension ping` | `{version, tabs}` through the queue (`--timeout ms`) | v1 | implemented |
| `queue list\|show\|cancel` | jobs (`--state`), one job, cancel a queued job | v1 | implemented |

## Generic recon (profile-driven)

| Command | Args / flags | Result | Side effect | Phase | Status |
|---|---|---|---|---|---|
| `session tabs` | `--profile` | tabs with host, title and session-masked urls | none | v1 | implemented |
| `session select <id>` | `--profile`, `--expect-page`, `--expect-text` | pin a verified tab for later commands | none | v1 | implemented |
| `session check` | `--profile`, `--timeout` | session probe state, status, reason and remediation | none | v1 | implemented |
| `inventory` | `--profile`, `--category`, `--top` | profile-allowed tools/categories from the pinned page | none | v1 | implemented |
| `table show <id>` | `--profile` | structured rows, headers, pagination and completeness flags | none | v1 | implemented |
| `form inspect <id>` | `--profile` | form structure, hidden field names and validation; no values | none | v1 | implemented |
| `verify` | `--contains`, `--absent-text`, `--url`, `--el`, `--profile` | assertion results against the pinned page | none | v1 | implemented |
| `doctor live <url>` | `--profile`, `--out` | redacted live recon evidence with capability liveVerified counts | nav (file when `--out`) | v1 | implemented |
| `capabilities` | `--profile`, `--host` | profile capabilities with observed-endpoint evidence | none | v1 | implemented |
| `download list` | `--profile` | browser download metadata; urls masked, no file contents | none | v1 | implemented |
| `download hash <path>` | | sha256 and byte count for a local artifact (max 100 MB) | none | v1 | implemented |

## Trace (v2)

| Command | Args / flags | Result | Side effect | Phase | Status |
|---|---|---|---|---|---|
| `trace export` | `--host`, `--out` | redacted scenario from queue jobs and cached site map | local (file) | v2 | implemented |

## Kit (build your own CLI)

| Command | Args / flags | Result | Side effect | Phase | Status |
|---|---|---|---|---|---|
| `kit init <name>` | `--dir <path>`, `--profile <path>`, `--force` | scaffolded project: profile, CLI skeleton, extension stub, docs, CI | local | v1 | implemented |
| `kit profile validate <path>` | | normalized profile; `USAGE` when invalid | none | v1 | implemented |
| `kit mask <url>` | `--profile <path>` | URL masked with profile session pattern and sensitive keys | none | v1 | implemented |
| `kit docs <dir>` | `--profile`, `--force` | regenerate docs and CI from project metadata | local | v1 | implemented |
| `kit doctor <dir>` | | project file/profile/kit-entry checks | none | v1 | implemented |
| `kit package <dir>` | `--out` | `.tar.gz` archive for HTTPS publishing | local | v1 | implemented |

## Later

| Command | Phase |
|---|---|
| `trace start\|stop\|export` | v2 |
| `scroll` | when a real site needs it |
| download capture in action results | later |
| `--backend agent-browser` (sessionless pages) | later |
| `snap --rank` (Laya element classification) | later |

## Error codes

| Code | Exit | Meaning |
|---|---|---|
| `USAGE` | 2 | bad args / conflicting flags |
| `HALT` | 3 | login wall / captcha / checkpoint; `service resume` required |
| `NOT_CONNECTED` | 4 | extension not connected, not paired or failed authentication |
| `STALE_REF` | 5 | element id from an old snapshot; run `snap` |
| `SERVICE_UNAVAILABLE`, `UNAUTHORIZED`, `SERVICE_STOPPED` | 6 | service not running / token rejected / stopped while the job waited |
| `PORT_IN_USE` | 8 | port owned by another process (port + PID + hint) |
| `TIMEOUT`, `CANCELLED`, `UNVERIFIED`, `INTERRUPTED`, `ORPHANED`, `INVALID_STATE`, `EXTENSION_ERROR` | 1 | job outcomes (see `queue show`) |
| `NOT_FOUND`, `UPLOAD_TOO_LARGE`, `LAYA_UNAVAILABLE` | 1 | generic errors; a `--name` selector with no match is `NOT_FOUND` with `candidates` |
| `AMBIGUOUS_TARGET` | 1 | `--name` matched several elements; `candidates` lists id, role, name (use `--role`, a longer name or `--nth`) |
| `VERIFY_FAILED`, `STEPS_FAILED` | 1 | `run`: a verify step did not hold / `--keep-going` run with failed steps |
| `NO_TAB`, `CANNOT_ACCESS` | 1 | robber's tab closed / never opened; page not readable (chrome://, Web Store, blocked) |
