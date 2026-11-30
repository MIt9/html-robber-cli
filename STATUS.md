# Release status: robber

Updated 2026-11-30. Source version 0.4.5; `bin/robber` built at 0.4.5 and installed to `~/.local/bin/robber`. `dist/` is empty (stale 0.4.1 artifacts removed); no release artifacts exist yet because no publisher host is configured.

## Verdict

Releasable as a personal tool. Build, release packaging, self-update, CI, install, an installed usage skill, a Git remote and a published GitHub release are in place. The HTTPS update feed was verified live. What remains is pushing the last commits and, optionally, release artifacts for other platforms.

## What works, and how it was verified

| Area | Status | Evidence |
|---|---|---|
| Service, pairing, `doctor` | live | `doctor` all green 2026-11-30 (cli, service, extension 0.4.5) |
| `open`, `snap`, `find` (Laya), `click`/`follow` with preview and `--confirm`, `wait` | live | 2026-11-30 on Spaceship Hosting Manager and cPanel; authorized an SSH key in cPanel with `click --confirm` |
| `session tabs/select/check`, `inventory` with a site profile | live | 2026-11-30, cPanel profile `cpanel-cli/scripts/cpanel-robber-profile.json` |
| `table show`, `form inspect`, `verify` | live | 2026-11-28, cPanel FTP page |
| `net record` / `net show --summary` | works, fragile | captured cPanel traffic once 2026-11-28; fails with "Cannot access a chrome-extension:// URL of different extension" while another debugger or DevTools is attached. A guard now rejects non-HTTPS active-tab attaches with `CANNOT_ACT` instead. |
| `kit init/docs/package/doctor`, `trace export`, `doctor live`, `capabilities`, `download *` | tests only | not used live yet |
| `update` | live feed checked | GitHub Releases feed `https://github.com/MIt9/html-robber-cli/releases/download/v0.4.5/latest.json`: `update --check` green 2026-11-30; archive downloads and SHA-256 matches. A real upgrade has not been run because the installed version equals the published version. |

| `extension install` self-reload | live | 2026-11-30: `reloaded:{sent:true}`, `extension ping` and `doctor` green after the reload; icon-bundle validation added after a stale binary once disabled the extension |

Checks: `bun test` 471 pass, `bun run typecheck` clean (2026-11-30). CI runs both on push to `main`, pull requests, and manual dispatch (`.github/workflows/ci.yml`, Bun 1.4.0).

## Known issues and workarounds

- `snap` returns full `href`s with session ids (cPanel `cpsess…`). Use `session tabs`, `inventory`, `verify` for anything written to reports. Also documented in the usage skill.
- Links that open a new window (`target=_blank`, e.g. Spaceship "Go to cPanel") are not followed: the new tab never appears to robber. Open them manually in Chrome, then `robber open <url> --tab active`. Documented in the usage skill.
- Some pages render controls robber does not list (cPanel Manage Shell toggle), so `snap` can miss them. Ask the user to identify the control rather than guessing an id. Documented in the usage skill.

## How it is installed now

`bin/robber` (compiled 0.4.5) is installed at `~/.local/bin/robber` as of 2026-11-30. Add `~/.local/bin` to `PATH` if your shell does not already include it. Source checkout stays at `~/work/html-robber-cli` and can still be run with `bun src/cli.ts`.

`robber extension install` now asks the connected extension to reload itself (`reloaded:{sent:true}`); manual `Load unpacked` steps are a fallback for first installs and unpaired extensions. The bundle is validated against the manifest's icon files before install/build so a stale binary cannot disable the extension. The agent usage skill is installed at `.agents/skills/robber-cli-usage/SKILL.md`.

2026-11-30 note: an early self-reload test disabled the extension because that binary predated the magpie icons in the manifest ("Could not load icon 'icons/magpie-16.png'"). The bundle was rebuilt, the extension restored and re-paired, and self-reload then verified live.

## Before a release

- [x] Commit the working tree; README, extension fix, test, CI, skill and this file were committed 2026-11-30.
- [x] Install: `install -m 755 bin/robber ~/.local/bin/robber` (or the release archive, per INSTALL.md).
- [x] CI workflow (typecheck + tests): `.github/workflows/ci.yml`.
- [x] Usage skill for agents: `.agents/skills/robber-cli-usage/SKILL.md`, including known limitations.
- [x] Fix or document the known issues above.
- [x] Delete stale 0.4.1 artifacts from `dist/`.
- [x] Add a git remote: `origin https://github.com/MIt9/html-robber-cli.git`.
- [x] HTTPS publish location: GitHub Releases `v0.4.5` (repo made public), `bun run release` artifacts uploaded, `update --check` and archive SHA-256 verified against the live feed.
- [ ] Push the last commits (`91324ca` and the STATUS update) to `origin/main`.
- [ ] Optional: build and upload release artifacts for other OS/architectures (only `darwin-arm64` published so far).
