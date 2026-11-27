# 04: `follow` / `click` / `fill` + diff

**What to build:** Agent acts on elements by snapshot id and gets back only what changed, not a full snapshot. Stale ids fail loudly instead of guessing.

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] `follow <id>` navigates via a link; `click <id>` clicks; `fill <id> <text>` sets value and fires input/change events
- [ ] Result is a diff: new url, elements appeared/disappeared, validation messages, requests triggered by the action
- [ ] `--snap` returns the full snapshot instead of diff
- [ ] Id from an old snapshot / detached node → `STALE_REF`, exit 5, hint "run `robber snap`"
- [ ] Verified live: form filled and link followed on a real site
