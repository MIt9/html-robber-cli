# 12: Network recording + secret redaction

**What to build:** `robber net record start|stop` captures the current tab's network traffic; `robber net show` returns it with secrets masked. Debugger is attached only while recording.

**Blocked by:** 02b

**Status:** implemented; automated tests pass; live verification not performed

- [x] `chrome.debugger` attached on start, detached on stop (yellow banner only during recording)
- [x] `--filter xhr,fetch,doc`; recording id returned; stop returns request count
- [x] Redaction always on by default: `Authorization`, `Cookie`, `Set-Cookie`, CSRF tokens, password/card/cvv fields, JWT-looking values
- [x] Network capture and all `net show` results remain in extension memory/CLI replies only; even redacted request and response bodies are not persisted. `--raw` is explicit and ephemeral.
- [x] Existing table-driven redaction tests cover network JSON/forms/headers; endpoint summaries share `redactRecord`.

Bodies are capped at 4096 characters during capture. Redacted output omits truncated bodies, malformed JSON and HTML bodies are masked wholesale, and multipart bodies are masked wholesale. Headers over 512 characters are replaced with a truncation marker. CDP ExtraInfo events supply cookies and Set-Cookie values and are correlated across redirects; stop waits up to two seconds for pending response-body reads before detaching. Recordings stop automatically after five minutes; an alarm retains only the recording id and tab id to detach after a worker restart. Captured traffic is lost if the service worker stops.
