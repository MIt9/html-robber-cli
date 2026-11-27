# 12: Network recording + secret redaction

**What to build:** `robber net record start|stop` captures the current tab's network traffic; `robber net show` returns it with secrets masked. Debugger is attached only while recording.

**Blocked by:** 02b

**Status:** ready-for-agent

- [ ] `chrome.debugger` attached on start, detached on stop (yellow banner only during recording)
- [ ] `--filter xhr,fetch,doc`; recording id returned; stop returns request count
- [ ] Redaction always on: `Authorization`, `Cookie`, `Set-Cookie`, CSRF tokens, password/card/cvv fields, JWT-looking values
- [ ] Stored as facts ("needs cookie `session`, header `x-csrf-token`"); raw values only with `--raw`, never written to disk by default
- [ ] Redaction has its own table-driven tests and is shared by every later writer (site cache, data)
