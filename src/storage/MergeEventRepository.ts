// MergeEventRepository — append-only log read by the SSE stream.

import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import { randomUUID } from 'crypto';

import { POSTGRES_POOL } from '../config/postgres-pool';

export interface MergeEventRow {
  eventId: string;
  survivorId: string;
  deprecatedId: string;
  occurredAt: string;
}

function rowToEvent(row: any): MergeEventRow {
  return {
    eventId: row.event_id,
    survivorId: row.survivor_id,
    deprecatedId: row.deprecated_id,
    occurredAt: row.occurred_at,
  };
}

@Injectable()
export class MergeEventRepository {
  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool) {}

  async record(args: { survivorId: string; deprecatedId: string }): Promise<MergeEventRow> {
    const eventId = randomUUID();
    const { rows } = await this.pool.query(
      `INSERT INTO merge_events (event_id, survivor_id, deprecated_id)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [eventId, args.survivorId, args.deprecatedId],
    );
    return rowToEvent(rows[0]);
  }

  async findSince(since: string | null, limit = 200): Promise<MergeEventRow[]> {
    if (since) {
      const { rows } = await this.pool.query(
        `SELECT * FROM merge_events WHERE occurred_at > $1 ORDER BY occurred_at ASC LIMIT $2`,
        [since, limit],
      );
      return rows.map(rowToEvent);
    }
    const { rows } = await this.pool.query(
      `SELECT * FROM merge_events ORDER BY occurred_at ASC LIMIT $1`,
      [limit],
    );
    return rows.map(rowToEvent);
  }
}
