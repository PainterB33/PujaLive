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
