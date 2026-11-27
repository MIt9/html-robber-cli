# 02b: Persistent queue + extension pairing

**What to build:** Every call from the service to the extension goes through one persistent queue (one worker, strictly one browser action at a time), and the service ↔ extension channel is mutually authenticated by a pairing secret, so neither a forged extension nor a forged service (e.g. another OS user's process on the port) can take part. Ticket 03 and every later extension command build on this.

**Blocked by:** 02

**Status:** ready-for-agent

### Queue (pattern: linkedin-cli queue)
- [ ] SQLite (`bun:sqlite`) in the state dir; job: id, command, args, state (`queued|running|done|failed|cancelled|unverified`), result, error, created/started/finished timestamps
- [ ] One worker; jobs run strictly one at a time, in order; survives service restart
- [ ] CLI call enqueues and waits for the result (agent sees a normal synchronous command); per-job timeout → `TIMEOUT`
- [ ] Each job declares read-only vs side-effect. After a restart: interrupted read-only jobs are requeued; interrupted side-effect jobs become `unverified` and are never retried automatically
- [ ] Extension disconnect during a job: read-only → requeued once on reconnect; side-effect → `unverified`
- [ ] `queue list|show <id>|cancel <id>` (cancel only `queued` jobs); readable text views
- [ ] One real end-to-end job to prove the path: internal extension `ping` tool (returns extension version + tab count), exposed as `robber extension ping`

### Pairing (mutual)
- [ ] `robber extension pair` prints a short one-time code (valid 10 min, single use); user pastes it into the extension popup
- [ ] Extension sends the code once; service replies with a long-lived random secret; extension stores it in `chrome.storage.local` (prefixed key), service stores it in the state dir (file 600)
- [ ] Every connection: mutual challenge–response (HMAC over nonces from both sides). Extension proves the secret to the service AND the service proves it to the extension; secret never sent after pairing
- [ ] Until authenticated: service sends the socket no jobs, `service status` shows `connected, not paired` (or `auth failed`), extension executes nothing except the pairing exchange
- [ ] Extension refuses to act for a service that fails its proof (badge/popup shows it)
- [ ] `robber extension unpair` revokes the secret; the extension must pair again
- [ ] `doctor` gains a `paired` check with a fix (`robber extension pair`)
- [ ] Origin pinning stays as an extra layer
- [ ] Version bump to 0.3.0 (protocol change); SPEC.md and COMMANDS.md updated (queue moved here from 06; new commands)
- [ ] Verified live: user pairs real Chrome, `robber extension ping` returns through the queue
