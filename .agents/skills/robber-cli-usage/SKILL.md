---
name: robber-cli-usage
description: Drive the robber CLI to inspect websites and perform safe, confirmed browser actions through the user's Chrome session.
---

# Robber CLI usage

Use `robber --help --json` or `robber help <command>` when the installed version's interface is unclear. Commands return JSON when piped; prefer that output for reliable decisions.

## Recon flow

1. Check readiness with `robber doctor`. Resolve service, extension, pairing, or version issues before browsing.
2. Open a URL with `robber open <https-url>`, then inspect `robber snap`. Use `robber open <url> --tab active` after the user has manually navigated or signed in; it attaches without navigating.
3. Inspect embedded application data with `robber data` and `robber data <block-name>`. Record relevant requests with `robber net record start`, exercise the page, then `robber net record stop`; inspect grouped facts with `robber net show --summary`. Network output is redacted by default. `--raw` is transient and reveals secrets; avoid it unless raw values are required and explicitly authorized.
4. Use `robber find "<intent>"` to map an intent to a current element id. If the page changes or an id is stale, run `robber snap` and find again.
5. Read the proposed action result before continuing. `click`, `submit`, `follow`, and `form fill` can return a preview when rules detect a side effect. Only pass `--confirm` when the user asked for that action and the target/impact match the request.

## Confirmation and HALT

- A preview is not an action. Do not treat a preview as completed; rerun with `--confirm` only when the requested side effect is authorized.
- A `HALT` means a login wall, captcha, or checkpoint was found. Stop browser actions, let the user resolve it in Chrome, then use `robber service resume` before continuing.
- Never retry an `UNVERIFIED` side-effect action automatically. Inspect the page and queue result first.
- Do not submit forms or make purchases just because an element looks relevant; use the confirmation rules and the user's intent.

## Common recovery

| Error | Meaning and next step |
|---|---|
| `NO_TAB` | Open a page or attach to the active tab, then retry. |
| `CANNOT_ACCESS` | The page is restricted or unreadable; do not bypass browser restrictions. |
| `NOT_CONNECTED` | Run `robber doctor`; start the service, install/load the extension, and pair if needed. |
| `STALE_REF` | Run `robber snap`, then resolve the target again. |
| `TIMEOUT` | Inspect `robber queue show <id>` and current page state before retrying. |
| `HALT` | Follow the manual recovery above; the service remains halted until resumed. |
| `UNVERIFIED` | A side effect may have run; inspect its outcome before taking further action. |

The site cache (`robber site show <host>`) contains redacted metadata, not form values or embedded payloads. Use `robber site clear <host>` to remove one host's cache.

## Known limitations

- `snap` reports full `href`s, which may contain session tokens (for example cPanel `cpsess…`). Never copy raw `snap` links into reports or notes; use `session tabs`, `inventory`, and `verify` for anything written down.
- Links that open a new window (`target=_blank`, such as "Go to cPanel" on Spaceship) are not followed — the new tab never appears to robber. Ask the user to open the link in Chrome, then attach with `robber open <url> --tab active`.
- Some pages render controls robber does not list (for example the cPanel Manage Shell toggle). If an expected control is missing from `snap`, ask the user to identify it rather than guessing an element id.
