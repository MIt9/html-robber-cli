---
name: robber-usage
description: How to drive the `robber` CLI (local service plus a paired Chrome extension) to read pages and act in the user's real, logged-in Chrome session: snapshots, name selectors, typing and key presses, recipes with `robber run`, previews and `--confirm`. Use whenever you must open a site in the user's browser, read a page, fill a form, publish or post something through the browser, or diagnose why robber does not work. Prefer `robber run` and name selectors over writing a one-off script.
---

# robber usage

`robber help <command>` (add `--json`) is the source of truth; this skill mirrors robber 0.7. Output is JSON when piped (always, from an agent shell), text in a terminal.

## Before anything: is it healthy?

```bash
robber doctor            # service, extension, pairing, versions; every failure has a fix line
robber service start     # waits up to 8 s for the paired extension (--wait <ms>, 0 = do not wait)
robber extension ping    # round trip: version and open tab count
```

- Extension not connected -> the user must load or enable it in Chrome (`robber extension install` prints steps). Do not fix Chrome yourself.
- `HALT` (login wall, captcha, checkpoint) -> stop work on that site, tell the user, `robber service resume` only after they say it is solved.
- Passwords, one-time codes, captchas and logins are the user's. Never type them.

## Read first, cheaply

```bash
robber open <url> --brief          # title, url, forms, {id, role, name} elements; no locators
robber snap --brief --grep "regex" # filter elements and matching text lines
robber snap --text-from N          # read page text in windows (the result carries nextTextFrom)
robber find "intent"               # found:false when nothing qualifies; weak leads under candidates
```

- Default `open` is about five times larger than `--brief`. Start with `--brief`.
- Overlays (cookie banners, modals) are marked `overlay: true` and hidden from `--brief`; add `--overlays` to see them. Popups often cause "wrong element" surprises.
- Text offsets are UTF-16 units: a consumer counting code points sees fewer characters per window when the text has emoji.

## Act: select by name, not by id

Element ids change after every snapshot. Use selectors; robber resolves them against a fresh snapshot:

```bash
robber fill  --name "Post Title" "text"            # or --file path, or - for stdin (1 MiB cap)
robber click --name "Save draft"
robber type  --name "Add up to 4 tags" "ai,cli,"   # real key events; a comma is a real comma
robber press Enter --name "Search"
robber upload --name "Upload Cover Image" /abs/cover.jpg --confirm
robber snap --hidden --brief --grep file     # list hidden/off-screen/shadow file inputs (role "file input")
robber upload --trigger "Add files and more" /abs/a.png --confirm   # click a button that creates the input, attach without a file dialog
```

- Narrow with `--role button` or pick with `--nth 2`. Several matches without `--nth` fail with `AMBIGUOUS_TARGET` and list candidates; no match fails with `NOT_FOUND`.
- `fill` sets a value and fires input/change. Comboboxes and tag inputs that react only to keystrokes need `type` or `press` (trusted `chrome.debugger` events; Chrome shows a debugging banner; `--synthetic` skips the debugger).
- A page that restores a draft may carry old chips or a cover. Check the snapshot and clear them (`click --name "Remove cli"`), do not assume an empty form.

## The rule for anything that leaves the machine

Outward: publish, post, send, submit, delete, buy, upload to a remote site, `press Enter` that submits a form.

1. Run without `--confirm`: robber returns a preview and sends nothing.
2. Show the user the exact text, target and destination. Wait for an explicit yes **for that item**.
3. Re-run with `--confirm`. Never add `--confirm` on your own, never batch-confirm things the user has not seen.

## Recipes: multi-step flows without a custom script

```bash
robber run recipe.json --var title="..." --var-file body=./post.md --dry-run   # plan only, browser untouched
robber run recipe.json --var title="..." --var-file body=./post.md             # stops before the first outward step
robber run recipe.json ... --confirm                                           # runs outward steps too
```

Schema: `{"steps":[{"do": "open|click|follow|submit|fill|type|press|upload|wait|verify", ...}]}`. Targets use `id` or `name` (+ `role`, `nth`); text uses `text` or `file`; `{{var}}` is substituted everywhere. `"optional": true` skips a step whose named target is missing (use it to clear stale draft chips). `"outward": true` marks a step that publishes or sends: without `--confirm` the run executes everything before it and returns `{stoppedBefore, remaining, preview}`. Steps flagged by the side-effect rules also stop with a preview. `examples/fill-form.json` in the robber repo shows the shape.

Limits to remember:
- Every `upload` step is flagged by the rules, so a recipe stops there without `--confirm`, unless the step carries `"approved": true` (upload steps only, never together with `outward`). Approving a step is the recipe author's decision; `--dry-run` lists approved steps in `approved` so you can show them to the user first.
- `--var-file key=path` substitutes the file's CONTENTS into `{{key}}`; to pass a path use `--var key=path`.
- Wait for a named element with `{"do":"wait","name":"...","role":"..."}` (CLI: `robber wait --name ... --role ...`). `--text` only sees visible text, not aria-labels, and `netIdle` never settles on sites such as x.com.
- Stop at the first failing step; `--keep-going` continues and ends with `STEPS_FAILED`.

## See what robber sees

`robber shot [--out path]` writes a PNG of robber's tab (mode 600) and returns `{path, bytes, width, height}`; open the file to check a form before an outward step. It uses `chrome.debugger`, so Chrome shows its debugging banner during the capture. The screenshot can contain private page content: keep it out of repos and delete it when done.

## Focus

`robber focus` (or `robber open <url> --focus`) raises robber's tab and focuses the Chrome window; use it only for sites that render nothing in a background tab (web.telegram.org). It brings Chrome in front of other apps, so do not use it by default.

## Facts worth knowing

- robber works in its own tab group in the user's Chrome. It cannot see tabs from other tools; verify through `robber shot`, `snap --brief` text or the site's own preview.
- If you edit or release robber's own repo (`~/work/html-robber-cli`), check `git status` first: unrelated uncommitted work may be in the tree. Add files by name, never `git add -A` on a directory, and build releases from a clean worktree.
- Verify a result in the real state (the page URL, the site's list view, the public API) before saying it worked. `unverified` means do not repeat the action.
- The build is macOS arm64. Upgrade with `ROBBER_UPDATE_MANIFEST_URL=https://github.com/MIt9/html-robber-cli/releases/latest/download/latest.json robber update`, then `robber service stop && robber service start` and `robber extension install`.
