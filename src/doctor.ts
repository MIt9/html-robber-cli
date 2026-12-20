import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { COMPILED, loadCfg, VERSION } from "./config";
import { serviceCommand } from "./ctl";
import { compatible, folderState } from "./ext";

type Check = { name: string; ok: boolean; detail: string; fix: string };
const CHROME_APPS = ["/Applications/Google Chrome.app", join(process.env.HOME ?? "", "Applications/Google Chrome.app")];
const mode = (p: string) => { try { return statSync(p).mode & 0o777; } catch { return null; } };

// Exit 1 when any check fails; every failure carries a fix.
export async function doctor() {
  const cfg = loadCfg(), checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string, fix: string) => checks.push({ name, ok, detail, fix: ok ? "" : fix });
  const st: any = await serviceCommand("status").catch((e) => ({ running: false, error: String(e?.message ?? e), hint: e?.hint }));

  const svcOk = !st.running || compatible(st.version, VERSION), extOk = !!st.connected && compatible(st.extension, VERSION);
  add("versions", svcOk && extOk,
    `cli ${VERSION}${COMPILED ? "" : " (source)"}, service ${st.running ? st.version : "-"}, extension ${st.extension ?? "-"} (same major.minor required, patch may differ)`,
    !svcOk ? "Restart the service on this binary: `robber service stop && robber service start`."
      : st.connected ? "Run `robber extension install`, then `robber extension reload` (or Reload in chrome://extensions)." : "Connect the extension first (check with `robber extension ping`).");

  add("port", !st.portInUse && !st.portMismatch,
    st.portInUse ? st.error : st.portMismatch ? `service runs on ${st.port}, config says ${st.configuredPort}` : `${st.port ?? cfg.port} ${st.running ? "held by robber" : "free"}`,
    st.portMismatch ? "Restart to apply the configured port: `robber service stop && robber service start`, and set the same port in the extension popup."
      : "Pick another port: `robber config set port N`, start the service and enter the same port in the extension popup.");

  const dm = mode(cfg.dir), files = ["token", "ext-secret", "queue.db"].map((f) => ({ f, p: join(cfg.dir, f), m: mode(join(cfg.dir, f)) }));
  const loose = files.filter((x) => x.m !== null && x.m !== 0o600);
  const bad = [dm === null ? `${cfg.dir} missing` : dm !== 0o700 && `${cfg.dir} is ${dm.toString(8)}, want 700`, ...loose.map((x) => `${x.f} is ${x.m!.toString(8)}, want 600`)].filter(Boolean);
  add("state dir", !bad.length, bad.length ? bad.join("; ") : `${cfg.dir} 700, ${files.map((x) => `${x.f} ${x.m === null ? "absent" : "600"}`).join(", ")}`,
    dm === null ? "Run `robber service start` (creates it with the right modes)." : [`chmod 700 "${cfg.dir}"`, ...loose.map((x) => `chmod 600 "${x.p}"`)].join(" && "));

  add("service", !!st.running, st.running ? `running, pid ${st.pid}, port ${st.port}` : st.error ?? "not running", st.hint ?? "Run `robber service start`.");
  add("halt", !st.halt, st.halt ? `halted: ${st.halt.reason}` : st.hostHalts?.length ? `working; waiting for you on ${st.hostHalts.map((h: any) => h.host).join(", ")}` : "not halted", "Resolve the blocker in Chrome, then run `robber service resume`.");

  add("extension connected", !!st.connected, st.connected ? `id ${st.extensionId ?? "?"}` : `not connected${st.running ? "" : " (service down)"}; expected id ${st.expectedExtensionId ?? "?"}`,
    "Run `robber extension install` and load it in Chrome; it may still be reconnecting after a service start, so retry in a few seconds (`robber extension ping`); check the port in its popup matches `robber service status`.");

  add("paired", !!st.paired && !!st.authenticated,
    !st.running ? "service down" : !st.paired ? "service has no pairing secret" : !st.connected ? "secret present; extension not connected"
      : st.authenticated ? "extension authenticated by challenge-response" : `extension ${st.auth === "failed" ? "failed authentication" : "not paired"}`,
    st.running ? "Run `robber extension pair` and paste the code into the robber bridge popup." : "Run `robber service start`, then `robber extension pair`.");

  const f = folderState(cfg.dir);
  add("extension files", f.upToDate, f.installed ? `${f.path}: ${f.version}, bundled ${f.bundledVersion}${f.upToDate ? ", identical" : ", differs"}` : `${f.path} not installed: run \`robber extension install\``,
    "Run `robber extension install` (it asks the extension to reload itself); if that fails, click Reload on robber bridge in chrome://extensions.");

  const chrome = CHROME_APPS.find((p) => existsSync(p));
  add("chrome", !!chrome, chrome ?? "Google Chrome.app not in /Applications or ~/Applications", "Install Google Chrome.");

  const ok = checks.every((c) => c.ok);
  if (!ok) process.exitCode = 1;
  return { ok, checks };
}
