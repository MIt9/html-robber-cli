import { expect, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { cli, tmpDir } from "./helpers";
import { configCommand } from "../src/config";

test("config get shows default port 47891", () => {
  const oldHome = process.env.ROBBER_HOME, oldPort = process.env.ROBBER_PORT;
  try {
    process.env.ROBBER_HOME = tmpDir(); delete process.env.ROBBER_PORT;
    expect(configCommand("get", []).port).toEqual({ value: 47891, source: "default" });
  } finally { if (oldHome === undefined) delete process.env.ROBBER_HOME; else process.env.ROBBER_HOME = oldHome; if (oldPort === undefined) delete process.env.ROBBER_PORT; else process.env.ROBBER_PORT = oldPort; }
});

test("set/unset port; file is 600, dir is 700; env wins", () => {
  const dir = join(tmpDir(), "state");
  const oldHome = process.env.ROBBER_HOME, oldPort = process.env.ROBBER_PORT;
  try {
    process.env.ROBBER_HOME = dir; delete process.env.ROBBER_PORT;
    expect(configCommand("set", ["port", "50001"]).port).toEqual({ value: 50001, source: "config" });
    expect(statSync(join(dir, "config.json")).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    process.env.ROBBER_PORT = "50002";
    expect(configCommand("get", []).port).toEqual({ value: 50002, source: "env" });
    delete process.env.ROBBER_PORT;
    expect(configCommand("unset", ["port"]).port).toEqual({ value: 47891, source: "default" });
  } finally { if (oldHome === undefined) delete process.env.ROBBER_HOME; else process.env.ROBBER_HOME = oldHome; if (oldPort === undefined) delete process.env.ROBBER_PORT; else process.env.ROBBER_PORT = oldPort; }
});

test("invalid key or port -> USAGE exit 2", async () => {
  const env = { ROBBER_HOME: tmpDir() };
  expect((await cli(["config", "set", "port", "80"], env)).code).toBe(2);
  expect((await cli(["config", "set", "port", "abc"], env)).code).toBe(2);
  expect((await cli(["config", "set", "colour", "red"], env)).code).toBe(2);
  expect((await cli(["config", "set", "port"], env)).code).toBe(2);
});
