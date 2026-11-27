// Domain-agnostic capability model: honest statuses, explicit live evidence, no bypass.
import { CliError } from "../errors";
import { INTERFACES, STATUSES, type Capability, type CapabilitySet, type CapabilityStatus, type Interface } from "./types";

export type CapabilityInput = {
  id: string;
  interface: Interface;
  status?: CapabilityStatus;
  note?: string;
  evidence?: string;
  liveVerified?: boolean;
};

export function capability(input: CapabilityInput): Capability {
  if (typeof input.id !== "string" || !/^[a-z][a-z0-9_.-]{1,80}$/.test(input.id)) throw new CliError("USAGE", "capability.id must be a lowercase slug");
  if (!INTERFACES.includes(input.interface as never)) throw new CliError("USAGE", `capability.interface must be one of ${INTERFACES.join(", ")}`);
  const status = input.status ?? "experimental";
  if (!STATUSES.includes(status as never)) throw new CliError("USAGE", `capability.status must be one of ${STATUSES.join(", ")}`);
  if (input.liveVerified && !input.evidence) throw new CliError("USAGE", "liveVerified:true requires evidence from a real observation");
  return {
    id: input.id,
    interface: input.interface,
    status,
    liveVerified: !!input.liveVerified,
    ...(input.note && { note: input.note.slice(0, 1000) }),
    ...(input.evidence && { evidence: input.evidence.slice(0, 1000) }),
  };
}

export function capabilitySet(caps: Capability[], opts: { bypassHostingRestrictions?: unknown } = {}): CapabilitySet {
  if (opts.bypassHostingRestrictions === true) throw new CliError("USAGE", "bypassHostingRestrictions must be false; this toolkit never bypasses hosting restrictions");
  const ids = new Set<string>();
  for (const c of caps) {
    if (ids.has(c.id)) throw new CliError("USAGE", `duplicate capability id: ${c.id}`);
    ids.add(c.id);
  }
  return {
    capabilities: caps,
    bypassHostingRestrictions: false,
    bypassHostingRestrictionsEnforced: true,
    liveVerified: caps.filter(c => c.liveVerified).length,
  };
}

/** Flip liveVerified only for ids backed by a real observation. */
export function markLiveVerified(set: CapabilitySet, ids: string[], evidence: string): CapabilitySet {
  if (!evidence.trim()) throw new CliError("USAGE", "evidence is required to mark a capability live-verified");
  const known = new Set(ids);
  return capabilitySet(set.capabilities.map(c => known.has(c.id) ? { ...c, liveVerified: true, evidence: evidence.slice(0, 1000) } : c));
}

export function capabilitySummary(set: CapabilitySet) {
  const byStatus: Record<string, number> = {};
  const byInterface: Record<string, number> = {};
  for (const c of set.capabilities) {
    byStatus[c.status] = (byStatus[c.status] ?? 0) + 1;
    byInterface[c.interface] = (byInterface[c.interface] ?? 0) + 1;
  }
  return {
    total: set.capabilities.length,
    liveVerified: set.liveVerified,
    unverified: set.capabilities.length - set.liveVerified,
    byStatus,
    byInterface,
    bypassHostingRestrictions: false,
  };
}
