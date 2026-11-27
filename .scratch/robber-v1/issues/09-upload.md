# 09: `upload`

**What to build:** `robber upload <id> <path...>` attaches local files to a file input in the user's browser. The service validates and reads files; the extension never sees paths.

**Blocked by:** 05

**Status:** verified live 2026-11-27

- [x] Service checks paths exist, are regular files, total ≤ ~25 MB → otherwise `UPLOAD_TOO_LARGE` / `NOT_FOUND`
- [x] Default: bytes sent to content script and set via `DataTransfer`, change event fired
- [x] `--debugger`: `chrome.debugger` + `DOM.setFileInputFiles` fallback, detached after
- [x] Goes through side-effect rules (`--confirm`)
- [x] Verified live on a real upload widget
