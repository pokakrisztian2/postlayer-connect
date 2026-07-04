/**
 * Typed errors. The whole codebase's honesty rule: when something can't really
 * happen (missing creds, upstream failure), we throw one of these — never a
 * fake success.
 */

export type ErrorCode =
  | "CONFIG_MISSING" // a required secret/env var is not set
  | "UPSTREAM_ERROR" // a platform API returned an error
  | "UNAUTHORIZED"
  | "NOT_FOUND"
  | "BAD_REQUEST"
  | "CONFLICT"
  | "NOT_APPROVED_YET"; // a direct connector whose platform app is not approved yet

export class PostlayerError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly detail?: unknown;
  constructor(code: ErrorCode, message: string, status = 500, detail?: unknown) {
    super(message);
    this.name = "PostlayerError";
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

/** Thrown when a secret the user must provide isn't set yet. Honest, not a stub-success. */
export class ConfigMissingError extends PostlayerError {
  constructor(secret: string, hint?: string) {
    super(
      "CONFIG_MISSING",
      `Not configured: ${secret} is required. ${hint ?? `Set ${secret} in your .env or MCP client "env" block.`}`,
      503,
    );
    this.name = "ConfigMissingError";
  }
}

export class UpstreamError extends PostlayerError {
  constructor(service: string, message: string, status = 502, detail?: unknown) {
    super("UPSTREAM_ERROR", `${service}: ${message}`, status, detail);
    this.name = "UpstreamError";
  }
}

/**
 * Thrown by a direct connector whose platform requires YOUR OWN reviewed app
 * before publishing is allowed (Instagram, TikTok, YouTube). The code +
 * payloads are real and correct; this gate stays until the platform approves
 * your developer app. The `submission` field tells you exactly what to submit.
 * Never a fake success.
 */
export class NotApprovedYetError extends PostlayerError {
  readonly platform: string;
  readonly submission: string;
  constructor(platform: string, submission: string) {
    super(
      "NOT_APPROVED_YET",
      `${platform}: direct connector is coded but requires your own approved ${platform} app. ${submission}`,
      501,
      { platform, submission },
    );
    this.name = "NotApprovedYetError";
    this.platform = platform;
    this.submission = submission;
  }
}
