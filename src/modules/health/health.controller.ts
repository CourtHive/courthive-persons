// Liveness probe. Intentionally lightweight — doesn't touch the database
// so it stays green during transient pg outages. A readiness probe that
// actually queries Postgres can be added in Phase 2 if the operator
// wants stricter rollout gating.
//
// `@Public()` — the only route in this service reachable without an
// `X-Service-Token`. PM2 and the operator need liveness without holding the
// shared secret, and the response carries no person data. Do not copy this
// decorator onto anything that reads a person row.

import { Controller, Get } from '@nestjs/common';

import { Public } from '../../auth/public.decorator';
import { checkNodeFloor } from './node-floor';

@Controller('health')
export class HealthController {
  @Public()
  @Get()
  health() {
    // The node floor is reported, not assumed. NestJS 12 is ESM-only and this
    // service is CommonJS, so it loads Nest through `require(esm)`; the floor is
    // Node 26, the ecosystem minimum. A probe that answered a bare "ok" would say the same
    // thing on a host that cannot import Nest at all, which is the failure this
    // field exists to make visible. See node-floor.ts.
    const node = checkNodeFloor();
    return {
      status: node.satisfied ? 'ok' : 'degraded',
      service: 'courthive-persons',
      timestamp: new Date().toISOString(),
      node,
    };
  }
}
