import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COMMANDS } from "../src/commands";
import { chooseFormat } from "../src/text";
import { cli, ROOT, tmpDir } from "./helpers";

describe("output format", () => {
  test("priority: flag > env > tty", () => {
    expect(chooseFormat({ json: true, text: false }, {}, true)).toBe("json");
    expect(chooseFormat({ json: false, text: true }, {}, false)).toBe("text");
    expect(chooseFormat({ json: false, text: false }, { ROBBER_CLI_FORMAT: "text" }, false)).toBe("text");
    expect(chooseFormat({ json: false, text: false }, { ROBBER_CLI_FORMAT: "json" }, true)).toBe("json");
    expect(chooseFormat({ json: false, text: false }, {}, true)).toBe("text");
    expect(chooseFormat({ json: false, text: false }, {}, false)).toBe("json");
  });

  test("--json and --text together -> USAGE, exit 2", async () => {
    const r = await cli(["config", "get", "--json", "--text"], { ROBBER_HOME: tmpDir() });
    expect(r.code).toBe(2);
    expect(r.errJson.error.code).toBe("USAGE");
  });

  test("piped output is JSON, --text forces text", async () => {
    const env = { ROBBER_HOME: tmpDir() };
    expect((await cli(["config", "get"], env)).json.port.value).toBeNumber();
    const t = await cli(["config", "get", "--text"], env);
    expect(t.json).toBeUndefined();
    expect(t.out).toContain("port");
  });

  test("errors: JSON on stderr when piped, text with Error:/Hint: when --text", async () => {
    const j = await cli(["nope"]);
    expect(j.code).toBe(2);
    expect(j.errJson.error.code).toBe("USAGE");
    const t = await cli(["nope", "--text"]);
    expect(t.code).toBe(2);
    expect(t.err).toContain("Error:");
    expect(t.err).toContain("Hint:");
  });
});

describe("help", () => {
  test("top-level help lists commands, --json is structured", async () => {
    const t = await cli(["--help", "--text"]);
    expect(t.code).toBe(0);
    expect(t.out).toContain("service start");
    const j = await cli(["--help", "--json"]);
    expect(Object.keys(j.json.commands)).toContain("config set");
  });

  test("command help shows args, options, side effect, examples", async () => {
    const j = await cli(["config", "set", "--help", "--json"]);
    expect(j.json.command).toBe("config set");
    expect(j.json.sideEffect).toBeString();
    expect(j.json.examples.length).toBeGreaterThan(0);
    const t = await cli(["help", "service", "status", "--text"]);
    expect(t.out).toContain("robber service status");
  });

  test("group help: `robber service --help` lists its commands", async () => {
    const j = await cli(["service", "--help", "--json"]);
    expect(Object.keys(j.json.commands).sort()).toEqual(["service resume", "service start", "service status", "service stop"]);
  });

  test("bare `robber` and bare group show help, exit 0", async () => {
    const bare = await cli(["--json"]);
    expect(bare.code).toBe(0);
    expect(bare.json.commands).toBeDefined();
    const grp = await cli(["service", "--json"]);
    expect(grp.code).toBe(0);
    expect(grp.json.group).toBe("service");
  });

  test("unknown help path -> USAGE", async () => {
    expect((await cli(["help", "zzz"])).code).toBe(2);
  });
});

describe("command table", () => {
  test("every command, arg and option has a description and an example", () => {
    for (const [name, c] of Object.entries(COMMANDS)) {
      expect(c.description, name).toBeTruthy();
      expect(c.output, name).toBeTruthy();
      expect(c.examples.length, name).toBeGreaterThan(0);
      for (const a of c.args ?? []) expect(a.description, `${name} ${a.name}`).toBeTruthy();
      for (const [f, o] of Object.entries(c.options ?? {})) expect((o as { description: string }).description, `${name} --${f}`).toBeTruthy();
    }
  });

  test("network commands validate filters and reject raw summaries", async () => {
    expect(Object.keys(COMMANDS)).toEqual(expect.arrayContaining(["net record start", "net record stop", "net show"]));
    const badFilter = await cli(["net", "record", "start", "--filter", "xhr,beacon"]);
    expect(badFilter.code).toBe(2);
    expect(badFilter.errJson.error.code).toBe("USAGE");
    const conflicting = await cli(["net", "show", "--raw", "--summary"]);
    expect(conflicting.code).toBe(2);
    expect(conflicting.errJson.error.code).toBe("USAGE");
  });

  // COMMANDS.md rows look like: | `service start\|stop` | ... | <status> |
  test("parity with COMMANDS.md", () => {
    const md = readFileSync(join(ROOT, "COMMANDS.md"), "utf8");
    const rows = md.split("\n").filter((l) => l.startsWith("| `"));
    const documented = new Set<string>(), implemented = new Set<string>();
    for (const row of rows) {
      const cells = row.split(/(?<!\\)\|/).map((c) => c.trim());
      const head = cells[1]!.match(/^`([^`]+)`/)![1]!.replace(/\\\|/g, "|");
      const words = head.split(" ").filter((w) => !w.startsWith("<") && !w.startsWith("[") && !w.startsWith("\""));
      const last = words.pop()!;
      const names = last.split("|").map((v) => [...words, v].join(" "));
      const status = cells[cells.length - 2]!;
      for (const n of names) { documented.add(n); if (status === "implemented" || status === "verified") implemented.add(n); }
    }
    for (const name of Object.keys(COMMANDS)) expect(documented.has(name), `${name} missing in COMMANDS.md`).toBe(true);
    for (const name of implemented) expect(Object.hasOwn(COMMANDS, name), `${name} marked implemented but not in table`).toBe(true);
  });
});
