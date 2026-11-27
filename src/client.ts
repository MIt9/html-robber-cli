import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadCfg, type Cfg } from "./config";
import { CliError } from "./errors";

export const OWN_HEADER = "x-robber"; // every service response carries it; foreign listeners do not
export const PROOF_HEADER = "x-robber-proof";
export const proof = (token: string, nonce: string) => createHmac("sha256", token).update(nonce).digest("hex");

export const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// A pidfile can outlive its process and the OS can reuse the pid: only a live `... service run` counts as ours.
export const isServicePid = (pid: number) => {
  if (!pid || !alive(pid)) return false;
  try { return /\bservice run\b/.test(Bun.spawnSync(["ps", "-o", "command=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" }).stdout.toString()); } catch { return true; } // no ps: trust alive
};
export const readNum = (f: string) => { try { return Number(readFileSync(f, "utf8")); } catch { return 0; } };

const owners = (port: number) => {
  try {
    const out = Bun.spawnSync(["lsof", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { stdout: "pipe", stderr: "ignore" }).stdout.toString();
    return out.split("\n").filter(Boolean);
  } catch { return []; } // lsof may be absent
};

export const portInUse = (port: number) => {
  const o = owners(port);
  return new CliError("PORT_IN_USE", `Port ${port} is used by another process${o.length ? ` (pid ${o.join(", ")})` : ""}, not by robber.`,
    "Pick another port: `robber config set port N` (1024-65535), then enter the same port in the extension popup.", { port, pids: o.map(Number) });
};

const notRunning = (port: number) => new CliError("SERVICE_UNAVAILABLE", `Service is not reachable on 127.0.0.1:${port}.`, "Start it with `robber service start`.");

// Unauthenticated GET, so the token never reaches a foreign listener.
// No answer (timeout/reset): "busy" when our live service owns the port, otherwise "foreign".
export async function probe(port: number, dir?: string): Promise<"free" | "ours" | "busy" | "foreign"> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/rpc`, { signal: AbortSignal.timeout(2000) });
    return res.headers.has(OWN_HEADER) ? "ours" : "foreign";
  } catch (e: any) {
    if (e?.code === "ConnectionRefused" || e?.code === "ECONNREFUSED") return "free";
    const pid = dir ? readNum(join(dir, "service.pid")) : 0;
    return isServicePid(pid) && owners(port).includes(String(pid)) ? "busy" : "foreign";
  }
}

export async function rpc(method: string, params: object = {}, cfg: Cfg = loadCfg()): Promise<any> {
  const who = await probe(cfg.port, cfg.dir);
  if (who === "free") throw notRunning(cfg.port);
  if (who === "busy") throw new CliError("SERVICE_UNAVAILABLE", `Service on 127.0.0.1:${cfg.port} is not responding.`, "Wait and retry, or restart it: `robber service stop && robber service start`.");
  if (who === "foreign") throw portInUse(cfg.port);
  let token: string;
  try { token = readFileSync(join(cfg.dir, "token"), "utf8").trim(); } catch { throw notRunning(cfg.port); }
  // The header alone can be faked: the service must prove it knows the token before we send it.
  const nonce = randomBytes(16).toString("hex");
  try {
    const p = await fetch(`http://127.0.0.1:${cfg.port}/rpc?nonce=${nonce}`, { signal: AbortSignal.timeout(2000) });
    if (p.headers.get(PROOF_HEADER) !== proof(token, nonce)) throw portInUse(cfg.port);
  } catch (e) { if (e instanceof CliError) throw e; throw notRunning(cfg.port); }
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${cfg.port}/rpc`, {
      method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ method, params }), timeout: false,
    } as RequestInit);
  } catch { throw notRunning(cfg.port); }
  if (!res.headers.has(OWN_HEADER)) throw portInUse(cfg.port);
  if (res.status === 401) throw new CliError("UNAUTHORIZED", "Service rejected the token.", "Another robber install on this port? Check `robber config get` and ROBBER_HOME.");
  const body: any = await res.json();
  if (body.ok) return body.result;
  const { code = "INTERNAL", message = "Unknown error", hint, ...extra } = body.error ?? {};
  throw new CliError(code, message, hint, extra);
}
