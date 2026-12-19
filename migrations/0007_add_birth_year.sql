-- 0007_add_birth_year.sql
--
-- Some sources publish only a birth YEAR, not a full date of birth — most
-- notably FERPA-sensitive contexts (ITA college rosters) where the exact DOB
-- is not public. `birth_year` lets those persons be minted and disambiguated
-- without fabricating a `birth_date`. `birth_date` stays the canonical field
-- when a full date is known; `birth_year` is a coarser fallback.

ALTER TABLE persons ADD COLUMN IF NOT EXISTS birth_year int;

CREATE INDEX IF NOT EXISTS persons_name_birthyear_sex_idx
  ON persons (standard_family_name, standard_given_name, birth_year, sex)
  WHERE merged_into IS NULL;
