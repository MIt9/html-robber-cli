import { expect, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { cli, tmpDir } from "./helpers";

test("config get shows default port 47891", async () => {
  const r = await cli(["config", "get"], { ROBBER_HOME: tmpDir() });
  expect(r.code).toBe(0);
  expect(r.json.port).toEqual({ value: 47891, source: "default" });
});

test("set/unset port; file is 600, dir is 700; env wins", async () => {
  const dir = join(tmpDir(), "state");
  const env = { ROBBER_HOME: dir };
  expect((await cli(["config", "set", "port", "50001"], env)).json.port).toEqual({ value: 50001, source: "config" });
  expect(statSync(join(dir, "config.json")).mode & 0o777).toBe(0o600);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect((await cli(["config", "get"], { ...env, ROBBER_PORT: "50002" })).json.port).toEqual({ value: 50002, source: "env" });
  expect((await cli(["config", "unset", "port"], env)).json.port).toEqual({ value: 47891, source: "default" });
});

test("invalid key or port -> USAGE exit 2", async () => {
  const env = { ROBBER_HOME: tmpDir() };
  expect((await cli(["config", "set", "port", "80"], env)).code).toBe(2);
  expect((await cli(["config", "set", "port", "abc"], env)).code).toBe(2);
  expect((await cli(["config", "set", "colour", "red"], env)).code).toBe(2);
  expect((await cli(["config", "set", "port"], env)).code).toBe(2);
});
