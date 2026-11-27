// Exit codes. Success: result on stdout. Failure: {"error":{code,message,hint?,...}} on stderr (text Error:/Hint: on a terminal).
const EXIT: Record<string, number> = {
  USAGE: 2,
  HALT: 3,
  NOT_CONNECTED: 4, VERSION_MISMATCH: 4,
  STALE_REF: 5,
  SERVICE_UNAVAILABLE: 6, UNAUTHORIZED: 6, SERVICE_STOPPED: 6,
  PORT_IN_USE: 8,
}; // everything else (ALREADY_RUNNING, TIMEOUT, NOT_FOUND, INTERNAL, ...) -> 1

export class CliError extends Error {
  constructor(public code: string, message: string, public hint?: string, public extra: Record<string, unknown> = {}) { super(message); }
  get exit() { return EXIT[this.code] ?? 1; }
  toJSON() { return { error: { code: this.code, message: this.message, ...(this.hint && { hint: this.hint }), ...this.extra } }; }
}

export const usage = (message: string, hint = "Run `robber --help` for the command list."): never => { throw new CliError("USAGE", message, hint); };
