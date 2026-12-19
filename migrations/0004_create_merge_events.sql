-- 0004_create_merge_events.sql
--
-- Append-only log of person merges. Downstream consumers
-- (`courthive-rankings`, future sanctioning pipeline) subscribe via the
-- `/persons/events?since=...` SSE stream and rewrite their references
-- from `deprecated_id` → `survivor_id`.

CREATE TABLE IF NOT EXISTS merge_events (
  event_id     uuid PRIMARY KEY,
  survivor_id  uuid NOT NULL REFERENCES persons(person_id),
  deprecated_id uuid NOT NULL,
  occurred_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS merge_events_occurred_at_idx ON merge_events (occurred_at);
