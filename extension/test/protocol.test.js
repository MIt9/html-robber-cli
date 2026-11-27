// Run by `bun test` (not shipped: readDir skips extension/test).
import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
const p = require("../protocol.js");

// Independent reference: node crypto, same transcript `label|port|extNonce|svcNonce` as SPEC.md.
const mac = (key, label, port, ne, ns) => createHmac("sha256", key).update(`${label}|${port}|${ne}|${ns}`).digest("hex");
const NE = "a".repeat(32), NS = "b".repeat(32), PORT = 50000, SECRET = "c".repeat(64), CODE = "ABCDEFGHJKLMNPQR";
const st = (o = {}) => ({ version: "0.3.0", port: PORT, nonce: NE, secret: null, code: null, ns: null, trusted: false, authed: false, blocked: false, ...o });

test("port: integer 1024-65535, default 47891, ws url ends in /ext", () => {
  expect(p.parsePort("50000")).toBe(50000);
  expect(p.parsePort(80)).toBeNull();
  expect(p.parsePort("12ab")).toBeNull();
  expect(p.wsUrl(undefined)).toBe("ws://127.0.0.1:47891/ext");
  expect(p.wsUrl(50001)).toBe("ws://127.0.0.1:50001/ext");
});

test("compatible = same major.minor", () => {
  expect(p.compatible("0.2.0", "0.2.9")).toBe(true);
  expect(p.compatible("0.2.0", "0.3.0")).toBe(false);
  expect(p.compatible(undefined, "0.2.0")).toBe(false);
});

test("pairing code: 16 chars of the unambiguous alphabet, dashes/spaces/case ignored", () => {
  expect(p.normCode("abcd-efgh-jklm-npqr")).toBe(CODE);
  expect(p.normCode(" ABCD EFGH JKLM NPQR ")).toBe(CODE);
  expect(p.normCode("ABCD-EFGH-JKLM-NPQ0")).toBeNull(); // 0 not in alphabet
  expect(p.normCode("ABCD")).toBeNull();
  expect(p.newNonce()).toMatch(/^[0-9a-f]{32}$/);
  expect(p.newNonce()).not.toBe(p.newNonce());
});

describe("handshake", () => {
  test("hello carries version + fresh nonce", () => {
    expect(p.helloMsg(st(), "id")).toEqual({ type: "hello", version: "0.3.0", extensionId: "id", nonce: NE });
  });

  test("paired service with a valid proof: extension trusts it and proves itself; never sends the secret", async () => {
    const fx = await p.onServerMessage({ type: "hello", version: "0.3.1", nonce: NS, paired: true, proof: mac(SECRET, "svc", PORT, NE, NS) }, st({ secret: SECRET }));
    expect(fx.state).toMatchObject({ trusted: true, authed: false, ns: NS, blocked: false });
    expect(fx.send).toEqual({ type: "auth", proof: mac(SECRET, "ext", PORT, NE, NS) });
    expect(JSON.stringify(fx)).not.toContain(SECRET);
    expect(fx.set.robber_auth).toBe("proving");
  });

  test("forged service: wrong proof, proof for another port (relay), or no proof -> not trusted, nothing sent", async () => {
    for (const proof of [mac("d".repeat(64), "svc", PORT, NE, NS), mac(SECRET, "svc", PORT + 1, NE, NS), mac(SECRET, "ext", PORT, NE, NS), undefined, "zz"]) {
      const fx = await p.onServerMessage({ type: "hello", version: "0.3.0", nonce: NS, paired: true, proof }, st({ secret: SECRET }));
      expect(fx.state.trusted).toBe(false);
      expect(fx.send).toBeUndefined();
      expect(fx.set.robber_auth).toBe("bad_service");
      expect(fx.badge).toBe("!");
    }
  });

  test("ready counts only after the service proved itself", async () => {
    expect((await p.onServerMessage({ type: "ready" }, st({ trusted: true }))).state).toEqual({ authed: true });
    expect((await p.onServerMessage({ type: "ready" }, st())).state?.authed).toBeUndefined();
  });

  test("tool calls run only when authenticated and version-compatible", async () => {
    const call = { id: 7, tool: "ping", args: {} };
    expect(await p.onServerMessage(call, st({ trusted: true, authed: true }))).toEqual({ run: { id: 7, tool: "ping", args: {} } });
    expect(await p.onServerMessage(call, st())).toEqual({ send: { id: 7, error: "not_authenticated" } });
    expect(await p.onServerMessage(call, st({ trusted: true, authed: false }))).toEqual({ send: { id: 7, error: "not_authenticated" } });
    expect(await p.onServerMessage(call, st({ authed: true, trusted: true, blocked: true }))).toEqual({ send: { id: 7, error: "version_mismatch" } });
  });

  test("reload / resume obeyed only from a service that proved itself", async () => {
    expect(await p.onServerMessage({ type: "reload" }, st({ trusted: true }))).toEqual({ reload: true });
    expect(await p.onServerMessage({ type: "reload" }, st())).toEqual({});
    expect(await p.onServerMessage({ type: "resume" }, st())).toEqual({});
  });

  test("version mismatch: blocked; reject from a proven service still allows reload", async () => {
    const fx = await p.onServerMessage({ type: "reject", reason: "version_mismatch", serverVersion: "0.4.0", nonce: NS, paired: true, proof: mac(SECRET, "svc", PORT, NE, NS) }, st({ secret: SECRET }));
    expect(fx).toMatchObject({ badge: "!", state: { blocked: true, trusted: true }, set: { robber_rejected: { reason: "version_mismatch", serverVersion: "0.4.0" } } });
    expect(fx.send).toBeUndefined();
    const h = await p.onServerMessage({ type: "hello", version: "0.4.0", nonce: NS, paired: false }, st());
    expect(h.state.blocked).toBe(true);
  });

  test("a service that sends no proof is unproven: badge !", async () => {
    const fx = await p.onServerMessage({ type: "hello", version: "0.3.0", paired: true }, st({ secret: SECRET }));
    expect(fx).toMatchObject({ badge: "!", state: { trusted: false }, set: { robber_auth: "no_proof" } });
  });

  test("unpaired states are reported, not acted on", async () => {
    expect((await p.onServerMessage({ type: "hello", version: "0.3.0", nonce: NS, paired: false }, st({ secret: SECRET }))).set.robber_auth).toBe("service_unpaired");
    expect((await p.onServerMessage({ type: "hello", version: "0.3.0", nonce: NS, paired: true, proof: "00" }, st())).set.robber_auth).toBe("not_paired");
    expect(await p.onServerMessage({ type: "ping" }, st())).toEqual({ send: { type: "pong" } });
  });
});

describe("pairing", () => {
  test("code is never sent: extension sends an HMAC keyed by the code", async () => {
    const fx = await p.onServerMessage({ type: "hello", version: "0.3.0", nonce: NS, paired: false }, st({ code: CODE }));
    expect(fx.send).toEqual({ type: "pair", proof: mac(CODE, "pair-ext", PORT, NE, NS) });
    expect(JSON.stringify(fx)).not.toContain(CODE);
  });

  test("paired: service proof checked, secret decrypted from the box and stored", async () => {
    const raw = Buffer.from(SECRET, "hex"), ks = Buffer.from(mac(CODE, "pair-key", PORT, NE, NS), "hex");
    const box = Buffer.from(raw.map((b, i) => b ^ ks[i])).toString("hex");
    const fx = await p.onServerMessage({ type: "paired", proof: mac(CODE, "pair-svc", PORT, NE, `${NS}|${box}`), box }, st({ code: CODE, ns: NS }));
    expect(fx).toMatchObject({ consumeCode: true, state: { secret: SECRET, trusted: true, authed: true, code: null }, set: { robber_secret: SECRET, robber_auth: "ok" } });
  });

  test("paired from a service that does not know the code: rejected, no secret stored", async () => {
    const fx = await p.onServerMessage({ type: "paired", proof: mac("ZZZZZZZZZZZZZZZZ", "pair-svc", PORT, NE, NS), box: "00".repeat(32) }, st({ code: CODE, ns: NS }));
    expect(fx.set.robber_auth).toBe("bad_service");
    expect(fx.set.robber_secret).toBeUndefined();
    expect(fx.state.trusted).toBeFalsy();
  });

  test("paired with a tampered box (proof made over another box): rejected, no secret stored", async () => {
    const box = "11".repeat(32), other = "22".repeat(32);
    for (const proof of [mac(CODE, "pair-svc", PORT, NE, `${NS}|${box}`), mac(CODE, "pair-svc", PORT, NE, NS)]) {
      const fx = await p.onServerMessage({ type: "paired", proof, box: other }, st({ code: CODE, ns: NS }));
      expect(fx.set.robber_auth).toBe("bad_service");
      expect(fx.set.robber_secret).toBeUndefined();
    }
  });

  test("pairFailed consumes the code", async () => {
    expect(await p.onServerMessage({ type: "pairFailed", reason: "bad_code" }, st({ code: CODE, ns: NS }))).toMatchObject({ consumeCode: true, state: { code: null }, set: { robber_auth: "pair_failed" } });
  });
});

describe("tool queue (one tool at a time for the whole worker)", () => {
  const setup = () => {
    const ran = [], sent = [], gates = [];
    const tq = p.toolQueue(async (call) => { ran.push(call.id); await new Promise((r) => gates.push(r)); return { id: call.id, result: true }; }, (sock, r) => sent.push([sock, r.id]));
    const flush = () => new Promise((r) => setTimeout(r, 5));
    return { tq, ran, sent, gates, flush };
  };

  test("calls from different sockets never overlap", async () => {
    const { tq, ran, sent, gates, flush } = setup();
    tq.push("A", { id: 1 }); tq.push("B", { id: 2 });
    await flush();
    expect(ran).toEqual([1]); // B waits for A's tool even though A is another socket
    gates.shift()(); await flush();
    expect(ran).toEqual([1, 2]);
    gates.shift()(); await flush();
    expect(sent).toEqual([["A", 1], ["B", 2]]);
  });

  test("a dropped (closed/revoked) socket's not-yet-started calls never run; a running one is not answered on it", async () => {
    const { tq, ran, sent, gates, flush } = setup();
    tq.push("A", { id: 1 }); tq.push("A", { id: 2 }); tq.push("B", { id: 3 });
    await flush();
    tq.drop("A");
    gates.shift()(); await flush();
    expect(ran).toEqual([1, 3]); // 2 dropped
    gates.shift()(); await flush();
    expect(sent).toEqual([["B", 3]]);
  });
});

test("fast reconnect: 1s, 2s, 5s, then backoff capped at 30s", () => {
  expect([0, 1, 2, 3, 4, 5, 9].map(p.retryDelay)).toEqual([1000, 2000, 5000, 10000, 20000, 30000, 30000]);
});
