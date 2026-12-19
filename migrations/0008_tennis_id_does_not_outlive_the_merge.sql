-- 0008_tennis_id_does_not_outlive_the_merge.sql
--
-- `tennis_id` is an IDENTITY KEY, not a descriptive field: it is a rung on the
-- resolve ladder in `modules/resolve/resolve.service.ts`. Until now
-- `PersonRepository.merge` moved `person_aliases` onto the survivor but left
-- `tennis_id` on the retired row, and every read filters `merged_into IS NULL`
-- — so the deprecated person's tennisId resolved to NOTHING. A resolve
-- carrying it fell past the strongest rung it had left and could LIBERAL-MINT
-- a fresh duplicate, silently undoing the merge.
--
-- The repair moves the value onto the survivor (or refuses the merge when the
-- survivor already holds one). This constraint is the structural backstop that
-- makes the old state unrepresentable rather than merely un-written: a retired
-- row may not hold a tennisId at all, so no future code path can re-strand one
-- without failing loudly here.
--
-- SAFE TO ADD WITHOUT A BACKFILL, measured 2026-09-08 against the production
-- database: 0 merged rows, 0 merge_events and therefore 0 rows in violation. Had the count been non-zero this would
-- have needed a reconciliation pass first, because ALTER TABLE ... ADD
-- CHECK validates every existing row.
--
-- Wrapped in a DO block because Postgres has no `ADD CONSTRAINT IF NOT
-- EXISTS`, and the migration runner advertises itself as safe to re-run.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'persons_retired_rows_hold_no_tennis_id'
  ) THEN
    ALTER TABLE persons
      ADD CONSTRAINT persons_retired_rows_hold_no_tennis_id
      CHECK (merged_into IS NULL OR tennis_id IS NULL);
  END IF;
END $$;
