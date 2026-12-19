-- 0006_add_person_revision.sql
--
-- Add a monotonic `person_revision` integer column to the `persons` table.
-- Bumped on every merge so that downstream consumers caching canonical
-- fields (HiveID's CFS `users.cached_*` columns, future readers) can
-- detect staleness via a revision check without having to re-fetch the
-- whole row on every read.
--
-- Existing rows pick up the default revision = 1.
-- New rows default to 1 at INSERT time.
-- PersonRepository.merge increments the SURVIVOR's revision.
-- Aliases (append-only) do NOT bump revision.

ALTER TABLE persons
  ADD COLUMN IF NOT EXISTS person_revision integer NOT NULL DEFAULT 1;
