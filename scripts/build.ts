#!/usr/bin/env bun
// Compile bin/robber with the extension embedded (EXT_BUNDLE_JSON, see src/ext.ts). Refuses when package and
// manifest differ in major.minor. Release tarballs/latest.json arrive with ticket 15.
import { join } from "node:path";
import { checkVersions, manifestOf, readDir, validateBundle } from "../src/ext";
import pkg from "../package.json";

const root = join(import.meta.dir, "..");
const files = readDir(join(root, "extension"));
const ev = manifestOf(files).version;
validateBundle(files);
checkVersions(pkg.version, ev);
if (ev !== pkg.version) console.error(`warning: extension ${ev} != package ${pkg.version} (patch only)`);
const bundle = JSON.stringify(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.toString("base64")])));
const r = Bun.spawnSync(["bun", "build", "--compile", "--define", `EXT_BUNDLE_JSON=${JSON.stringify(bundle)}`, "src/cli.ts", "--outfile", "bin/robber"], { cwd: root, stdout: "inherit", stderr: "inherit" });
if (r.exitCode !== 0) process.exit(r.exitCode ?? 1);
console.log(`built robber ${pkg.version} -> bin/robber`);
