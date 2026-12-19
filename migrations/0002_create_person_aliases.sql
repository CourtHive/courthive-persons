-- 0002_create_person_aliases.sql
--
-- (provider, externalId) → personId mapping. Strong-match lookups go
-- through this table. The UNIQUE(provider, external_id) constraint is the
-- guard against duplicate canonical persons appearing under the same
-- federation ID.

CREATE TABLE IF NOT EXISTS person_aliases (
  alias_id      uuid PRIMARY KEY,
  person_id     uuid NOT NULL REFERENCES persons(person_id),
  provider      text NOT NULL,
  external_id   text NOT NULL,
  source        text,
  observed_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, external_id)
);

CREATE INDEX IF NOT EXISTS person_aliases_person_id_idx ON person_aliases (person_id);
