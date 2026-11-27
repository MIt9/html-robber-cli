# 06: HALT + persistent queue

**What to build:** When the site shows a login wall, captcha or checkpoint, the tool stops everything and stays stopped (even across restarts) until the user runs `robber service resume`. Jobs go through a persistent queue the user can inspect and cancel.

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] Extension detects login wall / captcha / checkpoint and reports a structured error
- [ ] Service persists HALT with reason; every job refused with `HALT`, exit 3, until `service resume`
- [ ] Queue on SQLite: one worker, job id/state/result/error, survives restart
- [ ] `queue list|show|cancel` (cancel only waiting jobs); readable text view
- [ ] Read-only jobs may be requeued after restart; side-effect jobs become `unverified`
- [ ] `service status` shows HALT reason
