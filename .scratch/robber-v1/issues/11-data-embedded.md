# 11: `data` (embedded page data)

**What to build:** Snapshot lists embedded data blocks present on the page with their size; `robber data <name>` returns the block's JSON. Often the cheapest route to a site's data.

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] Detects JSON-LD, `__NEXT_DATA__`, `__NUXT__`, `__APOLLO_STATE__`, `window.__INITIAL_STATE__`
- [ ] Snapshot `embedded` field: name + byte size
- [ ] `data` without name lists blocks; `data <name>` returns JSON; `--max-bytes` truncates safely
- [ ] Secret redaction applied to returned JSON once ticket 12 lands
- [ ] Verified live on a Next.js site and a site with JSON-LD
