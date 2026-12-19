// `PersonRepository.merge`, against a real Postgres — the PRODUCER for the
// `personMerged` wire.
//
// courthive-rankings began consuming this event on 2026-09-07
// (rankings #99), rewriting `point_awards`, `ranking_entries` and
// `current_rankings` onto the survivor. competition-factory-server has consumed
// it since HiveID Phase 1. Neither can be more correct than what this method
// writes, and until now nothing exercised it against a database.
//
// Everything below is a property of the database rather than of the SQL text:
// whether the alias rewrite survives `UNIQUE (provider, external_id)`, whether
// the four statements commit or roll back together, whether a merged person is
// still reachable by the identifiers that used to find them, and what the event
// row the consumers page through actually contains.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { HttpException } from '@nestjs/common';
import { Pool } from 'pg';

import { MergeEventBus } from '../../storage/MergeEventBus';
import { MergeEventRepository } from '../../storage/MergeEventRepository';
import { ReviewRepository } from '../../storage/ReviewRepository';
import { ReviewService } from '../../modules/review/review.service';
import { ResolveService } from '../../modules/resolve/resolve.service';
import { PersonRepository } from '../../storage/PersonRepository';
import { createScratchDatabase, Scratch, seedAlias, seedPerson } from './harness';

describe('PersonRepository.merge — one transaction, four tables of consequence', () => {
  let scratch: Scratch;
  let pool: Pool;
  let repository: PersonRepository;
  let events: MergeEventRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase('personmerge');
    pool = scratch.pool;
    repository = new PersonRepository(pool);
    events = new MergeEventRepository(pool);
  }, 60000);

  beforeEach(async () => {
    // Each test builds its own people. Truncating keeps one test's survivor
    // from satisfying another test's "nothing is left on the deprecated id".
    await pool.query('TRUNCATE merge_events, person_aliases, persons CASCADE');
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  it('moves the aliases, marks the deprecated row, bumps the survivor and records the event', async () => {
    const survivorId = await seedPerson(pool, { standardFamilyName: 'Survivor' });
    const deprecatedId = await seedPerson(pool, { standardFamilyName: 'Deprecated' });
    await seedAlias(pool, survivorId, 'FED', 'S-1');
    await seedAlias(pool, deprecatedId, 'ITF', 'D-1');
    await seedAlias(pool, deprecatedId, 'RATINGS', 'D-2');

    await repository.merge({ survivorId, deprecatedId });

    // 1. Aliases follow the person. This is what makes a later resolve by a
    //    federation id land on the survivor instead of a retired row.
    const aliases = await repository.findAliases(survivorId);
    expect(aliases.map((alias) => `${alias.provider}:${alias.externalId}`).sort((a, b) => a.localeCompare(b))).toEqual([
      'FED:S-1',
      'ITF:D-1',
      'RATINGS:D-2',
    ]);
    expect(await repository.findAliases(deprecatedId)).toEqual([]);

    // 2. The deprecated row is marked, not deleted — the history stays.
    const { rows } = await pool.query(`SELECT merged_into FROM persons WHERE person_id = $1`, [deprecatedId]);
    expect(rows[0].merged_into).toBe(survivorId);

    // 3. The survivor's revision moves, which is how CFS and rankings know a
    //    cached copy of the canonical fields is stale.
    expect((await repository.findById(survivorId))?.personRevision).toBe(2);

    // 4. The event the consumers read, with both ids and an instant.
    const recorded = await events.findSince(null);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ survivorId, deprecatedId });
    expect(recorded[0].occurredAt).toBeTruthy();
  }, 60000);

  it('makes the deprecated person unreachable by every lookup', async () => {
    // Every read filters `merged_into IS NULL`. That is what stops a consumer
    // resolving to a retired id — and it is worth asserting per lookup, because
    // each carries the predicate separately and any one could lose it.
    const survivorId = await seedPerson(pool, { standardFamilyName: 'Reach', standardGivenName: 'Able' });
    const deprecatedId = await seedPerson(pool, {
      standardFamilyName: 'Gone',
      standardGivenName: 'Away',
      birthDate: '2001-02-03',
      sex: 'MALE',
    });
    await seedAlias(pool, deprecatedId, 'ITF', 'GONE-1');

    await repository.merge({ survivorId, deprecatedId });

    expect(await repository.findById(deprecatedId)).toBeNull();
    expect(
      await repository.findByExactNameDOBSex({
        standardFamilyName: 'Gone',
        standardGivenName: 'Away',
        birthDate: '2001-02-03',
        sex: 'MALE',
      }),
    ).toEqual([]);
    // The alias, however, now points at the survivor — so the strongest rung of
    // the resolve ladder still answers, and answers correctly.
    expect((await repository.findByAlias('ITF', 'GONE-1'))?.personId).toBe(survivorId);
  }, 60000);

  it('moves the tennisId onto a survivor who has none, so the deprecated id still resolves', async () => {
    // THE REPAIR. This test used to assert the opposite, under the heading
    // "RECORDS A GAP — a tennisId does NOT follow the merge, and becomes
    // unresolvable", and said in its own comment that it was not an
    // endorsement. It is rewritten rather than deleted because it is the
    // falsification anchor: it is what went red when the fix landed.
    //
    // `tennis_id` is an identity key — rung 1b of the resolve ladder — so it
    // now follows the person exactly as the aliases do. The value MOVES rather
    // than being copied: `tennis_id` is table-wide UNIQUE including retired
    // rows, so a copy is not available even in principle.
    const survivorId = await seedPerson(pool, { standardFamilyName: 'Survivor' });
    const deprecatedId = await seedPerson(pool, { tennisId: 'DEPRECATED-TID' });

    expect((await repository.findByTennisId('DEPRECATED-TID'))?.personId).toBe(deprecatedId);

    await repository.merge({ survivorId, deprecatedId });

    // The identifier resolves, and it resolves to the survivor.
    expect((await repository.findByTennisId('DEPRECATED-TID'))?.personId).toBe(survivorId);
    expect((await repository.findById(survivorId))?.tennisId).toBe('DEPRECATED-TID');

    // And it is GONE from the retired row rather than duplicated onto both —
    // which is what keeps the UNIQUE constraint satisfiable and what migration
    // 0008's CHECK now enforces structurally.
    const { rows } = await pool.query(`SELECT tennis_id FROM persons WHERE person_id = $1`, [deprecatedId]);
    expect(rows[0].tennis_id).toBeNull();
  }, 60000);

  it('stops the resolve ladder minting a duplicate for a merged person tennisId', async () => {
    // THE BLAST RADIUS, end to end, and the reason the repository-level test
    // above is not sufficient on its own. `ResolveService` runs
    // alias -> tennisId -> exact name+DOB+sex -> fuzzy -> LIBERAL MINT. Before
    // the fix the tennisId rung answered NOTHING for a merged person, so a
    // resolve carrying that id fell past the strongest rung it had left and
    // minted a THIRD person — one that neither merge consumer knows about,
    // because competition-factory-server has already rewritten `users` and
    // courthive-rankings has already rewritten `point_awards`,
    // `ranking_entries` and `current_rankings` onto the survivor. The merge
    // undid itself.
    //
    // The fragment below is built so that ONLY the tennisId rung can save it:
    // the alias pair is novel, so rung 1 cannot fire; the name and date of
    // birth match neither person, so the medium rung cannot fire; and it is
    // complete enough to MINT, so a fall-through is a visible duplicate rather
    // than an `incomplete`. That is what makes this a falsifier and not a
    // tautology.
    const survivorId = await seedPerson(pool, { standardFamilyName: 'Kept', standardGivenName: 'Alive' });
    const deprecatedId = await seedPerson(pool, { tennisId: 'LADDER-TID' });
    await repository.merge({ survivorId, deprecatedId });

    const resolver = new ResolveService(repository);
    const result = await resolver.resolve({
      tennisId: 'LADDER-TID',
      standardFamilyName: 'Nomatch',
      standardGivenName: 'Whatsoever',
      birthDate: '1990-06-15',
      sex: 'FEMALE',
      personOtherIds: [{ provider: 'ITF', externalId: 'NEVER-SEEN-BEFORE' }],
    });

    expect(result.status).toBe('resolved');
    expect(result.personId).toBe(survivorId);

    // No third person was created. Two rows, not three.
    const { rows } = await pool.query(`SELECT count(*)::int AS total FROM persons`);
    expect(rows[0].total).toBe(2);
  }, 60000);

  it('REFUSES the merge when both hold a tennisId, and writes nothing at all', async () => {
    // `tennis_id` is table-wide UNIQUE, so when the survivor already holds one
    // the deprecated value has nowhere to go. The three available answers are
    // to drop it, to strand it, or to refuse — and the first two are both the
    // original defect: an identifier that used to name this human names nobody,
    // and the next resolve carrying it mints a duplicate. Which of two
    // federation identifiers survives is not a question this service can answer
    // on an operator's behalf, so it refuses, and it refuses BEFORE any write.
    const survivorId = await seedPerson(pool, { standardFamilyName: 'Holder', tennisId: 'SURVIVOR-TID' });
    const deprecatedId = await seedPerson(pool, { standardFamilyName: 'Other', tennisId: 'DEPRECATED-TID' });
    await seedAlias(pool, deprecatedId, 'ITF', 'REFUSE-1');

    await expect(repository.merge({ survivorId, deprecatedId })).rejects.toThrow(/both hold a tennisId/);

    // NOTHING was written — the refusal is not a partial merge. Every one of
    // the four tables of consequence is checked, because a refusal that left
    // any single one of them changed would be worse than the defect it
    // replaces: the consumers would never hear about it.
    expect((await repository.findAliases(deprecatedId)).map((alias) => alias.externalId)).toEqual(['REFUSE-1']);
    expect(await repository.findAliases(survivorId)).toEqual([]);
    expect((await repository.findById(deprecatedId))?.mergedInto ?? null).toBeNull();
    expect((await repository.findById(survivorId))?.personRevision).toBe(1);
    expect(await events.findSince(null)).toEqual([]);

    // Both identifiers still resolve to the people who held them.
    expect((await repository.findByTennisId('SURVIVOR-TID'))?.personId).toBe(survivorId);
    expect((await repository.findByTennisId('DEPRECATED-TID'))?.personId).toBe(deprecatedId);
  }, 60000);

  it('leaves the survivor tennisId alone when the deprecated person has none', async () => {
    // FILL THE GAP, NEVER OVERWRITE — the same rule `persons_observed` was
    // given in courthive-rankings #100.
    //
    // Honest note on this one: unlike its four neighbours it also passes
    // against the old code, because nothing moved there either. It is not a
    // falsifier of the original defect; it guards a branch of the NEW code
    // that no other test reaches — the early return when the deprecated row
    // holds nothing — and it is the assertion that would go red if a later
    // change made the move unconditional and clobbered the survivor.
    const survivorId = await seedPerson(pool, { standardFamilyName: 'Keeps', tennisId: 'KEEP-TID' });
    const deprecatedId = await seedPerson(pool, { standardFamilyName: 'Bare' });

    await repository.merge({ survivorId, deprecatedId });

    expect((await repository.findById(survivorId))?.tennisId).toBe('KEEP-TID');
    expect((await repository.findByTennisId('KEEP-TID'))?.personId).toBe(survivorId);
    expect((await repository.findById(survivorId))?.personRevision).toBe(2);
  }, 60000);

  it('carries a tennisId along a merge CHAIN, so the earliest id reaches the final survivor', async () => {
    // A(tid) -> B -> C. `merged_into` is NOT collapsed — the neighbouring test
    // asserts that A still points at B rather than at C — so anything that
    // resolved by WALKING `merged_into` would have to walk it recursively, with
    // the cycle and depth handling that implies, on every tennisId lookup.
    //
    // Moving the value instead makes the chain fall out for free: B holds the
    // identifier after the first merge and is therefore just an ordinary
    // survivor-holds-one case at the second. This property is the strongest
    // practical argument for moving over redirecting, and it is why it is
    // asserted rather than left to the reader.
    const a = await seedPerson(pool, { standardFamilyName: 'A', tennisId: 'CHAIN-TID' });
    const b = await seedPerson(pool, { standardFamilyName: 'B' });
    const c = await seedPerson(pool, { standardFamilyName: 'C' });

    await repository.merge({ survivorId: b, deprecatedId: a });
    expect((await repository.findByTennisId('CHAIN-TID'))?.personId).toBe(b);

    await repository.merge({ survivorId: c, deprecatedId: b });
    expect((await repository.findByTennisId('CHAIN-TID'))?.personId).toBe(c);

    // Neither retired row kept a copy on the way through.
    const { rows } = await pool.query(`SELECT person_id, tennis_id FROM persons WHERE person_id = ANY($1::uuid[])`, [
      [a, b],
    ]);
    expect(rows.every((row: any) => row.tennis_id === null)).toBe(true);
  }, 60000);

  it('refuses at the SCHEMA level to let a retired row hold a tennisId', async () => {
    // Migration 0008. The repository is one code path; the constraint is what
    // makes the old state unrepresentable, so a future writer cannot re-strand
    // an identifier on a row no read can see without failing loudly. Asserted
    // by writing SQL directly rather than through the repository, because
    // going through the repository would test the repository again.
    //
    // Safe to add with no backfill: measured 2026-09-08 on the single
    // production database, 0 rows were in violation.
    const survivorId = await seedPerson(pool, { standardFamilyName: 'Live' });
    const deprecatedId = await seedPerson(pool, { standardFamilyName: 'Retired' });
    await repository.merge({ survivorId, deprecatedId });

    await expect(
      pool.query(`UPDATE persons SET tennis_id = $1 WHERE person_id = $2`, ['SNEAKY-TID', deprecatedId]),
    ).rejects.toThrow(/persons_retired_rows_hold_no_tennis_id/);
  }, 60000);

  it('is ONE transaction — a failure AFTER the first write rolls everything back', async () => {
    // THE FAILURE POINT IS THE WHOLE TEST. The obvious version of this — merge
    // onto an id that does not exist — proves nothing: `person_aliases.person_id`
    // carries its own FK to `persons`, so the FIRST statement fails and there is
    // nothing to roll back. Falsified by deleting BEGIN/COMMIT/ROLLBACK, which
    // left that version green.
    //
    // So the client is wrapped to fail on the `merge_events` INSERT — the LAST
    // statement, after the alias rewrite, the `merged_into` stamp and the
    // revision bump have all succeeded inside the transaction. Without the
    // transaction those three would be committed and the merge would be
    // permanently half-applied, with no event to tell any consumer it happened.
    const survivorId = await seedPerson(pool, { standardFamilyName: 'Atomic' });
    const deprecatedId = await seedPerson(pool, { standardFamilyName: 'Rollback' });
    await seedAlias(pool, deprecatedId, 'ITF', 'ATOM-1');

    // Wraps the REAL pool rather than replacing it: every other statement still
    // executes against Postgres, so this cannot pass on SQL the server would
    // reject.
    // A plain delegate, not a Proxy: `merge` only ever calls `connect()`,
    // `client.query()` and `client.release()`, and a Proxy over a pg Client has
    // to get method binding right for every property it does not intercept —
    // which is a way to fail this test for reasons that have nothing to do with
    // the transaction.
    const failingPool = {
      connect: async () => {
        const client = await pool.connect();
        return {
          query: (sql: any, params?: any) =>
            typeof sql === 'string' && sql.includes('INSERT INTO merge_events')
              ? Promise.reject(new Error('merge_events insert exploded'))
              : client.query(sql, params),
          release: () => client.release(),
        };
      },
    } as any;

    await expect(new PersonRepository(failingPool).merge({ survivorId, deprecatedId })).rejects.toThrow(
      /merge_events insert exploded/,
    );

    // All three earlier writes rolled back.
    expect((await repository.findAliases(deprecatedId)).map((alias) => alias.externalId)).toEqual(['ATOM-1']);
    expect(await repository.findAliases(survivorId)).toEqual([]);
    expect((await repository.findById(deprecatedId))?.mergedInto ?? null).toBeNull();
    expect((await repository.findById(survivorId))?.personRevision).toBe(1);
    expect(await events.findSince(null)).toEqual([]);
  }, 60000);

  it('appends one event per merge, so a chain is fully replayable', async () => {
    // A→B then B→C. Each merge is its own event, and a consumer replaying from
    // the beginning applies them in the order they occurred.
    const a = await seedPerson(pool, { standardFamilyName: 'A' });
    const b = await seedPerson(pool, { standardFamilyName: 'B' });
    const c = await seedPerson(pool, { standardFamilyName: 'C' });

    await repository.merge({ survivorId: b, deprecatedId: a });
    await repository.merge({ survivorId: c, deprecatedId: b });

    const recorded = await events.findSince(null);
    expect(recorded.map((event) => `${event.deprecatedId}->${event.survivorId}`)).toEqual([`${a}->${b}`, `${b}->${c}`]);

    // The chain is NOT collapsed: A still points at B, not at C. Anything that
    // needs the final survivor has to walk it, and this records that it must.
    const { rows } = await pool.query(`SELECT person_id, merged_into FROM persons WHERE person_id = ANY($1::uuid[])`, [
      [a, b],
    ]);
    const byId = Object.fromEntries(rows.map((row: any) => [row.person_id, row.merged_into]));
    expect(byId[a]).toBe(b);
    expect(byId[b]).toBe(c);
  }, 60000);
});

/** Await a refusal and assert its HTTP status and message. */
async function expectRefusal(promise: Promise<unknown>, status: number, message: RegExp): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(HttpException);
  expect((caught as HttpException).getStatus()).toBe(status);
  expect((caught as Error).message).toMatch(message);
}

describe('PersonRepository.merge — refuses before any write (IDENTITY-004)', () => {
  // Every refusal here is asserted the same way: the HTTP status the endpoint
  // will answer with, NO `merge_events` row, and NOTHING published on the bus.
  // The event row is the part that matters most: `merge_events.deprecated_id`
  // has no FK, and the consumers (competition-factory-server, courthive-rankings)
  // rewrite their references from whatever that table says.
  let scratch: Scratch;
  let pool: Pool;
  let bus: MergeEventBus;
  let published: string[];
  let repository: PersonRepository;
  let events: MergeEventRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase('mergeguards');
    pool = scratch.pool;
    bus = new MergeEventBus();
    published = [];
    bus.events$.subscribe((event) => published.push(`${event.deprecatedId}->${event.survivorId}`));
    repository = new PersonRepository(pool, bus);
    events = new MergeEventRepository(pool);
  }, 60000);

  beforeEach(async () => {
    await pool.query('TRUNCATE merge_events, manual_review_queue, person_aliases, persons CASCADE');
    published.length = 0;
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';

  async function mergedInto(personId: string): Promise<string | null> {
    const { rows } = await pool.query(`SELECT merged_into FROM persons WHERE person_id = $1`, [personId]);
    return rows[0]?.merged_into ?? null;
  }

  it('refuses a self-merge, which would retire a live person into themself', async () => {
    const personId = await seedPerson(pool, { standardFamilyName: 'Self' });
    await seedAlias(pool, personId, 'ITF', 'SELF-1');

    await expectRefusal(repository.merge({ survivorId: personId, deprecatedId: personId }), 409, /into itself/);

    expect(await mergedInto(personId)).toBeNull();
    expect((await repository.findById(personId))?.personRevision).toBe(1);
    expect((await repository.findByAlias('ITF', 'SELF-1'))?.personId).toBe(personId);
    expect(await events.findSince(null)).toEqual([]);
    expect(published).toEqual([]);
  }, 60000);

  it('refuses a self-merge of a person holding a tennisId as a self-merge, not as a tennisId conflict', async () => {
    const personId = await seedPerson(pool, { standardFamilyName: 'Self', tennisId: 'SELF-TID' });

    await expectRefusal(repository.merge({ survivorId: personId, deprecatedId: personId }), 409, /into itself/);

    expect(await mergedInto(personId)).toBeNull();
    expect((await repository.findByTennisId('SELF-TID'))?.personId).toBe(personId);
    expect(await events.findSince(null)).toEqual([]);
    expect(published).toEqual([]);
  }, 60000);

  it('refuses an unknown survivor with a 404 rather than a foreign-key 500', async () => {
    const deprecatedId = await seedPerson(pool, { standardFamilyName: 'Orphan' });
    await seedAlias(pool, deprecatedId, 'ITF', 'ORPHAN-1');

    await expectRefusal(repository.merge({ survivorId: UNKNOWN_ID, deprecatedId }), 404, /survivor person not found/);

    expect(await mergedInto(deprecatedId)).toBeNull();
    expect((await repository.findByAlias('ITF', 'ORPHAN-1'))?.personId).toBe(deprecatedId);
    expect(await events.findSince(null)).toEqual([]);
    expect(published).toEqual([]);
  }, 60000);

  it('refuses an unknown deprecated id instead of recording and delivering a merge of nobody', async () => {
    const survivorId = await seedPerson(pool, { standardFamilyName: 'Real' });

    await expectRefusal(repository.merge({ survivorId, deprecatedId: UNKNOWN_ID }), 404, /deprecated person not found/);

    expect((await repository.findById(survivorId))?.personRevision).toBe(1);
    expect(await events.findSince(null)).toEqual([]);
    expect(published).toEqual([]);
  }, 60000);

  it('refuses to re-merge a deprecated person who is already merged, leaving merged_into as it was', async () => {
    const first = await seedPerson(pool, { standardFamilyName: 'First' });
    const second = await seedPerson(pool, { standardFamilyName: 'Second' });
    const retired = await seedPerson(pool, { standardFamilyName: 'Retired' });
    await repository.merge({ survivorId: first, deprecatedId: retired });
    const before = await events.findSince(null);
    published.length = 0;

    await expectRefusal(
      repository.merge({ survivorId: second, deprecatedId: retired }),
      409,
      /deprecated person .* is already merged into/,
    );

    expect(await mergedInto(retired)).toBe(first);
    expect((await repository.findById(second))?.personRevision).toBe(1);
    expect(await events.findSince(null)).toEqual(before);
    expect(published).toEqual([]);
  }, 60000);

  it('refuses a survivor who is already merged, which would point the merge at a retired row', async () => {
    const live = await seedPerson(pool, { standardFamilyName: 'Live' });
    const retiredSurvivor = await seedPerson(pool, { standardFamilyName: 'RetiredSurvivor' });
    const deprecatedId = await seedPerson(pool, { standardFamilyName: 'Deprecated', tennisId: 'CHAIN-GUARD-TID' });
    await repository.merge({ survivorId: live, deprecatedId: retiredSurvivor });
    const before = await events.findSince(null);
    published.length = 0;

    await expectRefusal(
      repository.merge({ survivorId: retiredSurvivor, deprecatedId }),
      409,
      /survivor person .* is already merged into/,
    );

    expect(await mergedInto(deprecatedId)).toBeNull();
    expect((await repository.findByTennisId('CHAIN-GUARD-TID'))?.personId).toBe(deprecatedId);
    expect(await events.findSince(null)).toEqual(before);
    expect(published).toEqual([]);
  }, 60000);

  describe('ReviewService.resolveReview — a retry returns the prior result', () => {
    async function seedReview(): Promise<string> {
      const review = await new ReviewRepository(pool).enqueue({
        candidateLeft: {},
        candidateRight: {},
        confidence: 0.9,
      });
      return review.reviewId;
    }

    it('completes a review whose merge committed but whose review update failed, without merging again', async () => {
      const survivorId = await seedPerson(pool, { standardFamilyName: 'Survivor' });
      const deprecatedId = await seedPerson(pool, { standardFamilyName: 'Deprecated' });
      const reviewId = await seedReview();

      // The review UPDATE fails once, AFTER the merge transaction has committed.
      const realReviews = new ReviewRepository(pool);
      let failNext = true;
      const flakyReviews = Object.assign(Object.create(ReviewRepository.prototype), realReviews, {
        resolve: async (args: Parameters<ReviewRepository['resolve']>[0]) => {
          if (failNext) {
            failNext = false;
            throw new Error('review update exploded');
          }
          return realReviews.resolve(args);
        },
      }) as ReviewRepository;
      const service = new ReviewService(flakyReviews, repository);
      const request = { reviewId, decision: 'merge' as const, survivorId, deprecatedId, resolvedBy: 'it' };

      await expect(service.resolveReview(request)).rejects.toThrow(/review update exploded/);
      expect(await mergedInto(deprecatedId)).toBe(survivorId);
      expect((await realReviews.findById(reviewId))?.status).toBe('pending');
      const afterFirst = await events.findSince(null);
      expect(afterFirst).toHaveLength(1);
      published.length = 0;

      const retried = await service.resolveReview(request);

      expect(retried).toMatchObject({ mergedFrom: deprecatedId, mergedInto: survivorId });
      expect(retried.review.status).toBe('merged');
      expect(await events.findSince(null)).toEqual(afterFirst);
      expect(published).toEqual([]);
      expect((await repository.findById(survivorId))?.personRevision).toBe(2);
    }, 60000);

    it('returns the prior result for a review already resolved as merged, writing no second event', async () => {
      const survivorId = await seedPerson(pool, { standardFamilyName: 'Survivor' });
      const deprecatedId = await seedPerson(pool, { standardFamilyName: 'Deprecated' });
      const reviewId = await seedReview();
      const service = new ReviewService(new ReviewRepository(pool), repository);
      const request = { reviewId, decision: 'merge' as const, survivorId, deprecatedId, resolvedBy: 'it' };

      const first = await service.resolveReview(request);
      const afterFirst = await events.findSince(null);
      published.length = 0;

      const second = await service.resolveReview(request);

      expect(second).toEqual(first);
      expect(await events.findSince(null)).toEqual(afterFirst);
      expect(published).toEqual([]);
    }, 60000);

    it('refuses a merge resolution of a review already merged as a different pair', async () => {
      const survivorId = await seedPerson(pool, { standardFamilyName: 'Survivor' });
      const deprecatedId = await seedPerson(pool, { standardFamilyName: 'Deprecated' });
      const other = await seedPerson(pool, { standardFamilyName: 'Other' });
      const reviewId = await seedReview();
      const service = new ReviewService(new ReviewRepository(pool), repository);
      await service.resolveReview({ reviewId, decision: 'merge', survivorId, deprecatedId, resolvedBy: 'it' });
      const afterFirst = await events.findSince(null);
      published.length = 0;

      await expectRefusal(
        service.resolveReview({
          reviewId,
          decision: 'merge',
          survivorId: deprecatedId,
          deprecatedId: other,
          resolvedBy: 'it',
        }),
        409,
        /already resolved as merged/,
      );

      expect(await mergedInto(other)).toBeNull();
      expect(await events.findSince(null)).toEqual(afterFirst);
      expect(published).toEqual([]);
    }, 60000);
  });
});
