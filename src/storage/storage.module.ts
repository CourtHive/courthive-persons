// StorageModule — owns the pg Pool lifecycle and exports the four
// repositories so feature modules can inject them.

import { Global, Module, OnApplicationShutdown } from '@nestjs/common';
import { Inject } from '@nestjs/common';
import { Pool } from 'pg';

import { AdapterCallRepository } from './AdapterCallRepository';
import { MergeEventBus } from './MergeEventBus';
import { MergeEventRepository } from './MergeEventRepository';
import { PersonRepository } from './PersonRepository';
import { ReviewRepository } from './ReviewRepository';
import { POSTGRES_POOL, createPostgresPool } from '../config/postgres-pool';

@Global()
@Module({
  providers: [
    {
      provide: POSTGRES_POOL,
      useFactory: () => createPostgresPool(),
    },
    PersonRepository,
    ReviewRepository,
    MergeEventRepository,
    AdapterCallRepository,
    MergeEventBus,
  ],
  exports: [
    POSTGRES_POOL,
    PersonRepository,
    ReviewRepository,
    MergeEventRepository,
    AdapterCallRepository,
    MergeEventBus,
  ],
})
export class StorageModule implements OnApplicationShutdown {
  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool) {}

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
