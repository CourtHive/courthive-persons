// AdapterCallRepository — every ProviderAdapter invocation writes a row
// here. Used for debugging, rate-limit accounting, and audit.

import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import { randomUUID } from 'crypto';

import { POSTGRES_POOL } from '../config/postgres-pool';

export type AdapterCallStatus = 'ok' | 'not_found' | 'error' | 'rate_limited';
export type AdapterOperation = 'fetchByExternalId' | 'search' | 'pullRoster' | 'refresh';

export interface AdapterCallInsert {
  provider: string;
  operation: AdapterOperation;
  request: unknown;
  status: AdapterCallStatus;
  responseMeta?: unknown;
  durationMs?: number;
}

@Injectable()
export class AdapterCallRepository {
  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool) {}

  async record(entry: AdapterCallInsert): Promise<void> {
    const callId = randomUUID();
    await this.pool.query(
      `INSERT INTO adapter_calls (call_id, provider, operation, request, status, response_meta, duration_ms)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7)`,
      [
        callId,
        entry.provider,
        entry.operation,
        JSON.stringify(entry.request ?? {}),
        entry.status,
        entry.responseMeta !== undefined ? JSON.stringify(entry.responseMeta) : null,
        entry.durationMs ?? null,
      ],
    );
  }
}
