const rawApiBaseUrl = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim();

function normalizeUrl(value: string): string {
  return value.replace(/\/+$/, '');
}

export const dashboardEnv = {
  apiBaseUrl: normalizeUrl(rawApiBaseUrl || 'http://localhost:3002'),
  isApiBaseUrlConfigured: Boolean(rawApiBaseUrl),
};

export function validateDashboardEnv(): string[] {
  const errors: string[] = [];
  if (!rawApiBaseUrl) {
    errors.push('VITE_API_BASE_URL is not set. Falling back to http://localhost:3002.');
  } else {
    try {
      const url = new URL(rawApiBaseUrl);
      if (!['http:', 'https:'].includes(url.protocol)) errors.push('VITE_API_BASE_URL must use http or https.');
    } catch {
      errors.push('VITE_API_BASE_URL must be a valid URL.');
    }
  }
  return errors;
}
