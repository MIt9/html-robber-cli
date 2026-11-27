# 05: Side-effect rules + `submit`

**What to build:** Actions that look like they change remote state return a preview unless `--confirm` is passed; `robber submit <id>` submits a form under the same rule. Rules live in the service and are deterministic.

**Blocked by:** 04

**Status:** ready-for-agent

- [ ] Rules flag: form submit, non-GET method, `type=submit`, text matching buy/pay/order/delete/remove/send/post/publish/confirm/subscribe and uk/ru equivalents
- [ ] Flagged action without `--confirm` → `preview: true`, describes what would happen, exit 0, nothing executed
- [ ] `click` routes through the same rules
- [ ] `submit` with `--confirm` returns diff incl. triggered requests
- [ ] Interrupted side-effect job marked `unverified`, never auto-retried
- [ ] Table-driven tests for the rules (positive and negative cases, all three languages)
