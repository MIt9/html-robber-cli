# robber

CLI-driven browser reconnaissance through the user's real Chrome session. Version **0.5.0**. Release readiness and what is live-verified: [STATUS.md](STATUS.md).

`robber` is a local service plus a paired Chrome extension. It opens pages in its own tab group, returns compact snapshots with per-snapshot ids (`e1..`, `f1`), maps plain-language intents to elements, records network traffic, and keeps a redacted site map per host. Actions that may change remote state return a preview until you pass `--confirm`.

## Quick start

```sh
robber doctor            # service, extension, pairing, versions, Chrome
robber open https://example.com
robber snap
robber find "Log in"
robber data              # JSON embedded in the current page
robber net record start
robber click e12
robber net record stop
robber net show --summary
robber site show example.com
```

`snap`/`open` cut long page text; read the rest with `--text-from <N>` (the result carries `nextTextFrom`). `--brief` returns just forms and `{id, role, name}` elements (add `--grep <regex>` to filter, `--overlays` to include cookie banners and modals, which are marked `overlay: true` in full snapshots). Paging is lossless: concatenating the pages reproduces the text (offsets count UTF-16 units, so a consumer counting code points sees fewer characters per page for emoji). `find` answers `found: false` with no matches when nothing qualifies.

Element ids come from the **latest** `snap` and are reassigned on every snapshot. If a page changes or an id is rejected with `STALE_REF`, run `robber snap` and resolve the target again.

Output is readable text in a terminal and JSON when piped. Force it with `--json` / `--text` or `ROBBER_CLI_FORMAT=json|text`. `robber help <command>` (or `<command> --help`, add `--json`) documents every command; `robber --help --json` lists them all.

## Safety and redaction

- Network results are redacted by default: secret headers, cookies, query values, tokens, numeric user ids in paths, and cPanel `cpsess...` sessions. `net show --raw` is for one command only and is never stored.
- `site show` contains redacted metadata (pages, forms, locators, embedded block names, endpoint facts) — no page values or embedded payloads.
- A `HALT` result means a login wall, captcha or checkpoint. Only that site waits: resolve it in Chrome, then "Solved, resume" in the popup (or `robber service resume`). Never retry an `UNVERIFIED` side effect automatically.
- `fill` sets a value and fires input/change. For comboboxes and tag inputs that react only to keystrokes use `type <id> <text>` (key by key, a `,` is a real comma) and `press <key> [<id>]` (Enter, Tab, Escape, arrows, `,` ...); they use trusted key events via `chrome.debugger` (Chrome shows its debugging banner) and fall back to synthetic DOM events, or use `--synthetic` to skip the debugger.
- `click`, `submit`, `follow`, `press Enter|Space`, `form fill` and `upload` preview first when rules flag a side effect; pass `--confirm` only for the action you actually intend.

## Lifecycle

```sh
robber extension install          # copy the bundled bridge, then load it in chrome://extensions
robber service start
robber extension pair             # paste the one-time code in the bridge popup
robber doctor
robber service status
robber queue list --state failed
robber site clear example.com
robber update --check             # requires ROBBER_UPDATE_MANIFEST_URL
```

## Build your own CLI (`robber kit`)

`robber kit` exposes the public core (redaction, RPC client, config, profile validation, capability model, tool registry) and scaffolds a domain-specific CLI:

```sh
robber kit init mypanel --dir ../mypanel --profile ./profile.json
robber kit doctor ../mypanel
robber kit docs ../mypanel --force
robber kit package ../mypanel --out ./mypanel.tar.gz
robber kit mask 'https://host:2083/cpsess123/x?post_login=42'
```

A profile declares hosts, session pattern, sensitive keys, tool allowlist, selectors and side-effect rules — domain data stays in JSON, not in the bridge. Use `session tabs/select/check`, `inventory`, `table show`, `form inspect`, `verify`, `doctor live` and `trace export` for live recon; mark a capability live-verified only with recorded evidence. See `robber help kit --json` and [COMMANDS.md](COMMANDS.md).

Details: [INSTALL.md](INSTALL.md) (install/update) and [COMMANDS.md](COMMANDS.md) (full command table, error codes).

## Development

```sh
bun test
bun run typecheck
bun run build                              # produces bin/robber
bun run release '<publisher HTTPS base>'   # dist/robber-<version>-<platform>.tar.gz + latest.json
```

The command table in `src/commands.ts` drives dispatch, help, and the COMMANDS.md parity test; keep the docs in sync with it.
