// Templates for `robber kit init`. The generated CLI is a thin profile + domain commands;
// browser primitives come from robber, and kit modules are re-exported from this checkout.
import type { Profile } from "./types";

export type TemplateInput = { name: string; kitPath: string; profile: Profile };

export function renderTemplates(o: TemplateInput): Record<string, string> {
  const { name, kitPath } = o;
  return {
    "package.json": `${JSON.stringify({
      name, version: "0.1.0", private: true, type: "module",
      scripts: { test: "bun test", start: "bun src/cli.ts" },
      devDependencies: { "@types/bun": "^1.3.0", typescript: "^5.9.0" },
    }, null, 2)}\n`,
    "tsconfig.json": `${JSON.stringify({
      compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", allowImportingTsExtensions: true, noEmit: true, types: ["bun-types"] },
      include: ["src/**/*.ts", "tests/**/*.ts"],
    }, null, 2)}\n`,
    "profile.json": `${JSON.stringify(o.profile, null, 2)}\n`,
    "src/kit.ts": `// Public robber kit. Update this path if the robber checkout moves.\nexport * from ${JSON.stringify(kitPath)};\n`,
    "src/cli.ts": `import { capabilitySet, maskProfileUrl, validateProfile } from "./kit";\nimport profile from "../profile.json";\n\nconst p = validateProfile(profile);\nconst [cmd, ...rest] = process.argv.slice(2);\nif (cmd === "profile") console.log(JSON.stringify(p, null, 2));\nelse if (cmd === "mask") console.log(maskProfileUrl(p, rest[0] ?? ""));\nelse if (cmd === "capabilities") console.log(JSON.stringify(capabilitySet([])));\nelse console.log(JSON.stringify({ usage: "${name} profile|mask <url>|capabilities", profile: p.name }));\n`,
    "extension/manifest.json": `${JSON.stringify({
      manifest_version: 3, name: `${name} bridge`, version: "0.1.0",
      description: "Browser bridge scaffold. Register domain tools in tools.js; reuse robber for recon.",
      background: { service_worker: "tools.js" },
      permissions: ["tabs", "scripting", "storage", "activeTab"],
      host_permissions: ["<all_urls>"],
    }, null, 2)}\n`,
    "extension/tools.js": `// Tool registry scaffold. Replace handlers with domain logic; keep side-effect rules explicit.\nconst tools = new Map();\nfunction defineTool(name, sideEffect, handler) {\n  if (!/^[a-z][a-z0-9_.]{1,63}$/.test(name) || tools.has(name)) throw new Error("bad or duplicate tool: " + name);\n  tools.set(name, { name, sideEffect, handler });\n}\ndefineTool("ping", "none", () => ({ version: "0.1.0", tools: [...tools.keys()] }));\nself.${name.replace(/[^a-z0-9]/gi, "_")}Tools = tools;\n`,
    "tests/smoke.test.ts": `import { expect, test } from "bun:test";\nimport { validateProfile, maskProfileUrl, capabilitySet, capability, defineTool, createRegistry } from "../src/kit";\nimport profile from "../profile.json";\n\nconst p = validateProfile(profile);\n\ntest("profile validates", () => expect(p.name).toBe(profile.name));\n\ntest("session and secret values are masked", () => {\n  const masked = maskProfileUrl(p, "https://example.test:2083/cpsess1234567890/x?post_login=42&password=secret");\n  expect(masked).not.toContain("cpsess1234567890");\n  expect(masked).not.toContain("secret");\n  expect(masked).toContain("{session}");\n});\n\ntest("capabilities stay honest", () => {\n  const c = capability({ id: "probe", interface: "local_network", status: "experimental" });\n  const set = capabilitySet([c]);\n  expect(set.liveVerified).toBe(0);\n  expect(set.bypassHostingRestrictions).toBe(false);\n});\n\ntest("tool registry dispatches", async () => {\n  const reg = createRegistry([defineTool({ name: "ping", description: "ping", sideEffect: "none", handler: () => ({ ok: true }) })]);\n  expect(await reg.run("ping", {}, { profile: p })).toEqual({ ok: true });\n});\n`,
    "README.md": `# ${name}\n\nGenerated with \`robber kit init\`. Domain profile: \`profile.json\`; public kit re-export: \`src/kit.ts\`.\n\n\`\`\`sh\nbun test\nbun src/cli.ts profile\nbun src/cli.ts mask 'https://example.test:2083/cpsess1234567890/'\n\`\`\`\n\nKeep domain data in the profile, use robber CLI for live browser recon, and mark a capability live-verified only with real evidence.\n`,
    "SECURITY.md": `# Security\n\n- Never print session ids, cookies, passwords, tokens or personal data.\n- All outbound URLs pass through \`maskProfileUrl\`; store only redacted metadata.\n- \`sideEffects.neverAutoRetry\` is enforced: an uncertain write is never retried automatically.\n- Read-only probes must not bypass hosting restrictions (403 stays 403).\n`,
    "COMMANDS.md": `# Commands\n\n| Command | Result |\n|---|---|\n| \`profile\` | validated profile JSON |\n| \`mask <url>\` | URL with session/secret values masked |\n| \`capabilities\` | capability set with liveVerified count |\n`,
    "RECOVERY.md": `# Recovery\n\n- An uncertain write is never retried automatically. Inspect the external state first.\n- Record the observed state, then resolve the queued job with an explicit confirm action.\n- Keep backups and snapshots outside any publicly served directory.\n- Never place secrets, session ids or private keys in issues, logs or snapshots.\n`,
    "scripts/release.ts": `#!/usr/bin/env bun\n// Package a domain CLI. Publish only from an HTTPS feed; never upload from this script.\nimport { readFileSync, mkdirSync } from "node:fs";\nimport { join } from "node:path";\nconst pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));\nconst base = process.argv[2];\nif (!base?.startsWith("https://")) throw new Error("Publisher base URL must be HTTPS");\nmkdirSync(join(process.cwd(), "dist"), { recursive: true, mode: 0o700 });\nconsole.log(\`Publish \${pkg.name} \${pkg.version} at \${base}; verify SHA-256 on the feed.\`);\n`,
    ".github/workflows/ci.yml": `name: ci\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: oven-sh/setup-bun@v2\n      - run: bun install --frozen-lockfile\n      - run: bun test\n`,
  };
}

/** Regenerate the documentation bundle from the same metadata used by `kit init`. */
export function renderDocs(o: TemplateInput): Record<string, string> {
  const all = renderTemplates(o);
  return Object.fromEntries(Object.entries(all).filter(([path]) => ["README.md", "SECURITY.md", "RECOVERY.md", "COMMANDS.md", ".github/workflows/ci.yml"].includes(path)));
}
