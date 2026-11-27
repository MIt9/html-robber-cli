// Run by `bun test` (not shipped: readDir skips extension/test).
import { expect, test } from "bun:test";
const p = require("../protocol.js");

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

test("server messages: hello ok / mismatch, reject, resume, reload, ping", () => {
  expect(p.onServerMessage({ type: "ping" }, "0.2.0")).toEqual({ reply: { type: "pong" } });
  expect(p.onServerMessage({ type: "hello", version: "0.2.3" }, "0.2.0")).toMatchObject({ set: { robber_serverVersion: "0.2.3" }, remove: ["robber_rejected"] });
  expect(p.onServerMessage({ type: "hello", version: "0.3.0" }, "0.2.0")).toMatchObject({ block: true, badge: "!" });
  const rej = p.onServerMessage({ type: "reject", reason: "version_mismatch", serverVersion: "0.3.0" }, "0.2.0");
  expect(rej).toMatchObject({ block: true, badge: "!", set: { robber_rejected: { reason: "version_mismatch", serverVersion: "0.3.0" } } });
  expect(p.onServerMessage({ type: "resume" }, "0.2.0")).toEqual({ remove: ["robber_halted"] });
  expect(p.onServerMessage({ type: "reload" }, "0.2.0")).toEqual({ reload: true });
  expect(p.onServerMessage({ id: 1, tool: "x" }, "0.2.0")).toEqual({ dispatch: true });
});
