// Marks a route as reachable without an `X-Service-Token`.
//
// Use sparingly. The only legitimate case today is the liveness probe: PM2 and
// the operator need to know the process is up without holding the shared
// secret, and `/health` returns no person data. Anything that reads or writes
// a person row must stay guarded.

import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'courthive-persons:public-route';

export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
