// A `date` column is a calendar date — asserted against a real Postgres, and
// asserted again east of UTC.
//
// `persons.birth_date` is a `date`. `PersonRepository.rowToPerson` read it with
// `new Date(row.birth_date).toISOString().slice(0, 10)`, which is the exact
// one-liner `courthive-rankings` removed in #97 and `courthive-ams` found the
// hard way on a FERPA-protected date of birth (ams #153):
//
//   node-postgres builds a `date` column into a JS Date at the PROCESS'S LOCAL
//   midnight. Reading UTC components off that moves the day for any process
//   EAST of UTC — and only east of UTC.
//
// WHICH IS WHY IT SURVIVED EVERY GREEN BOARD. The developer machines run UTC-4
// and the CI runner runs UTC; both round-trip to the correct day. This repo's
// 132 unit tests could not express the defect at all, because it is a property
// of the driver and the process timezone rather than of any SQL string — A11's
// table lists exactly this shape: "a dropped ISO conversion on a `date` column
// | driver behaviour, not query text".
//
// THE FIX IS THE TYPE PARSER, in `config/postgres-pool.ts`, and it changes the
// shape of the problem rather than guarding it: with `date` arriving as a
// string there is no JS Date to read UTC components off. Measured while writing
// this spec — reintroducing the old one-liner at the call site does NOT fail,
// in any timezone, because `new Date('2005-03-14')` parses an ISO date-only
// string as UTC midnight. That is why the assertion that carries the weight is
// the one on the parser itself ("hands a date column back as a STRING"), which
// fails everywhere the moment the parser goes.
//
// `ci.yml` still runs this suite a second time under `TZ=Pacific/Auckland`
// (UTC+12/13, the harshest offset available). Stated honestly: that leg does not
// currently fail for any single-line reversion of this fix — removing the parser
// fails BOTH legs. It is kept because the defect class is timezone-dependent and
// this repo has no other way to notice one, and because `scripts/*.cjs` build
// their own pg clients and never import the parser at all.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';

import { PersonRepository } from '../../storage/PersonRepository';
import { createScratchDatabase, Scratch, seedPerson } from './harness';

// Mid-March, so a whole-day slip cannot be excused as a DST artefact, and the
// same value courthive-rankings and courthive-ams both used — a slip reproduces
// identically across the three repos.
const BIRTH_DATE = '2005-03-14';

describe('persons.birth_date — a date column is a calendar date, in every timezone', () => {
  let scratch: Scratch;
  let pool: Pool;
  let repository: PersonRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase('calendardate');
    pool = scratch.pool;
    repository = new PersonRepository(pool);
  }, 60000);

  afterAll(async () => {
    await scratch?.drop();
  });

  it('reads back the day it was written', async () => {
    const personId = await seedPerson(pool, { birthDate: BIRTH_DATE, tennisId: 'cal-1' });

    const person = await repository.findById(personId);

    // Under `TZ=Pacific/Auckland` and the default node-postgres parser this is
    // `2005-03-13`: the driver builds local midnight, and `toISOString()` reads
    // the UTC components of an instant that is still the previous day there.
    expect(person?.birthDate).toBe(BIRTH_DATE);
  }, 60000);

  it('reads back the same day through every lookup that returns a person', async () => {
    // One call site fixed is not the same as the defect being gone. Each of
    // these builds its own row object, so each is its own opportunity to
    // reintroduce the conversion.
    const personId = await seedPerson(pool, { birthDate: BIRTH_DATE, tennisId: 'cal-2' });
    await pool.query(
      `INSERT INTO person_aliases (alias_id, person_id, provider, external_id, source)
       VALUES (gen_random_uuid(), $1, 'CAL', 'cal-2-alias', 'harness')`,
      [personId],
    );

    expect((await repository.findByTennisId('cal-2'))?.birthDate).toBe(BIRTH_DATE);
    expect((await repository.findByAlias('CAL', 'cal-2-alias'))?.birthDate).toBe(BIRTH_DATE);
  }, 60000);

  it('hands a date column back as a STRING — the parser, asserted directly', async () => {
    // THE LOAD-BEARING ASSERTION, and it took a falsification run to find that
    // out. Reintroducing the old
    // `new Date(row.birth_date).toISOString().slice(0, 10)` at the call site
    // does NOT fail any test above, in any timezone — because with the parser
    // installed `row.birth_date` is the string `'2005-03-14'`, and
    // `new Date('2005-03-14')` parses an ISO date-only string as UTC midnight,
    // which round-trips correctly everywhere. The one-liner is only dangerous
    // against a JS Date built at LOCAL midnight, which is what the driver
    // returns without the parser.
    //
    // So the parser does not merely guard the defect, it makes it
    // unrepresentable — and the thing worth asserting is therefore the parser
    // itself, not a symptom of its absence. Removing it fails this immediately,
    // and in every timezone.
    const personId = await seedPerson(pool, { birthDate: BIRTH_DATE, tennisId: 'cal-parser' });

    const { rows } = await pool.query(`SELECT birth_date FROM persons WHERE person_id = $1`, [personId]);

    expect(typeof rows[0].birth_date).toBe('string');
    expect(rows[0].birth_date).toBe(BIRTH_DATE);
  }, 60000);

  it('CONTROL — the database itself has the right day, so a mismatch is ours', async () => {
    // Without this, a failure above is ambiguous between "we read it wrong" and
    // "we wrote it wrong". `::text` asks Postgres to render the date, which no
    // JS timezone can affect.
    const personId = await seedPerson(pool, { birthDate: BIRTH_DATE, tennisId: 'cal-3' });

    const { rows } = await pool.query(`SELECT birth_date::text AS day FROM persons WHERE person_id = $1`, [
      personId,
    ]);

    expect(rows[0].day).toBe(BIRTH_DATE);
  }, 60000);

  it('leaves a NULL birth date null rather than turning it into an epoch day', async () => {
    // `new Date(null)` is 1970-01-01, not null. The guard that prevents that has
    // to survive the fix.
    const personId = await seedPerson(pool, { tennisId: 'cal-4' });

    expect((await repository.findById(personId))?.birthDate).toBeNull();
  }, 60000);
});
