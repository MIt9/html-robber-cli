#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json";

const root = join(import.meta.dir, "..");
const baseRaw = process.argv[2];
if (!baseRaw) throw new Error("Usage: bun scripts/release.ts <publisher HTTPS base URL>");
const base = new URL(baseRaw);
if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) throw new Error("Publisher base URL must be HTTPS without credentials, query, or fragment");
const build = Bun.spawnSync(["bun", "run", "build"], { cwd: root, stdout: "inherit", stderr: "inherit" });
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);

const platform = `${process.platform}-${process.arch}`;
const name = `robber-${pkg.version}-${platform}.tar.gz`;
const outDir = join(root, "dist");
mkdirSync(outDir, { recursive: true, mode: 0o700 });
const archive = join(outDir, name);
const packed = Bun.spawnSync(["tar", "-czf", archive, "-C", join(root, "bin"), "robber"], { cwd: root, stdout: "inherit", stderr: "inherit" });
if (packed.exitCode !== 0) process.exit(packed.exitCode ?? 1);
const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");
const manifest = { version: pkg.version, platform, archiveUrl: new URL(name, base.href.endsWith("/") ? base : `${base.href}/`).href, sha256 };
writeFileSync(join(outDir, "latest.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
console.log(`Created ${archive} and ${join(outDir, "latest.json")}`);
