import { HttpErrorResponse } from '@angular/common/http';

/**
 * Uniform backend error envelope: { error: { code, field?, params? } }.
 * The UI translates `code` (and per-field messages) through Transloco.
 */
export interface ApiErrorInfo {
  code: string;
  status: number;
  field?: string;
  params?: Record<string, unknown>;
}

export function toApiError(err: unknown, fallbackCode = 'INTERNAL_ERROR'): ApiErrorInfo {
  if (err instanceof HttpErrorResponse) {
    // status 0 = network failure / API unreachable (e.g. dev server without backend)
    if (err.status === 0) {
      return { code: 'BACKEND_UNREACHABLE', status: 0 };
    }
    const body = err.error as
      { error?: { code?: unknown; field?: unknown; params?: unknown } } | null | undefined;
    const info = body?.error;
    return {
      code: typeof info?.code === 'string' ? info.code : fallbackCode,
      status: err.status,
      field: typeof info?.field === 'string' ? info.field : undefined,
      params:
        info?.params && typeof info.params === 'object'
          ? (info.params as Record<string, unknown>)
          : undefined,
    };
  }
  return { code: fallbackCode, status: 0 };
}
