# 13: `net show --summary`

**What to build:** Recorded requests grouped into endpoints so an agent can draft a new CLI's commands from them.

**Blocked by:** 12

**Status:** ready-for-agent

- [ ] Group by method + path template (ids/uuids/numbers → placeholders)
- [ ] Per endpoint: query/body params, sample response (truncated), whether cookies / CSRF header required, call count
- [ ] GraphQL grouped by operation name
- [ ] Readable text view
