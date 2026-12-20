# robber — spec

Fast, cheap reconnaissance and actions on unknown websites through the user's real Chrome session
(logins, cookies). Primary consumer: an AI agent that needs to understand a site quickly to act on it
or to build a dedicated CLI for it.

Built per the `cli-extension-tool-builder` skill. Rules source:
`/Users/d.bilukcha/work/soc-media-ex/MCP-TO-CLI-PRINCIPLES.md`. Reference implementation:
`/Users/d.bilukcha/work/linkedin-cli`.

## Goals

1. **Cheap**: compact snapshots (links, interactive elements, forms, embedded data), never raw DOM.
   Diff after actions, not full re-snapshots. Site map cached on disk so repeat visits cost ~0 tokens.
2. **Real session**: everything runs in the user's Chrome with their auth.
3. **Recon for new CLIs**: network capture grouped into endpoints, embedded JSON discovery, stable
   locators — the raw facts an agent needs to write a new CLI's `COMMANDS.md`.
4. **Fast element lookup**: Laya picks the element matching an intent from snapshot candidates locally.

## Non-goals

- Autonomous navigation toward a goal (that is `laya-browser-use`).
- Captcha / anti-bot bypass (HALT instead).
- Mass crawling (site map grows only from real visits).
- Generating docs/code — CLI returns grouped facts, the agent writes documents.

## Architecture

```
robber (CLI) --HTTP+token--> local service --WebSocket /ext--> Chrome MV3 extension --> site
                                  |
                                  +--> laya-cli serve --router (daemon, subprocess)
```

- **Stack**: Bun + TypeScript, single compiled binary. Extension: classic MV3 service worker, pinned ID
  via `key` in `manifest.json`.
- **Service**: binds `127.0.0.1:47891`. Owns queue, HALT, serialisation, safety rules, site cache,
  secret redaction, file reads for upload, Laya calls. One owner via pid/lock file.
- **Extension**: dumb adapter — snapshot, act, network capture, structured errors. Holds no safety rules.
  Accepts connections only from its pinned origin. Protocol: `hello{version, nonce}`, `reject{reason}`,
  `pair`/`paired`, `auth`/`ready`, `resume`, `reload`, calls `{id, tool, args}`; compatibility by `major.minor`.
- **State dir**: `~/.html-robber` (mode 700, env override `ROBBER_HOME`), token file 600.
  - `sites/<host>.json` — cached site map (pages, forms, endpoints, embedded data keys, locators).
  - `net/<session>.json` — redacted network recordings.
  - `queue.db` (`bun:sqlite`, 600), `ext-secret` (pairing secret, 600).
- **Versions**: one version in `package.json` and `extension/manifest.json`, bumped together on every change.

## Queue

- Every service → extension call is a job in `queue.db`: id, tool, args, kind (`read` | `write`), state
  (`queued|running|done|failed|cancelled|unverified`), result, code, error, attempts, created/started/finished.
- One worker, strictly one job at a time, FIFO; runs only while a paired, authenticated, version-compatible
  extension is connected. The CLI enqueues and waits (synchronous for the caller); per-job timeout → `TIMEOUT`.
  After a `TIMEOUT` the worker waits for the extension's late answer (max 30 s) before the next job; the extension
  also runs tools one at a time, across reconnects; calls from a socket that closed or was revoked before their turn
  are dropped, never run.
- Deadline per job = created + timeout + 60 s: a job still queued then (also one requeued after an interrupt) is
  cancelled with `TIMEOUT`; `queued → running` checks the deadline in the same statement, so an expired job is
  never sent. A caller that goes away (Ctrl-C) cancels its job if it has not started.
  `service stop` answers waiting callers with `SERVICE_STOPPED` (exit 6) and the job id and cancels those jobs
  (code `SERVICE_STOPPED`; a running side-effect job stays `unverified`); only a crash leaves read-only jobs requeued.
- Interrupted (extension disconnect, service stop or crash): `read` → requeued (at most 2 runs, then `failed`
  `INTERRUPTED`); `write` → `unverified`, never re-sent. A `write` job that times out is `unverified` too.
  After a restart, queued `write` jobs are cancelled `ORPHANED` (their caller is gone).
- `queue cancel` only for `queued` jobs; the waiting caller gets `CANCELLED`. Last 1000 finished jobs kept.

## Pairing (mutual)

- `robber extension pair` → one-time code (16 chars, 80 bits, 10 min, single use, service memory only) → user
  pastes it into the popup. Wrong proofs neither burn nor lock the code (a forged peer could otherwise deny the
  user); one try per socket; every failure is the same `pairFailed{reason:"pair_failed"}`.
- Every socket: extension `hello{version, nonce:ne}` → service `hello|reject{nonce:ns, paired, proof?}`.
  Transcript `T(label) = label|port|ne|ns`; all proofs are HMAC-SHA256 over it. The port binds proofs to the
  socket, so a listener on another port cannot relay a real handshake.
- Pairing: extension sends `pair{proof: HMAC(code, T(pair-ext))}` (code never sent); service checks it, makes a
  32-byte secret, replies `paired{box: secret XOR HMAC(code, T(pair-key)), proof: HMAC(code, T(pair-svc)|box)}`
  (encrypt-then-MAC: the proof covers the box). The extension checks the proof before decrypting and storing the
  secret (`chrome.storage.local` `robber_secret`).
- Later connects: service sends `proof = HMAC(secret, T(svc))` with its hello; the extension verifies it and
  only then answers `auth{proof: HMAC(secret, T(ext))}`; service replies `ready` or `authFailed`. The secret is
  never sent after pairing. One auth/pair attempt per socket.
- Until authenticated: no jobs to the socket; `service status` shows `connected, not paired` / `auth failed`.
  The extension runs no tool and obeys no `reload`/`resume` from a service that has not proved the secret
  (badge `!`). Only a socket that completes auth or pairing replaces (and closes) the authenticated one; other
  sockets never close anyone; at most 16 unauthenticated sockets are kept (more get 503).
- `extension reload` goes to the authenticated extension, or else to version-rejected sockets (an old paired
  extension verifies the proof sent with `reject`); otherwise `NOT_CONNECTED`.
- `robber extension unpair` deletes the secret and drops the socket. Origin pinning stays as an extra layer.
- Threat model (v1): both ends use 127.0.0.1 only and the port is in every proof. No per-message MAC after auth:
  tampering would need a MITM inside an established loopback TCP connection (root) or the port the real service
  holds; macOS has no other network namespaces. Out of scope until a non-loopback transport exists.

## Tabs

- Default: own tab group `robber`; does not touch the user's tabs. `open` reuses robber's current tab while it is
  in that group, else opens a background tab in the focused window and groups it (web.telegram.org: the tab is activated automatically, window not focused; `--focus` also focuses the window).
- `--tab active`: attach to the user's currently active tab (e.g. after a manual login) without navigating, moving or grouping it; the URL argument is ignored.
- `snap` and later actions use robber's current tab (last opened/attached, `robber_tabId`); closed → `NO_TAB`.

## Snapshot (compact)

- `title`, `url`, main text truncated (~2k chars).
- `links`: text + href, deduped.
- `elements`: interactive elements — `id`, role, accessible name, type, value, disabled.
- `forms`: id, action, method, fields (element ids).
- `embedded`: detected embedded data with size — JSON-LD, `__NEXT_DATA__`, `__NUXT__`,
  `__APOLLO_STATE__`, `window.__INITIAL_STATE__`.
- `unsupported`: markers for cross-origin iframes, canvas, closed shadow DOM.
- Open shadow DOM included; same-origin iframes included.

### Element ids and locators

- Ids (`e1`, `e2`, …) are scoped to one snapshot, shared by elements and links. The page keeps the id → node map
  (`__robberRefs` in the extension's isolated world; gone after navigation).
- Each element also carries a **stable locator**, in priority order: role + accessible name →
  `data-testid` / `id` → CSS path (fallback). Locators are what a future CLI reuses. Formats:
  `role=button[name="Sign in"]` (only when unique in the snapshot), `[data-testid="x"]`, `#id`, `body > div > a`;
  inside shadow roots / iframes the non-role forms are prefixed with the host/frame path and ` >> `.
- Never returned: values of password, card (`autocomplete=cc-*`), one-time-code and hidden inputs (`***` or
  presence only: forms list hidden input names); no cookies or storage.
- Caps unless `--full`: text 2000 chars, 300 elements, 100 links (`omitted` counts the rest).
- Stale id after navigation/re-render → error `STALE_REF` with hint "run `robber snap`". No guessing.

## Laya (`find`)

- Candidates = snapshot elements (role, name, type, nearby label, form context).
- Service calls `laya-cli` daemon (`serve --router` for multilingual pages) → top-3 with confidence.
- Confidence below threshold (`config set laya.threshold`, tuned on 3–4 real sites) → return top-10
  candidates, no action, `confident: false`.
- Laya never acts by itself. Also used by `form fill` to map data keys to fields.
- Daemon not running → service starts it; Laya unavailable → `find` falls back to returning candidates
  ranked by simple text match, flagged `laya: false`.
- Defaults (measured 2026-11-27 on `httpbin.org/forms/post` and `uk.wikipedia.org/wiki/HTTP`): `laya.router = true`, `laya.threshold = 0.55`. Cold daemon start ~17.5s; warm `find` via `laya-cli serve --router` takes ~2.3–3.8s (hybrid Laya + lexical scoring on up to 30 pre-filtered candidates: `submit order` 0.74, `пошук у вікіпедії` 0.70, `увійти` 0.82; ambiguous `customer email` 0.54 → `confident: false` top-10).

## Actions and safety

- No confirmation: `open`, `follow`, `snap`, `find`, `wait`, `data`, `net`, `site`, read-only `click`.
- **Side-effect detection** by deterministic rules (not Laya): form submit, non-GET method, button/link
  text matching buy/pay/order/delete/remove/send/post/publish/confirm/subscribe (+ uk/ru equivalents),
  `type=submit`. Matching actions without `--confirm` return a **preview** (what would happen), exit 0,
  `preview: true`.
- Actions return a **diff**: new url, elements appeared/disappeared, validation messages, network
  requests triggered by the action. `--snap` returns the full snapshot instead.
- **HALT**: login wall, captcha, checkpoint → extension reports structured error with the host, service
  persists the halt for that host only (`open` of it is refused, other hosts keep working) until "Solved,
  resume" in the popup or `robber service resume`. The blocked tab is left for the user; the next `open`
  takes a new tab. Without a known host everything halts until `robber service resume`.
- **Name selectors**: element actions accept `--name/--role/--nth` instead of an id; the CLI snapshots and resolves (exact, case-insensitive, prefix, substring), `AMBIGUOUS_TARGET` / `NOT_FOUND` otherwise. `robber run <recipe.json>` chains steps; `--confirm` unlocks only steps marked `outward` or flagged by the rules above.
- Interrupted side-effect job → `unverified`, never auto-retried.

## Forms

- `form fill <formId> --data '<json>'`: keys matched to fields by label/name/placeholder via Laya.
  Without `--confirm`: returns mapping plan (key → field, confidence) + unmatched keys; types nothing.
- Supports native inputs, textarea, `<select>`, checkbox, radio. Custom comboboxes: later (use
  `click` + `find`).
- `submit` is a separate command.

## Upload

- `upload <id> <path...>`: service validates and reads file(s), sends bytes; content script sets them via
  `DataTransfer`. `--debugger`: `chrome.debugger` + `DOM.setFileInputFiles` fallback.
- Limit ~25 MB total. Extension never sees filesystem paths.

## Network capture

- `chrome.debugger` attached only between `net record start` and `stop` (yellow banner only then).
- `net show --summary`: requests grouped into endpoints — method + path template, query/body params,
  sample response (truncated), whether cookies / CSRF header are required.

## Secret redaction (always on)

- Masked in network recordings, site cache, any output: `Authorization`, `Cookie`, `Set-Cookie`,
  CSRF tokens, password/card/cvv fields, JWT-looking values.
- Stored as facts only ("needs cookie `session`, header `x-csrf-token`").
- Raw values only with explicit `--raw`, never written to disk by default.

## Output contract

- JSON when stdout is not a TTY; readable text on a TTY. Override: `--json` / `--text` →
  `ROBBER_CLI_FORMAT=json|text` → TTY. Both flags → usage error.
- Errors: `Error:` + `Hint:` on TTY; JSON object on stderr otherwise. Same exit codes.
- Exit codes: 0 ok (incl. preview), 1 error, 2 usage, 3 HALT, 4 extension not connected,
  5 `STALE_REF`, 6 service unavailable / token rejected, 8 port conflict.
- One command table feeds `--help`, `--help --json`, validation and parity test against `COMMANDS.md`.

## Roadmap

- **v1**: everything in `COMMANDS.md` marked v1.
- **v2**: `trace start|stop|export` (actions + stable locators + triggered requests → JSON scenario).
- **Later**: agent-browser backend for sessionless pages; download capture (`chrome.downloads`);
  custom comboboxes; `--rank` (Laya classifies elements to trim output); `scroll`, `screenshot`
  (added when a real site needs them).

## Delivery

TDD slices per the skill, one at a time. Mark "implemented" vs "verified live" separately in
`COMMANDS.md` — passing tests with a fake extension is not "works".
