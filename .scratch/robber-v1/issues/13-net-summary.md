# 13: `net show --summary`

**What to build:** Recorded requests grouped into endpoints so an agent can draft a new CLI's commands from them.

**Blocked by:** 12

**Status:** implemented; automated tests pass; live verification not performed

- [x] Group by method + path template (ids/uuids/numbers → placeholders)
- [x] Per endpoint: query/body params, sample response (truncated), whether cookies / CSRF header required, call count
- [x] GraphQL grouped by operation name
- [x] Readable text view includes params, statuses, auth requirements, and a redacted response sample
