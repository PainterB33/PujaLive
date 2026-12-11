/**
 * Central domain and API error codes (§5.6).
 * The backend returns error codes; the frontend translates them via Transloco.
 */
export const ERROR_CODES = {
  // HTTP / Security / Validation
  VALIDATION_ERROR: "VALIDATION_ERROR",
  FORBIDDEN_ORIGIN: "FORBIDDEN_ORIGIN",
  RATE_LIMIT_EXCEEDED: "RATE_LIMIT_EXCEEDED",
  UNAUTHORIZED: "UNAUTHORIZED",
  FORBIDDEN: "FORBIDDEN",
  NOT_FOUND: "NOT_FOUND",
  INTERNAL_ERROR: "INTERNAL_ERROR",
  // Auth
  INVALID_CREDENTIALS: "INVALID_CREDENTIALS",
  EMAIL_ALREADY_REGISTERED: "EMAIL_ALREADY_REGISTERED",
  DEMO_MODE_DISABLED: "DEMO_MODE_DISABLED",
  /** Verification link missing, already used or expired (RF-013). */
  EMAIL_TOKEN_INVALID: "EMAIL_TOKEN_INVALID",
  // Bids (§5.1, RN-02..RN-06, RN-10)
  BID_SELF: "BID_SELF",
  AUCTION_NOT_LIVE: "AUCTION_NOT_LIVE",
  BID_TOO_LOW: "BID_TOO_LOW",
  BID_INVALID_AMOUNT: "BID_INVALID_AMOUNT",
  BID_TOO_LATE: "BID_TOO_LATE",
  /** The auction row stayed locked past lock_timeout; the client may retry. */
  AUCTION_BUSY: "AUCTION_BUSY",
  // Registrations (RF-011..RF-013, F6)
  AUCTION_NOT_SCHEDULED: "AUCTION_NOT_SCHEDULED",
  // Demo bidders (RF-014, F6)
  AUCTION_NOT_DEMO: "AUCTION_NOT_DEMO",
  // Payments (§5.4, RN-09)
  PAYMENT_NOT_FOUND: "PAYMENT_NOT_FOUND",
  PAYMENT_EXPIRED: "PAYMENT_EXPIRED",
  PAYMENT_ALREADY_PAID: "PAYMENT_ALREADY_PAID",
  /** Webhook rejected: missing or invalid provider signature. */
  INVALID_SIGNATURE: "INVALID_SIGNATURE",
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

const ERROR_CODE_VALUES = new Set<string>(Object.values(ERROR_CODES));

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && ERROR_CODE_VALUES.has(value);
}

/** A single field-level validation issue, mapped to VALIDATION_ERROR responses. */
export interface FieldError {
  /** Field name as sent by the client. */
  field: string;
  params?: Record<string, string | number | boolean>;
}

export interface ApiErrorPayload {
  error: {
    code: ErrorCode;
    field?: string;
    params?: Record<string, string | number | boolean>;
  };
}
