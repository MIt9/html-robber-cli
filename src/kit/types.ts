// Public, domain-agnostic types for CLIs built on robber's browser bridge.
export const INTERFACES = ["allowed_uapi", "extension_page", "local_network", "local_filesystem", "local_service", "unsupported"] as const;
export type Interface = (typeof INTERFACES)[number];

export const STATUSES = ["supported", "experimental", "blocked_by_host_policy", "unsupported"] as const;
export type CapabilityStatus = (typeof STATUSES)[number];

export type Profile = {
  name: string;
  version: string;
  hosts: string[];
  session: { pattern: string; queryKeys: string[]; loginMarkers: string[]; probePath?: string };
  sensitiveKeys: string[];
  tools: Array<{ name: string; category: string; interface: Interface; status?: CapabilityStatus; aliases?: string[] }>;
  selectors: Record<string, string>;
  sideEffects: { confirmPatterns: string[]; neverAutoRetry: boolean };
};

export type ToolCtx = { profile: Profile };
export type ToolDef = {
  name: string;
  description: string;
  sideEffect: "none" | "nav" | "confirm" | "local";
  handler: (args: Record<string, unknown>, ctx: ToolCtx) => unknown | Promise<unknown>;
};

export type Capability = {
  id: string;
  interface: Interface;
  status: CapabilityStatus;
  liveVerified: boolean;
  note?: string;
  evidence?: string;
};

export type CapabilitySet = {
  capabilities: Capability[];
  bypassHostingRestrictions: false;
  bypassHostingRestrictionsEnforced: true;
  liveVerified: number;
};
