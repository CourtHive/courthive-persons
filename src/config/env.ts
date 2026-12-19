// Typed environment loader. Centralized so every module reads from the
// same shape and missing required vars fail fast at boot rather than
// surfacing as obscure pg connection errors later.

import 'dotenv/config';

export interface AppEnv {
  databaseUrl: string;
  port: number;
  nodeEnv: 'development' | 'production' | 'test';
  serviceAuth: ServiceAuthConfig;
}

/**
 * Service-to-service auth for every route except the liveness probe.
 *
 * Deliberately fail-CLOSED (architectural standard A3): an unset
 * `PERSONS_SERVICE_TOKEN` is a boot failure, not an open door. The escape
 * hatch is an EXPLICIT `PERSONS_AUTH_DISABLED=true`, never an inferred one —
 * `NODE_ENV` is not consulted, because "is NODE_ENV really set to production
 * on that box?" is exactly the question an operator gets wrong under deploy
 * pressure, and getting it wrong the other way would silently republish the
 * whole person table.
 *
 * Contrast `courthive-facilities`' `ServiceTokenGuard`, which returns `true`
 * when its token is unset. That is the `if (!x) return <permissive>` shape A3
 * names, and it is why this service does not copy it.
 */
export interface ServiceAuthConfig {
  /** Expected `X-Service-Token` value. Empty only when `disabled` is true. */
  token: string;
  /** True only when PERSONS_AUTH_DISABLED=true was set explicitly. */
  disabled: boolean;
}

export function loadServiceAuthConfig(env: NodeJS.ProcessEnv = process.env): ServiceAuthConfig {
  const disabled = env.PERSONS_AUTH_DISABLED === 'true';
  const token = env.PERSONS_SERVICE_TOKEN ?? '';

  if (disabled) return { token: '', disabled: true };

  if (!token) {
    throw new Error(
      'courthive-persons: PERSONS_SERVICE_TOKEN is required. This service holds canonical ' +
        'person records including birthDate — it must not start unauthenticated. Set the token, ' +
        'or set PERSONS_AUTH_DISABLED=true to run open on a trusted host (local development).',
    );
  }

  return { token, disabled: false };
}

export function loadEnv(): AppEnv {
  const nodeEnv = (process.env.NODE_ENV ?? 'development') as AppEnv['nodeEnv'];
  const databaseUrl = process.env.DATABASE_URL ?? '';
  const port = Number(process.env.PORT ?? 3100);

  if (!databaseUrl && nodeEnv !== 'test') {
    // Tests use repository mocks and never connect to a real Postgres,
    // so an unset DATABASE_URL there is acceptable.
    throw new Error('courthive-persons: DATABASE_URL is required');
  }

  if (!Number.isFinite(port) || port <= 0) {
    throw new Error(`courthive-persons: invalid PORT '${process.env.PORT}'`);
  }

  return { databaseUrl, port, nodeEnv, serviceAuth: loadServiceAuthConfig() };
}
