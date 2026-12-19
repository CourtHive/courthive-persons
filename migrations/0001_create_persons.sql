-- 0001_create_persons.sql
--
-- Canonical Person records — one row per real human across all sources.
-- `merged_into` is set on the deprecated row when a merge occurs; the
-- survivor's row stays untouched. Lookups always filter on
-- `merged_into IS NULL` unless explicitly walking history.

CREATE TABLE IF NOT EXISTS persons (
  person_id            uuid PRIMARY KEY,
  standard_family_name text,
  standard_given_name  text,
  birth_date           date,
  sex                  text,
  nationality_code     text,
  tennis_id            text UNIQUE,
  created_at           timestamptz NOT NULL DEFAULT now(),
  merged_into          uuid REFERENCES persons(person_id)
);

CREATE INDEX IF NOT EXISTS persons_name_dob_sex_idx
  ON persons (standard_family_name, standard_given_name, birth_date, sex)
  WHERE merged_into IS NULL;

CREATE INDEX IF NOT EXISTS persons_tennis_id_idx
  ON persons (tennis_id)
  WHERE merged_into IS NULL;
