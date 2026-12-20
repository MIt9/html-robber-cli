#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { COMMANDS, groupOf, resolve } from "./commands";
import { VERSION } from "./config";
import { CliError, usage } from "./errors";
import { help, Raw } from "./help";
import { chooseFormat, errorText, globalFlags, renderText, type Format } from "./text";

async function main(argv: string[], json: boolean): Promise<{ key: string; value: unknown }> {
  if (argv.length === 1 && argv[0] === "--version") return { key: "version", value: { version: VERSION } };
  const bareGroup = argv.length > 0 && !resolve(argv) && groupOf(argv.join(" ")).length > 0;
  if (!argv.length || bareGroup || argv[0] === "help" || argv.includes("--help") || argv.includes("-h")) {
    const words = (argv[0] === "help" ? argv.slice(1) : argv).filter((a) => a !== "--help" && a !== "-h");
    return { key: "help", value: help(words, json) };
  }
  const r = resolve(argv);
  if (!r) {
    const words = argv.filter((a) => !a.startsWith("-"));
    return usage(`Unknown command: ${argv.join(" ") || "(empty)"}`, groupOf(words[0] ?? "").length ? `Run \`robber ${words[0]} --help\`.` : undefined);
  }
  const cmd = COMMANDS[r.key]!;
  let parsed;
  try {
    parsed = parseArgs({ args: r.rest, options: Object.fromEntries(Object.entries(cmd.options ?? {}).map(([n, o]) => [n, { type: o.type, ...(o.multiple && { multiple: true }), ...(o.default !== undefined && { default: o.default }) }])), allowPositionals: true, strict: true });
  } catch (e: any) { return usage(e.message, `Run \`robber ${r.key} --help\`.`); }
  const spec = cmd.args ?? [];
  const min = spec.filter((a) => a.required).length, variadic = spec.some((a) => a.variadic);
  if (parsed.positionals.length < min || (!variadic && parsed.positionals.length > spec.length)) usage(`Wrong arguments for \`robber ${r.key}\``, `Usage: robber ${r.key} ${spec.map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`)).join(" ")}`);
  for (const [n, o] of Object.entries(cmd.options ?? {})) {
    const v = parsed.values[n];
    if (o.values && v !== undefined && !o.values.includes(String(v))) usage(`--${n} must be one of ${o.values.join(", ")}`);
  }
  return { key: r.key, value: await cmd.run({ args: parsed.positionals, opts: parsed.values }) };
}

if (import.meta.main) {
  const flags = globalFlags(Bun.argv.slice(2));
  try {
    const fmt = chooseFormat(flags, process.env, !!process.stdout.isTTY);
    const r = await main(flags.rest, fmt === "json");
    const v = r.value instanceof Raw ? r.value.text : fmt === "json" ? JSON.stringify(r.value) : renderText(r.key, r.value);
    console.log(v);
  } catch (e) {
    const err = e instanceof CliError ? e : new CliError("INTERNAL", String((e as Error)?.message ?? e));
    // Same rule as success output (stdout TTY), so an agent piping stdout always gets JSON errors.
    let fmt: Format = process.stdout.isTTY ? "text" : "json";
    try { fmt = chooseFormat(flags, process.env, !!process.stdout.isTTY); } catch { /* both flags: keep terminal default */ }
    console.error(fmt === "text" ? errorText(err) : JSON.stringify(err.toJSON()));
    process.exitCode = err.exit;
  }
}
