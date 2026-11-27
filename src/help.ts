import { COMMANDS, groupOf, resolve, type Arg, type Cmd, type Opt } from "./commands";
import { loadCfg, VERSION } from "./config";
import { usage } from "./errors";
import { folderState } from "./ext";

export class Raw { constructor(readonly text: string) {} }

const FORMAT = "Output: readable text in a terminal, JSON when piped. Force with --json or --text, or env ROBBER_CLI_FORMAT=json|text.";
const NOTES = [
  "Ids e1../f1 come from the latest `snap` and change on every snapshot; re-run `snap` before acting.",
  "Network and site-cache output is redacted; `net show --raw` is transient and never stored.",
];
const argName = (a: Arg) => (a.required ? `<${a.name}>` : `[${a.name}]`) + (a.variadic ? "..." : "");
const optName = (n: string, o: Opt) => `--${n}${o.type === "boolean" ? "" : ` <${o.values?.join("|") ?? "value"}>`}`;
const usageLine = (key: string, c: Cmd) => `robber ${key}${(c.args ?? []).map((a) => " " + argName(a)).join("")}${c.options && Object.keys(c.options).length ? " [options]" : ""}`;
const table = (rows: [string, string][]) => { const w = Math.max(...rows.map(([a]) => a.length)); return rows.map(([a, b]) => `  ${a.padEnd(w)}  ${b}`); };
const visible = () => Object.keys(COMMANDS).filter((k) => !COMMANDS[k]!.hidden);
const list = (keys: string[]) => Object.fromEntries(keys.map((k) => [k, COMMANDS[k]!.description]));

function commandHelp(key: string, json: boolean) {
  const c = COMMANDS[key]!;
  if (json) {
    const { run: _r, hidden: _h, ...rest } = c;
    return { command: key, usage: usageLine(key, c), ...rest, args: c.args ?? [], options: c.options ?? {} };
  }
  const out = [`${usageLine(key, c)}`, "", c.description, `Side effect: ${c.sideEffect}`];
  if (c.args?.length) out.push("", "Arguments:", ...table(c.args.map((a) => [argName(a), a.description])));
  const opts = Object.entries(c.options ?? {});
  if (opts.length) out.push("", "Options:", ...table(opts.map(([n, o]) => [optName(n, o), o.description + (o.default !== undefined ? ` [default ${o.default}]` : "")])));
  out.push("", `Result: ${c.output}`, FORMAT, "", "Examples:", ...c.examples.map((e) => `  ${e}`));
  return new Raw(out.join("\n"));
}

// `robber help [words]` or `robber [words] --help`.
export function help(words: string[], json: boolean): unknown {
  if (!words.length) {
    const setup = folderState(loadCfg().dir).installed ? null : "Extension not installed: run `robber extension install` first.";
    if (json) return { usage: "robber <command> [args] [options]", version: VERSION, ...(setup && { setup }), notes: NOTES, commands: list(visible()) };
    return new Raw([`robber ${VERSION}`, "Usage: robber <command> [args] [options]", "       robber help <command>  (or <command> --help; add --json for structured help)", ...(setup ? ["", setup] : []), "", "Commands:",
      ...table(visible().map((k) => [k, COMMANDS[k]!.description])), "", ...NOTES, "", FORMAT, "Errors: Error:/Hint: on stderr in a terminal, JSON otherwise; non-zero exit code."].join("\n"));
  }
  const r = resolve(words);
  if (r && !r.rest.length) return commandHelp(r.key, json);
  const group = groupOf(words.join(" "));
  if (!group.length) return usage(`Unknown command: ${words.join(" ")}`);
  if (json) return { group: words.join(" "), commands: list(group) };
  return new Raw([`robber ${words.join(" ")} <command>`, "", "Commands:", ...table(group.map((k) => [k, COMMANDS[k]!.description])), "", `Details: robber <command> --help`].join("\n"));
}
