# robber

CLI-driven browser reconnaissance through the user's real Chrome session. Version **0.4.3**.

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

Element ids come from the **latest** `snap` and are reassigned on every snapshot. If a page changes or an id is rejected with `STALE_REF`, run `robber snap` and resolve the target again.

Output is readable text in a terminal and JSON when piped. Force it with `--json` / `--text` or `ROBBER_CLI_FORMAT=json|text`. `robber help <command>` (or `<command> --help`, add `--json`) documents every command; `robber --help --json` lists them all.

## Safety and redaction

- Network results are redacted by default: secret headers, cookies, query values, tokens, numeric user ids in paths, and cPanel `cpsess...` sessions. `net show --raw` is for one command only and is never stored.
- `site show` contains redacted metadata (pages, forms, locators, embedded block names, endpoint facts) — no page values or embedded payloads.
- A `HALT` result means a login wall, captcha or checkpoint. Resolve it in Chrome, then `robber service resume`. Never retry an `UNVERIFIED` side effect automatically.
- `click`, `submit`, `follow`, `form fill` and `upload` preview first when rules flag a side effect; pass `--confirm` only for the action you actually intend.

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

Details: [INSTALL.md](INSTALL.md) (install/update) and [COMMANDS.md](COMMANDS.md) (full command table, error codes).

## Development

```sh
bun test
bun run typecheck
bun run build                              # produces bin/robber
bun run release '<publisher HTTPS base>'   # dist/robber-<version>-<platform>.tar.gz + latest.json
```

The command table in `src/commands.ts` drives dispatch, help, and the COMMANDS.md parity test; keep the docs in sync with it.
