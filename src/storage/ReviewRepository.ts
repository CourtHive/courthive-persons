// ReviewRepository — manual_review_queue CRUD.
//
// Phase 1 ships with the schema provisioned and a working CRUD layer,
// even though the fuzzy matcher that populates the queue lands in Phase 3.

import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import { randomUUID } from 'crypto';

import { POSTGRES_POOL } from '../config/postgres-pool';

export interface ReviewRow {
  reviewId: string;
  candidateLeft: unknown;
  candidateRight: unknown;
  confidence: number | null;
  status: 'pending' | 'merged' | 'rejected';
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
}

function rowToReview(row: any): ReviewRow {
  return {
    reviewId: row.review_id,
    candidateLeft: row.candidate_left,
    candidateRight: row.candidate_right,
    confidence: row.confidence !== null ? Number(row.confidence) : null,
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by,
  };
}

@Injectable()
export class ReviewRepository {
  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool) {}

  async findPending(limit = 50): Promise<ReviewRow[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM manual_review_queue
       WHERE status = 'pending'
       ORDER BY created_at ASC
       LIMIT $1`,
      [limit],
    );
    return rows.map(rowToReview);
  }

  async findById(reviewId: string): Promise<ReviewRow | null> {
    const { rows } = await this.pool.query(`SELECT * FROM manual_review_queue WHERE review_id = $1`, [reviewId]);
    return rows[0] ? rowToReview(rows[0]) : null;
  }

  async enqueue(args: {
    candidateLeft: unknown;
    candidateRight: unknown;
    confidence: number;
  }): Promise<ReviewRow> {
    const reviewId = randomUUID();
    const { rows } = await this.pool.query(
      `INSERT INTO manual_review_queue (review_id, candidate_left, candidate_right, confidence)
       VALUES ($1, $2::jsonb, $3::jsonb, $4)
       RETURNING *`,
      [reviewId, JSON.stringify(args.candidateLeft), JSON.stringify(args.candidateRight), args.confidence],
    );
    return rowToReview(rows[0]);
  }

  async resolve(args: {
    reviewId: string;
    status: 'merged' | 'rejected';
    resolvedBy: string;
  }): Promise<ReviewRow | null> {
    const { rows } = await this.pool.query(
      `UPDATE manual_review_queue
       SET status = $2, resolved_at = now(), resolved_by = $3
       WHERE review_id = $1 AND status = 'pending'
       RETURNING *`,
      [args.reviewId, args.status, args.resolvedBy],
    );
    return rows[0] ? rowToReview(rows[0]) : null;
  }
}
