// Service-to-service auth for courthive-persons.
//
// Registered GLOBALLY (`APP_GUARD` in app.module.ts) rather than applied
// per-controller with `@UseGuards`. That is deliberate: this service is the
// canonical person store, and a per-controller opt-in is a mechanism where
// adding a new controller silently ships a new unauthenticated route. Global
// means new routes are guarded by default and must opt OUT via `@Public()`,
// which is a visible, reviewable act.
//
// Callers present the shared secret as `X-Service-Token`. The consumers are
// CFS, AMS, hiveid and rankings — all internal, all already configured with a
// `PERSONS_BASE_URL`, so a header is the cheapest thing that fits without
// making this service (deliberately dependency-free: three env vars, no
// upstream service URLs) aware of an identity provider.
//
// Fail-closed: see `loadServiceAuthConfig` in ../config/env.ts. When auth is
// explicitly disabled the guard admits everything, and boot logs a loud
// warning — there is no path where an UNSET token silently admits traffic.
//
// This is defence in depth behind the nginx `allow`/`deny` block added for
// punch-list C2, not a replacement for it. nginx keeps the public internet
// out; this guard keeps anything else on the internal network out.

import { CanActivate, ExecutionContext, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { SERVICE_AUTH_CONFIG } from './service-auth.tokens';
import type { ServiceAuthConfig } from '../config/env';
import { IS_PUBLIC_KEY } from './public.decorator';

/**
 * Constant-time string comparison. A shared secret checked with `!==` leaks
 * its prefix through response timing; over enough requests that is a
 * recoverable secret. Compares every byte regardless of where they diverge.
 */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

@Injectable()
export class ServiceTokenGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(SERVICE_AUTH_CONFIG) private readonly config: ServiceAuthConfig,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    if (this.config.disabled) return true;

    const request = context.switchToHttp().getRequest<{ headers?: Record<string, unknown> }>();
    const provided = request?.headers?.['x-service-token'];

    // A repeated header arrives as an array. Reject rather than picking an
    // element — a caller sending two tokens is not a caller we understand.
    if (typeof provided !== 'string' || !safeEqual(provided, this.config.token)) {
      throw new UnauthorizedException('invalid or missing X-Service-Token');
    }

    return true;
  }
}
