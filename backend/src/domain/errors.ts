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
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export interface ApiErrorPayload {
  error: {
    code: ErrorCode;
    field?: string;
    params?: Record<string, string | number | boolean>;
  };
}
