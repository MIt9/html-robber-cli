import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, freePort, startSvc, tmpDir } from "./helpers";

test("start -> status -> stop; state dir 700, token 600, own header", async () => {
  const svc = await startSvc();
  try {
    expect(statSync(svc.dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(svc.dir, "token")).mode & 0o777).toBe(0o600);
    expect(statSync(join(svc.dir, "service.log")).mode & 0o777).toBe(0o600);
    const s = await svc.run("service", "status");
    expect(s.code).toBe(0);
    expect(s.json).toMatchObject({ running: true, port: svc.port, connected: false });
    expect(s.json.version).toBeString();
    const res = await fetch(`http://127.0.0.1:${svc.port}/rpc`);
    expect(res.headers.get("x-robber")).toBeTruthy();
    const again = await svc.run("service", "start");
    expect(again.json.alreadyRunning).toBe(true);
  } finally { await svc.stop(); }
  expect(existsSync(join(svc.dir, "service.pid"))).toBe(false);
});

test("status when not running", async () => {
  const r = await cli(["service", "status"], { ROBBER_HOME: tmpDir(), ROBBER_PORT: String(await freePort()) });
  expect(r.code).toBe(0);
  expect(r.json.running).toBe(false);
});

test("rpc without token -> 401", async () => {
  const svc = await startSvc();
  try {
    const res = await fetch(`http://127.0.0.1:${svc.port}/rpc`, { method: "POST", body: JSON.stringify({ method: "status" }) });
    expect(res.status).toBe(401);
  } finally { await svc.stop(); }
});

test("foreign listener: start -> PORT_IN_USE exit 8 with port + hint, token never sent", async () => {
  const dir = tmpDir(), port = await freePort();
  writeFileSync(join(dir, "token"), "secret");
  const seen: (string | null)[] = [];
  const foreign = Bun.serve({ hostname: "127.0.0.1", port, fetch: (r) => { seen.push(r.headers.get("authorization")); return new Response("hi"); } });
  try {
    const env = { ROBBER_HOME: dir, ROBBER_PORT: String(port) };
    const r = await cli(["service", "start"], env);
    expect(r.code).toBe(8);
    expect(r.errJson.error.code).toBe("PORT_IN_USE");
    expect(r.errJson.error.message).toContain(String(port));
    expect(r.errJson.error.hint).toContain("robber config set port");
    expect(existsSync(join(dir, "service.pid"))).toBe(false);
    const st = await cli(["service", "status"], env);
    expect(st.json).toMatchObject({ running: false, portInUse: true });
    expect(seen.every((a) => a === null)).toBe(true);
  } finally { foreign.stop(true); }
});

test("foreign listener faking the x-robber header never gets the token", async () => {
  const dir = tmpDir(), port = await freePort();
  writeFileSync(join(dir, "token"), "a".repeat(64));
  const seen: (string | null)[] = [];
  const fake = Bun.serve({ hostname: "127.0.0.1", port, fetch: (r) => { seen.push(r.headers.get("authorization")); return new Response('{"ok":true,"result":{}}', { headers: { "x-robber": "0.1.0" } }); } });
  try {
    const r = await cli(["service", "stop"], { ROBBER_HOME: dir, ROBBER_PORT: String(port) });
    expect(r.code).toBe(8);
    expect(r.errJson.error.code).toBe("PORT_IN_USE");
    expect(seen.every((a) => a === null)).toBe(true);
  } finally { fake.stop(true); }
});

test("service run on a raw-occupied port -> PORT_IN_USE, no pidfile", async () => {
  const dir = tmpDir(), port = await freePort();
  const raw = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
  try {
    const r = await cli(["service", "run"], { ROBBER_HOME: dir, ROBBER_PORT: String(port) });
    expect(r.code).toBe(8);
    expect(existsSync(join(dir, "service.pid"))).toBe(false);
  } finally { raw.stop(true); }
});

test("second service on the same dir refuses (lock)", async () => {
  const svc = await startSvc();
  try {
    const r = await cli(["service", "run"], { ROBBER_HOME: svc.dir, ROBBER_PORT: String(await freePort()) });
    expect(r.code).toBe(1);
    expect(r.errJson.error.code).toBe("ALREADY_RUNNING");
    expect(readFileSync(join(svc.dir, "service.pid"), "utf8")).not.toBe("");
  } finally { await svc.stop(); }
});

test("empty token file is regenerated, not accepted as an empty secret", async () => {
  const dir = tmpDir(), port = await freePort();
  writeFileSync(join(dir, "token"), "");
  const env = { ROBBER_HOME: dir, ROBBER_PORT: String(port) };
  expect((await cli(["service", "start"], env)).code).toBe(0);
  try {
    expect(readFileSync(join(dir, "token"), "utf8").length).toBe(64);
    const res = await fetch(`http://127.0.0.1:${port}/rpc`, { method: "POST", body: JSON.stringify({ method: "stop" }) });
    expect(res.status).toBe(401);
  } finally { await cli(["service", "stop"], env); }
});

test("stale pidfile pointing at a live non-robber process does not block start", async () => {
  const dir = tmpDir(), port = await freePort();
  writeFileSync(join(dir, "service.pid"), String(process.pid)); // the test runner: alive, but not a robber service
  writeFileSync(join(dir, "service.port"), String(await freePort()));
  const env = { ROBBER_HOME: dir, ROBBER_PORT: String(port) };
  const r = await cli(["service", "start"], env);
  try {
    expect(r.code).toBe(0);
    expect(r.json.port).toBe(port);
  } finally { await cli(["service", "stop"], env); }
});

test("old PORT_IN_USE line in service.log does not misclassify a new failure", async () => {
  const svc = await startSvc();
  try {
    writeFileSync(join(svc.dir, "service.log"), '{"error":{"code":"PORT_IN_USE"}}\n');
    // same dir, other port: child fails on the lock (ALREADY_RUNNING), not on the port
    const r = await cli(["service", "start"], { ROBBER_HOME: svc.dir, ROBBER_PORT: String(await freePort()) });
    expect(r.errJson?.error?.code).not.toBe("PORT_IN_USE");
  } finally { await svc.stop(); }
});

test("stop when not running is not an error", async () => {
  const r = await cli(["service", "stop"], { ROBBER_HOME: tmpDir(), ROBBER_PORT: String(await freePort()) });
  expect(r.code).toBe(0);
  expect(r.json.stopped).toBe(false);
});
