# robber

CLI-driven browser reconnaissance through the user's real Chrome session. Version **0.8.0**. Release readiness and what is live-verified: [STATUS.md](STATUS.md).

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

## Name selectors, text from files, recipes

Ids change with every snapshot. `click`, `follow`, `submit`, `fill`, `type`, `press` and `upload` therefore also take `--name <text>` (optionally `--role <role>` and `--nth <N>`): robber snapshots the page itself and picks the element (exact name, then case-insensitive, then prefix, then substring), so there is no `STALE_REF` round trip. Several matches without `--nth` fail with `AMBIGUOUS_TARGET` and list the candidates; no match fails with `NOT_FOUND` and the nearest names (for a typo such as `Publishh`, up to 5 names within a small edit distance, in `candidates` and in the message). Ids work exactly as before.

```sh
robber fill --name Title "My post"
robber fill --name Body --file article.md        # or: cat article.md | robber fill --name Body -
robber type --name Tags "robot,cli,"
robber click --name "Add tag" --role button --nth 2
```

`fill` and `type` read long text from `--file <path>` or `-` (stdin); the cap is 1 MiB. `type` still rejects control characters and newlines (one trailing line break of a file is dropped).

`robber run <recipe.json>` runs a whole flow and returns one summary per step:

```sh
robber run examples/fill-form.json --var url=https://example.com/contact --var name=Alice --var email=alice@example.com --var-file message=./message.txt --dry-run
robber run examples/fill-form.json --var url=https://example.com/contact --var name=Alice --var email=alice@example.com --var-file message=./message.txt
```

A recipe is `{"steps": [ ... ]}`. Every step has `"do"` (`open`, `click`, `follow`, `submit`, `fill`, `type`, `press`, `upload`, `wait`, `verify`) and its fields:

| do | fields |
|---|---|
| `open` | `url`, `tab` (`"active"`) |
| `click`, `follow`, `submit` | `name` (+ `role`, `nth`) or `id` |
| `fill` | selector, plus exactly one of `text` or `file` (path) |
| `type` | selector, exactly one of `text` / `file`, `delay`, `synthetic` |
| `press` | `key`, `synthetic`, optional selector (default: the focused element) |
| `upload` | selector, `path` (string or list of strings) |
| `wait` | at least one of `url`, `text`, `el`, `netIdle`, or `name` (+ `role`: an element with that name exists in a fresh snapshot, e.g. an aria-label that `text` cannot see); `timeout` (ms) |
| `verify` | at least one of `contains`, `absentText`, `url`, `el`, or `name` (+ `role`, `nth`: an element with that name exists); a failed check fails the step with `VERIFY_FAILED` |

`robber wait --name <text> [--role <role>]` is the same condition on the command line. `robber shot [--out <path>]` writes a PNG of robber's tab (it briefly activates that tab and restores the previous one; no new permission) and returns `{path, bytes, width, height}`, so an agent can look at a form before publishing. `robber focus` raises robber's tab and focuses its window (`robber open <url> --focus` does it after load). Warning: explicit focus brings Chrome to the front over other apps; for web.telegram.org `open` only switches the active tab automatically, it never focuses the window, because some SPAs render nothing while their tab is in the background.

Any step may also carry `"optional": true` (skipped, not failed, when its `name` selector finds nothing; use it to clear stale draft chips) and `"outward": true` (see below). Strings may contain `{{var}}`, filled from `--var key=value` and `--var-file key=path` (file contents; `-` = stdin) in one pass, so a body that contains `{{x}}` is not expanded again. `--var-file` substitutes the file's CONTENTS, not its path: for a `"file": "{{key}}"` field pass the path with `--var key=./path` (a `file` value that contains a newline or is longer than a path fails with "looks like file contents; use --var for a path"). An undefined variable, an unknown field or a wrong type is a `USAGE` error before anything touches the browser. Relative `file`/`path` values resolve against the current directory.

Safety: `--confirm` on `run` is the only thing that unlocks side effects, and it unlocks only two kinds of step: steps marked `"outward": true` and steps the side-effect rules flag (`click`/`follow`/`submit`/`press` on something flagged, and every `upload`, which previews by design). Without `--confirm` the run executes everything before such a step, stops, and returns `{"stoppedBefore": <index, 0-based>, "preview": {...}, "remaining": <steps not run, including that one>}` with exit 0; nothing about the stopped step is sent. With `--confirm` those steps run too; all other steps behave the same either way. An `upload` step (not `outward`) can carry `"approved": true`: the recipe author pre-approves that specific step and it runs without `--confirm`, so a recipe can attach files and still stop before the outward Publish. Approving a step is the author's decision, made when writing the recipe and not at run time; `outward` steps ignore it and always need `--confirm` (`approved` together with `outward: true`, a non-boolean `approved`, or `approved` on a kind the rules never flag is a `USAGE` error). `--dry-run` lists the indices of approved steps in `approved` (and of outward steps in `outward`), so a human or agent can review them before running a recipe they did not write. The first failing step ends the run with that step's error code and `{step, steps}` in the error JSON (`--keep-going` continues and ends with `STEPS_FAILED`). `--dry-run` prints the substituted plan (long text clipped, `file` sizes shown) without contacting the browser.

[examples/fill-form.json](examples/fill-form.json) fills a contact form and stops before the outward submit step.

## Safety and redaction

- Network results are redacted by default: secret headers, cookies, query values, tokens, numeric user ids in paths, and cPanel `cpsess...` sessions. `net show --raw` is for one command only and is never stored.
- `site show` contains redacted metadata (pages, forms, locators, embedded block names, endpoint facts) — no page values or embedded payloads.
- A `HALT` result means a login wall, captcha or checkpoint. Only that site waits: resolve it in Chrome, then "Solved, resume" in the popup (or `robber service resume`). Never retry an `UNVERIFIED` side effect automatically.
- `fill` sets a value and fires input/change. For comboboxes and tag inputs that react only to keystrokes use `type <id> <text>` (key by key, a `,` is a real comma) and `press <key> [<id>]` (Enter, Tab, Escape, arrows, `,` ...); they use trusted key events via `chrome.debugger` (Chrome shows its debugging banner) and fall back to synthetic DOM events, or use `--synthetic` to skip the debugger.
- Hidden file inputs (chatgpt.com style): `robber snap --hidden --brief --grep file` lists them (`role: "file input"`, `hidden`/`offscreen`, `accept`, `multiple`); `robber upload e75 ./a.png --confirm` or `robber upload --name "file input" --nth 1 ./a.png --confirm` attaches to them, and `robber upload --trigger "Add files and more" ./a.png --confirm` clicks a button that creates the input and attaches the file without opening the native file dialog (details in [COMMANDS.md](COMMANDS.md)).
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

## Agent skill

`skills/robber-usage/SKILL.md` teaches an AI agent to drive robber (health check, name selectors, recipes, the `--confirm` rule). Install: `mkdir -p ~/.claude/skills && cp -r skills/robber-usage ~/.claude/skills/`.

## Development

```sh
bun test
bun run typecheck
bun run build                              # produces bin/robber
bun run release '<publisher HTTPS base>'   # dist/robber-<version>-<platform>.tar.gz + latest.json
```

The command table in `src/commands.ts` drives dispatch, help, and the COMMANDS.md parity test; keep the docs in sync with it.
