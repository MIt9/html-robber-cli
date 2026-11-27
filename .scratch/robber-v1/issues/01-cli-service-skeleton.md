# 01: CLI + service skeleton

**What to build:** `robber service start|stop|status` runs a local service on 127.0.0.1 (default port 47891) with its own state dir; `robber config get|set|unset port` works with env > file > default priority. Output contract and help are in place from day one, so every later command plugs into one command table.

**Blocked by:** None (can start immediately)

**Status:** done (1a8fd9c) — verified live with compiled binary on 127.0.0.1:47891

- [ ] Git base commit exists before work starts (repo already initialised with `.gitignore`)
- [ ] Service binds 127.0.0.1 only; state dir `~/.html-robber` (override `ROBBER_HOME`) mode 700, token file 600; single owner via pid/lock
- [ ] CLI talks to service over HTTP with token; service identifies itself via response header
- [ ] Port owned by a foreign process → `PORT_IN_USE`, exit 8, message with port + owner PID + hint; own older service recognised by pid file + command line
- [ ] JSON when stdout is not a TTY, text on TTY; `--json`/`--text` → `ROBBER_CLI_FORMAT` → TTY; both flags → exit 2
- [ ] Errors: `Error:` + `Hint:` on TTY, JSON on stderr otherwise, same exit codes
- [ ] One command table drives `--help`, `--help --json`, arg validation; completeness test fails on any command/flag without description; parity test against `COMMANDS.md`
- [ ] Human-readable text views for `service status` and `config`
- [ ] Version in `package.json` read by tests; compiled single binary builds
