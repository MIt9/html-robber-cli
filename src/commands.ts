import { configCommand } from "./config";
import { serviceCommand } from "./ctl";

// One table drives dispatch, --help, --help --json, argument validation and the COMMANDS.md parity test.
export type Opt = { type: "string" | "boolean"; description: string; values?: readonly string[]; default?: string | boolean };
export type Arg = { name: string; description: string; required?: boolean; variadic?: boolean };
export type Ctx = { args: string[]; opts: Record<string, unknown> };
export type Cmd = {
  description: string;
  args?: Arg[];
  options?: Record<string, Opt>;
  sideEffect: "none" | "nav" | "confirm" | "local";
  output: string;
  examples: string[];
  hidden?: boolean;
  run: (c: Ctx) => unknown;
};

const KEY_ARG: Arg = { name: "key", description: "Config key (port)" };

export const COMMANDS: Record<string, Cmd> = {
  "service start": {
    description: "Start the local service in the background (no-op if already running)",
    sideEffect: "local", output: "Service status; alreadyRunning:true when it was running", examples: ["robber service start"],
    run: () => serviceCommand("start"),
  },
  "service stop": {
    description: "Stop the local service",
    sideEffect: "local", output: "{stopped}", examples: ["robber service stop"],
    run: () => serviceCommand("stop"),
  },
  "service status": {
    description: "Show whether the service runs, its port, version and extension connection",
    sideEffect: "none", output: "{running, port, version, connected, ...}; portInUse:true when a foreign process holds the port", examples: ["robber service status"],
    run: () => serviceCommand("status"),
  },
  "service run": {
    description: "Run the service in the foreground (used by `service start`)",
    sideEffect: "local", output: "Runs until stopped", examples: ["robber service run"], hidden: true,
    run: () => serviceCommand("run"),
  },
  "config get": {
    description: "Show config values with their source (env, config, default)",
    args: [KEY_ARG], sideEffect: "none", output: "{port:{value,source}}", examples: ["robber config get", "robber config get port"],
    run: ({ args }) => configCommand("get", args),
  },
  "config set": {
    description: "Set a config value in the state dir config file",
    args: [{ ...KEY_ARG, required: true }, { name: "value", description: "New value", required: true }],
    sideEffect: "local", output: "All config values after the change", examples: ["robber config set port 47900"],
    run: ({ args }) => configCommand("set", args),
  },
  "config unset": {
    description: "Remove a config value so the default (or env) applies",
    args: [{ ...KEY_ARG, required: true }], sideEffect: "local", output: "All config values after the change", examples: ["robber config unset port"],
    run: ({ args }) => configCommand("unset", args),
  },
};

// Longest command key matching the leading words.
export function resolve(words: string[]): { key: string; rest: string[] } | null {
  for (let n = Math.min(3, words.length); n > 0; n--) {
    const key = words.slice(0, n).join(" ");
    if (Object.hasOwn(COMMANDS, key)) return { key, rest: words.slice(n) };
  }
  return null;
}

export const groupOf = (prefix: string) => Object.keys(COMMANDS).filter((k) => k.startsWith(prefix + " ") && !COMMANDS[k]!.hidden);
