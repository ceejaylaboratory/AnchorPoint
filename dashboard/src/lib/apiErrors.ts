export type ApiErrorKind = 'network' | 'unauthorized' | 'forbidden' | 'validation' | 'server' | 'unknown';

export interface NormalizedApiError {
  kind: ApiErrorKind;
  status?: number;
  message: string;
  fieldErrors?: Record<string, string>;
}

export function normalizeApiError(error: unknown, status?: number, body?: any): NormalizedApiError {
  if (!status && error instanceof TypeError) {
    return { kind: 'network', message: 'Network error. Check your connection and try again.' };
  }
  const s = status ?? (typeof (error as any)?.status === 'number' ? (error as any).status : undefined);
  const msg = (body && (body.message || body.error)) || (error as any)?.message;

  if (s === 401) return { kind: 'unauthorized', status: s, message: 'Your session expired. Please sign in again.' };
  if (s === 403) return { kind: 'forbidden', status: s, message: 'You do not have permission to perform this action.' };
  if (s === 422) {
    const fieldErrors = body?.errors && typeof body.errors === 'object' ? body.errors as Record<string, string> : undefined;
    return { kind: 'validation', status: s, message: 'Please fix the highlighted fields and try again.', fieldErrors };
  }
  if (s && s >= 500) return { kind: 'server', status: s, message: 'Something went wrong on our side. Please try again.' };
  if (s && s >= 400) return { kind: 'unknown', status: s, message: typeof msg === 'string' ? 'Request could not be completed. Please try again.' : 'Request could not be completed. Please try again.' };
  return { kind: 'unknown', status: s, message: 'An unexpected error occurred. Please try again.' };
}

export async function readApiError(response: Response): Promise<NormalizedApiError> {
  let body: any = null;
  try { body = await response.clone().json(); } catch { /* ignore */ }
  return normalizeApiError(null, response.status, body);
}
