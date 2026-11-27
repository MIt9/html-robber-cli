# 06: HALT

**What to build:** When the site shows a login wall, captcha or checkpoint, the tool stops everything and stays stopped (even across restarts) until the user runs `robber service resume`. The queue itself was built in 02b.

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] Extension detects login wall / captcha / checkpoint and reports a structured error
- [ ] Service persists HALT with reason; queue stops taking jobs; every job refused with `HALT`, exit 3, until `service resume`
- [ ] Job that hit the HALT: read-only → stays queued for after resume; side-effect → `unverified`
- [ ] `service resume` clears HALT and sends `resume` to the extension
- [ ] `service status` and `doctor` show HALT reason
