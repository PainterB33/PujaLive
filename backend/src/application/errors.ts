import type { ErrorCode } from "../domain/errors.js";

/**
 * Base error for application use cases. Carries the API error code, HTTP
 * status and optional field/params so the HTTP layer can emit the uniform
 * `{ error: { code, field?, params? } }` payload (§5.6).
 */
export class UseCaseError extends Error {
  readonly code: ErrorCode;
  readonly statusCode: number;
  readonly field?: string;
  readonly params?: Record<string, string | number | boolean>;

  constructor(
    code: ErrorCode,
    statusCode: number,
    field?: string,
    params?: Record<string, string | number | boolean>,
  ) {
    super(code);
    this.name = "UseCaseError";
    this.code = code;
    this.statusCode = statusCode;
    this.field = field;
    this.params = params;
  }
}
