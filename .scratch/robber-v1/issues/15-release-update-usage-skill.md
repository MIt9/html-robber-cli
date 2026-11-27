# 15: Release: `update` + usage skill

**What to build:** User installs and updates robber without the Chrome Web Store, and agents have a usage skill that teaches them to drive it.

**Blocked by:** 01–14

**Status:** ready-for-agent

- [ ] `update [--check]` per skill; extension files refreshed, `doctor` flags stale ones
- [ ] Install path documented; release tarball builds
- [ ] `robber-cli-usage` skill: recon flow (open → data/net → find → act), confirm/HALT rules, error codes
- [ ] All v1 rows in `COMMANDS.md` honestly marked `implemented` or `verified`
- [ ] Remind the user to remove `curl` from the lean-ctx shell allowlist (added temporarily for development on 2026-11-27)
