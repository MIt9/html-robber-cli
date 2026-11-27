# 11: `data` (embedded page data)

**What to build:** Snapshot lists embedded data blocks present on the page with their size; `robber data <name>` returns the block's JSON. Often the cheapest route to a site's data.

**Blocked by:** 03

**Status:** implemented; live verified on `next-learn-starter.vercel.app` (`__NEXT_DATA__`) and `nextjs.org` (JSON-LD and `--max-bytes`).

- [x] Detects JSON-LD, `__NEXT_DATA__`, `__NUXT__`, `__APOLLO_STATE__`, `window.__INITIAL_STATE__`; repeated JSON-LD blocks use `json-ld`, `json-ld#2`, …
- [x] Snapshot `embedded` field: name + byte size
- [x] `data` without name lists blocks; `data <name>` returns JSON; `--max-bytes` truncates safely
- [x] Returned JSON passes through the shared secret redactor before output or truncation
- [x] Verified live on a Next.js site and a site with JSON-LD

`--max-bytes` returns valid JSON with `{truncated:true, preview}` when a block exceeds the byte limit.

Framework globals already installed by page JavaScript are read with a MAIN-world function that does not use `eval` or call page scripts directly. This is best-effort protection: reflection may trigger Proxy traps or page-modified built-ins, and hostile page objects can consume resources before serialization and background checks run. The reader bounds ordinary JSON-like data to a shared 1 MB and 20,000 array-slot/property-visit budget across globals, with 40 levels. Listings send only `{name,bytes}` metadata; page-world byte counts are untrusted until a named read, where the extension background reserializes the returned data and enforces the 1 MB cap. Circular, accessor-backed, non-JSON, or oversized globals appear with `bytes: null` when possible and return a readable error when requested.

Listings return at most 100 embedded blocks and set `embeddedTruncated: true` when additional blocks may have been omitted. Inline assignment candidates and typed JSON scripts share the same bounded validation budget. Inline assignments over that budget are omitted so a matching installed global can provide the listing and read instead. DOM-embedded script text is listed with its source size when it is at most 1,000,000 bytes. Small candidates receive a bounded JSON validity check; larger candidates are marked unvalidated and parsed only on named reads. For framework names, listing and reads prefer the already-installed global when the DOM candidate was unvalidated, keeping its reported source and byte count aligned. Invalid JSON falls back to a readable global when available; otherwise it returns an explicit error. Sources over the 1,000,000-byte UTF-8 limit show `bytes: null` and fail explicitly on read without returning data. A parsed block whose JSON serialization expands beyond 1,000,000 UTF-8 bytes also fails before data is returned; its `bytes` field continues to report the source text size. A bounded-invalid DOM block uses same-name global metadata/data when available; otherwise it returns `CANNOT_ACCESS`.
