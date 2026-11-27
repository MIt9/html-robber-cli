# 15: Release: `update` + usage skill

**What to build:** User installs and updates robber without the Chrome Web Store, and agents have a usage skill that teaches them to drive it.

**Blocked by:** 01–14

**Status:** implemented; release publishing remains operator-configured (no remote or publisher URL is configured in this checkout)

- [x] `update [--check]` uses an explicit HTTPS manifest; `update` verifies platform, SHA-256, archive contents and binary version, refreshes extension files from the verified binary, and requires service restart / extension reload
- [x] Install path documented in `INSTALL.md`; `bun run release <publisher HTTPS base URL>` builds a host-platform tarball and `latest.json` without uploading them
- [x] `.agents/skills/robber-cli-usage/SKILL.md`: recon flow (open → data/net → find → act), confirm/HALT rules, common error codes
- [x] V1 rows in `COMMANDS.md` marked `implemented` or `verified`; `open`, `snap`, and `data` reflect the live checks reported for Next.js and JSON-LD sites
- [x] Reminder for user: remove `curl` from the lean-ctx shell allowlist (added temporarily for development on 2026-11-27); no allowlist changes were made here

Validation performed: update CLI tests use a local loopback feed; release tarball was built and its one-file listing/SHA-256 checked. No publisher feed was configured or contacted, and the update was not installed live.
