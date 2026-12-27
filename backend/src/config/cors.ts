const DEFAULT_LOCAL_ORIGINS = ['http://localhost:3000', 'http://127.0.0.1:3000'];

export function resolveAllowedOrigins(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const configured = env.ALLOWED_ORIGINS || env.PRODUCTION_CORS_ORIGINS || '';
  const origins = configured
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0 && origin !== '*');

  if (env.NODE_ENV === 'production' && origins.length === 0) {
    throw new Error(
      'ALLOWED_ORIGINS (or PRODUCTION_CORS_ORIGINS) must be configured in production.',
    );
  }

  return origins.length > 0 ? origins : DEFAULT_LOCAL_ORIGINS;
}

export function isOriginAllowed(
  origin: string | undefined,
  allowedOrigins: readonly string[],
): boolean {
  if (!origin) return true;
  return allowedOrigins.includes(origin);
}
