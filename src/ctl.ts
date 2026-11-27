import { chmodSync, existsSync, openSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { isServicePid, portInUse, probe, readNum, rpc } from "./client";
import { COMPILED, ensureDir, loadCfg, type Cfg } from "./config";
import { CliError } from "./errors";
import { startService } from "./service";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isDown = (e: unknown) => e instanceof CliError && e.code === "SERVICE_UNAVAILABLE";

// After `config set port` the running service still listens on its old port (service.port).
export const live = (cfg: Cfg): Cfg => {
  const pid = readNum(join(cfg.dir, "service.pid")), port = readNum(join(cfg.dir, "service.port"));
  return port && isServicePid(pid) ? { ...cfg, port } : cfg;
};

async function running(cfg: Cfg) {
  const run = live(cfg);
  const s = await rpc("status", {}, run).catch((e) => { if (isDown(e)) return null; throw e; });
  return s && run.port !== cfg.port ? { ...s, configuredPort: cfg.port, portMismatch: true } : s;
}

export async function serviceCommand(cmd: "run" | "start" | "stop" | "status" | "resume"): Promise<unknown> {
  const cfg = loadCfg();
  if (cmd === "resume") return rpc("resume", {}, live(cfg));
  if (cmd === "run") { // foreground; `start` spawns this detached
    const svc = await startService(cfg);
    for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => void svc.stop());
    await svc.stopped;
    process.exit(0);
  }
  if (cmd === "status") {
    try { return (await running(cfg)) ?? { running: false, port: cfg.port }; } catch (e) {
      if (e instanceof CliError && e.code === "PORT_IN_USE") return { running: false, port: cfg.port, portInUse: true, error: e.message, hint: e.hint };
      throw e;
    }
  }
  const pidFile = join(cfg.dir, "service.pid");
  if (cmd === "stop") {
    const run = live(cfg), pid = readNum(pidFile);
    try { await rpc("stop", {}, run); } catch (e) { if (isDown(e)) return { running: false, stopped: false }; throw e; }
    for (let i = 0; i < 100 && isServicePid(pid); i++) await sleep(50);
    if (isServicePid(pid)) throw new CliError("TIMEOUT", `Service (pid ${pid}) did not exit within 5s.`, `Stop it manually: kill ${pid}`, { pid });
    return { stopped: true };
  }
  // start
  const already = await running(cfg);
  if (already) return { ...already, alreadyRunning: true };
  if ((await probe(cfg.port, cfg.dir)) === "foreign") throw portInUse(cfg.port);
  ensureDir(cfg.dir);
  const logFile = join(cfg.dir, "service.log");
  const log = openSync(logFile, "a", 0o600);
  chmodSync(logFile, 0o600); // a pre-existing file keeps its old mode otherwise
  const logStart = statSync(logFile).size; // judge only this run's output
  const argv = COMPILED ? [process.execPath, "service", "run"] : [process.execPath, join(import.meta.dir, "cli.ts"), "service", "run"];
  const child = Bun.spawn(argv, { env: { ...process.env, ROBBER_CLI_FORMAT: "json" }, stdin: "ignore", stdout: log, stderr: log });
  child.unref();
  for (let i = 0; i < 200 && child.exitCode === null; i++) {
    const s = await running(cfg).catch(() => null);
    if (s) return s;
    await sleep(50);
  }
  if (child.exitCode === null) child.kill(); // never came up: do not leave a half-started service behind
  await child.exited;
  if (existsSync(pidFile) && readNum(pidFile) === child.pid) unlinkSync(pidFile);
  const tail = readFileSync(logFile, "utf8").slice(logStart).split("\n").filter(Boolean).slice(-5).join("\n");
  if (tail.includes('"code":"PORT_IN_USE"')) throw portInUse(cfg.port); // lost the race for the port after the probe
  throw new CliError("SERVICE_UNAVAILABLE", `Service failed to start. ${tail}`.trim(), `Check ${logFile}.`);
}
