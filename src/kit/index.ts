// Public robber kit: build domain-specific CLIs on the same browser bridge primitives.
export { MASK, redactBody, redactHeaders, redactJson, redactRecord, redactUrl } from "../redact";
export { CliError, usage } from "../errors";
export { rpc, probe, OWN_HEADER, PROOF_HEADER, proof } from "../client";
export { loadCfg, stateDir, VERSION, DEFAULT_PORT } from "../config";
export { validateProfile, matchProfileHost, maskProfileUrl, profileSecretKeys } from "./profile";
export { capability, capabilitySet, capabilitySummary, markLiveVerified } from "./capabilities";
export { defineTool, createRegistry, browserProfile } from "./tools";
export { CPANEL_PROFILE } from "./profiles";
export { initProject, kitEntry, loadProfile, writeProject, writeDocs, doctorProject, packageProject } from "./scaffold";
export { renderTemplates, renderDocs } from "./templates";
export * from "./types";
