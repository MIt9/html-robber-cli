// Extension-side registry: new CLIs register their own tools instead of forking background.js.
import { CliError } from "../errors";
import type { Profile, ToolCtx, ToolDef } from "./types";

export function defineTool(def: ToolDef): ToolDef {
  if (typeof def.name !== "string" || !/^[a-z][a-z0-9_.]{1,63}$/.test(def.name)) throw new CliError("USAGE", "tool name must be a lowercase slug");
  if (typeof def.description !== "string" || !def.description.trim()) throw new CliError("USAGE", "tool description is required");
  if (!["none", "nav", "confirm", "local"].includes(def.sideEffect)) throw new CliError("USAGE", "tool sideEffect must be none, nav, confirm or local");
  if (typeof def.handler !== "function") throw new CliError("USAGE", "tool handler must be a function");
  return def;
}

export type Registry = {
  names: () => string[];
  run: (name: string, args: Record<string, unknown>, ctx: ToolCtx) => Promise<unknown>;
};

export function createRegistry(defs: ToolDef[]): Registry {
  const map = new Map<string, ToolDef>();
  for (const def of defs) {
    const tool = defineTool(def);
    if (map.has(tool.name)) throw new CliError("USAGE", `duplicate tool: ${tool.name}`);
    map.set(tool.name, tool);
  }
  return {
    names: () => [...map.keys()].sort(),
    run: async (name, args, ctx: ToolCtx) => {
      const tool = map.get(name);
      if (!tool) throw new CliError("NOT_FOUND", `Unknown tool: ${name}`);
      if (!ctx?.profile) throw new CliError("USAGE", "tool context needs a validated profile");
      try { return await tool.handler(args ?? {}, ctx); }
      catch (e) {
        if (e instanceof CliError) throw e;
        throw new CliError("EXTENSION_ERROR", `Tool ${name} failed: ${(e as Error)?.message ?? e}`);
      }
    },
  };
}

/** Minimal profile view safe to pass into a browser worker (no host strings beyond patterns). */
export function browserProfile(profile: Profile) {
  return {
    name: profile.name,
    sessionPattern: profile.session.pattern,
    loginMarkers: profile.session.loginMarkers,
    selectors: profile.selectors,
    sensitiveKeys: profile.sensitiveKeys,
  };
}
