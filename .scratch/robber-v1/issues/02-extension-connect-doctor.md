# 02: Extension connects + doctor

**What to build:** User loads the unpacked MV3 extension, it connects to the running service, and `robber service status` / `robber doctor` show it connected with matching versions. `robber extension install|path` tells the user where the extension is and how to load it.

**Blocked by:** 01

**Status:** implemented (87ef9aa) — awaiting live Chrome check

- [ ] Classic MV3 service worker; ID pinned via `key` in manifest; private key not in git
- [ ] WebSocket `/ext` accepts only the pinned `chrome-extension://` origin
- [ ] `hello{version}` handshake; `major.minor` mismatch → `reject{reason:version_mismatch}`; patch shown, never blocks
- [ ] `resume` / `reload` messages; service can ask extension to reload
- [ ] Version identical in `package.json` and manifest; build refuses if major.minor differ
- [ ] Port configurable in extension popup (`chrome.storage`, keys prefixed)
- [ ] Commands needing the extension fail with `NOT_CONNECTED`, exit 4, hint
- [ ] `doctor` checks versions, port, dir modes, extension connected, extension files current, Chrome present; every failure has a `fix`; exit 1 on failure; readable text view
- [ ] Verified live: extension connects in real Chrome
