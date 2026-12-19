-- 0003_create_manual_review_queue.sql
--
-- Phase 3 will populate this from the fuzzy matcher. Phase 1 leaves it
-- empty but provisioned so the review controllers can read it without
-- crashing.

CREATE TABLE IF NOT EXISTS manual_review_queue (
  review_id        uuid PRIMARY KEY,
  candidate_left   jsonb NOT NULL,
  candidate_right  jsonb NOT NULL,
  confidence       numeric,
  status           text NOT NULL DEFAULT 'pending',
  created_at       timestamptz NOT NULL DEFAULT now(),
  resolved_at      timestamptz,
  resolved_by      text
);

CREATE INDEX IF NOT EXISTS manual_review_queue_status_idx
  ON manual_review_queue (status)
  WHERE status = 'pending';
