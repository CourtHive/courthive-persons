// Root module. Storage is @Global so feature modules don't need to
// re-import it.
//
// IMPORTANT — Express route registration order:
//   EventsModule must be imported BEFORE PersonsModule because both
//   controllers mount at @Controller('persons'). EventsController has
//   the static `@Sse('events')` route; PersonsController has the
//   dynamic `@Get(':id')` route. Express path-to-regexp dispatches in
//   registration order — first match wins — so without this ordering
//   the wildcard `:id` swallows `/persons/events` and the SSE handler
//   never runs. The DB then throws "invalid input syntax for type
//   uuid: 'events'" → HTTP 500.
//
// AUTH — the ServiceTokenGuard is registered here as an APP_GUARD, i.e.
// GLOBALLY, so every route in every module is guarded by default and a new
// controller cannot ship unauthenticated by omission. Routes opt OUT with
// `@Public()` (only /health does). See src/auth/service-token.guard.ts.

import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';

import { AdaptersModule } from './modules/adapters/adapters.module';
import { EventsModule } from './modules/events/events.module';
import { HealthModule } from './modules/health/health.module';
import { ImportModule } from './modules/import/import.module';
import { PersonsModule } from './modules/persons/persons.module';
import { ResolveModule } from './modules/resolve/resolve.module';
import { ReviewModule } from './modules/review/review.module';
import { StorageModule } from './storage/storage.module';
import { SERVICE_AUTH_CONFIG } from './auth/service-auth.tokens';
import { ServiceTokenGuard } from './auth/service-token.guard';
import { loadServiceAuthConfig } from './config/env';

@Module({
  imports: [
    StorageModule,
    AdaptersModule,
    EventsModule,
    PersonsModule,
    ResolveModule,
    ReviewModule,
    ImportModule,
    HealthModule,
  ],
  providers: [
    { provide: SERVICE_AUTH_CONFIG, useFactory: () => loadServiceAuthConfig() },
    { provide: APP_GUARD, useClass: ServiceTokenGuard },
  ],
})
export class AppModule {}
