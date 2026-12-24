export type AdvisorErrorCode =
  | "CAPABILITY_UNAVAILABLE"
  | "SESSION_EXPIRED"
  | "NOT_SINGLEPLAYER"
  | "BRIDGE_OFFLINE"
  | "TIMEOUT"
  | "INVALID_ARGUMENT"
  | "NOT_FOUND"
  | "CONFLICT"
  | "CORRUPT_DATA";

export class AdvisorError extends Error {
  readonly code: AdvisorErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: AdvisorErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "AdvisorError";
    this.code = code;
    this.details = details;
  }

  toPayload(): { code: AdvisorErrorCode; message: string; details?: Record<string, unknown> } {
    return this.details ? { code: this.code, message: this.message, details: this.details } : { code: this.code, message: this.message };
  }
}
