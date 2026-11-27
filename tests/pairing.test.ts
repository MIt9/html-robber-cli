import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { PairCode, PAIR_TTL_MS } from "../src/pair";
import { fakeExt, pairedExt, sleep, startSvc, until } from "./helpers";

const status = async (svc: any) => (await svc.run("service", "status")).json;

describe("PairCode", () => {
  test("16-char code shown in groups, single use, 10 min TTL, burned after 5 wrong tries", () => {
    let now = 1_000;
    const pc = new PairCode(() => now);
    const c = pc.issue();
    expect(c.code).toMatch(/^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){3}$/);
    expect(c.expiresAt).toBe(1_000 + PAIR_TTL_MS);
    expect(PAIR_TTL_MS).toBe(10 * 60_000);
    const key = c.code.replace(/-/g, "");
    expect(pc.take((k) => k === key)).toBe("ok");
    expect(pc.take((k) => k === key)).toBe("none"); // single use

    pc.issue(); now += PAIR_TTL_MS + 1;
    expect(pc.take(() => true)).toBe("expired");

    pc.issue();
    for (let i = 0; i < 4; i++) expect(pc.take(() => false)).toBe("bad");
    expect(pc.take(() => false)).toBe("burned");
    expect(pc.take(() => true)).toBe("none");
  });
});

describe("pairing over /ext", () => {
  test("pair -> secret stored on both sides (file 600), never on the wire; code single use; reconnect authenticates by challenge", async () => {
    const svc = await startSvc();
    try {
      const pr = await svc.run("extension", "pair");
      expect(pr.json.code).toMatch(/^[A-Z2-9]{4}-/);
      expect(Date.parse(pr.json.expiresAt)).toBeGreaterThan(Date.now() + 9 * 60_000);
      expect((await svc.run("extension", "pair", "--text")).out).toContain("popup");
      const code = (await svc.run("extension", "pair")).json.code; // a new code replaces the previous one
      expect((await fakeExt(svc.port, { code: pr.json.code })).stored.robber_auth).toBe("pair_failed");

      const e = await fakeExt(svc.port, { code });
      expect(e.stored.robber_auth).toBe("ok");
      const secret = e.st.secret as string;
      expect(secret).toMatch(/^[0-9a-f]{64}$/);
      const file = join(svc.dir, "ext-secret");
      expect(readFileSync(file, "utf8").trim()).toBe(secret);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const wire = JSON.stringify([e.sent, e.received]);
      expect(wire).not.toContain(secret);
      expect(wire).not.toContain(code.replace(/-/g, ""));
      expect(await status(svc)).toMatchObject({ connected: true, paired: true, authenticated: true, auth: "ok" });
      expect((await svc.run("service", "status", "--text")).out).toContain("paired");
      e.close();

      const again = await fakeExt(svc.port, { code }); // code was single use
      expect(again.stored.robber_auth).toBe("pair_failed");
      again.close();

      const re = await fakeExt(svc.port, { secret });
      expect(re.stored.robber_auth).toBe("ok");
      expect(JSON.stringify([re.sent, re.received])).not.toContain(secret);
      expect((await status(svc)).authenticated).toBe(true);
      re.close();
    } finally { await svc.stop(); }
  });

  test("forged extension (right Origin, wrong or no secret) gets no jobs; status says auth failed / not paired", async () => {
    const svc = await startSvc();
    try {
      const real = await pairedExt(svc);
      real.close();
      await until(async () => (await status(svc)).connected === false);

      const wrong = await fakeExt(svc.port, { secret: "e".repeat(64) });
      // the real service's proof does not verify with the wrong secret, so the forged ext does not even answer
      expect(wrong.stored.robber_auth).toBe("bad_service");
      wrong.close();

      // a forged ext that skips verification and sends a made-up proof
      const f = await fakeExt(svc.port, { version: null });
      const hello = new Promise<any>((r) => f.ws.addEventListener("message", (ev) => { const m = JSON.parse(String(ev.data)); if (m.type === "hello") r(m); }));
      f.ws.send(JSON.stringify({ type: "hello", version: (await status(svc)).version, nonce: "1".repeat(32) }));
      expect((await hello).paired).toBe(true);
      f.ws.send(JSON.stringify({ type: "auth", proof: "0".repeat(64) }));
      await until(() => f.received.some((m) => m.type === "authFailed"));
      expect(await status(svc)).toMatchObject({ connected: true, authenticated: false, auth: "failed" });
      expect((await svc.run("service", "status", "--text")).out).toContain("auth failed");
      const ping = await svc.run("extension", "ping");
      expect(ping.code).toBe(4);
      expect(ping.errJson.error.code).toBe("NOT_CONNECTED");
      expect(f.received.some((m) => m.tool)).toBe(false);
      f.close();

      const none = await fakeExt(svc.port);
      expect(none.stored.robber_auth).toBe("not_paired");
      expect(await status(svc)).toMatchObject({ connected: true, authenticated: false });
      expect((await svc.run("service", "status", "--text")).out).toContain("not paired");
      none.close();
    } finally { await svc.stop(); }
  });

  test("relay: an extension whose transcript names another port does not authenticate", async () => {
    const svc = await startSvc();
    try {
      const p = await pairedExt(svc), secret = p.st.secret;
      p.close();
      await until(async () => (await status(svc)).connected === false);
      const relayed = await fakeExt(svc.port, { secret, transcriptPort: svc.port + 1 });
      expect(relayed.stored.robber_auth).toBe("bad_service");
      expect((await status(svc)).authenticated).toBe(false);
    } finally { await svc.stop(); }
  });

  test("an unauthenticated newcomer does not replace the authenticated extension", async () => {
    const svc = await startSvc();
    try {
      const real = await pairedExt(svc);
      const intruder = await fakeExt(svc.port);
      expect(intruder.stored.robber_auth).toBe("not_paired");
      expect((await status(svc)).authenticated).toBe(true);
      expect((await svc.run("extension", "ping")).json.tabs).toBe(3);
      expect(real.calls.length).toBe(1);
      intruder.close(); real.close();
    } finally { await svc.stop(); }
  });

  test("5 wrong pairing proofs burn the code", async () => {
    const svc = await startSvc();
    try {
      const code = (await svc.run("extension", "pair")).json.code as string;
      for (let i = 0; i < 5; i++) (await fakeExt(svc.port, { code: "ZZZZ-ZZZZ-ZZZZ-ZZZZ" })).close();
      expect((await fakeExt(svc.port, { code })).stored.robber_auth).toBe("pair_failed");
      expect(existsSync(join(svc.dir, "ext-secret"))).toBe(false);
    } finally { await svc.stop(); }
  });

  test("unpair revokes the secret: the old extension can no longer authenticate", async () => {
    const svc = await startSvc();
    try {
      const e = await pairedExt(svc);
      let closed = false;
      e.ws.addEventListener("close", () => (closed = true));
      const u = await svc.run("extension", "unpair");
      expect(u.json.unpaired).toBe(true);
      await until(() => closed);
      expect(existsSync(join(svc.dir, "ext-secret"))).toBe(false);
      const old = await fakeExt(svc.port, { secret: e.st.secret });
      expect(old.stored.robber_auth).toBe("service_unpaired");
      expect(await status(svc)).toMatchObject({ paired: false, authenticated: false });
      expect((await svc.run("extension", "ping")).code).toBe(4);
      old.close();
    } finally { await svc.stop(); }
  });

  test("doctor: paired check fails with `robber extension pair` fix, passes once paired", async () => {
    const svc = await startSvc();
    try {
      const d = await svc.run("doctor");
      const c = d.json.checks.find((x: any) => x.name === "paired");
      expect(c.ok).toBe(false);
      expect(c.fix).toContain("robber extension pair");
      const e = await pairedExt(svc);
      await sleep(10);
      expect((await svc.run("doctor")).json.checks.find((x: any) => x.name === "paired").ok).toBe(true);
      e.close();
    } finally { await svc.stop(); }
  });
});
