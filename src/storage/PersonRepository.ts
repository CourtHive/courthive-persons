// PersonRepository — all reads/writes against `persons` + `person_aliases`.
//
// Strong-match: by alias (provider+externalId), by tennisId.
// Medium-match: by exact (familyName, givenName, birthDate, sex).
// Weak/fuzzy candidates: stubbed for Phase 1 — Phase 3 wires a real
// trigram / Levenshtein matcher and writes to `manual_review_queue`.

import { ConflictException, Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { randomUUID } from 'crypto';

import { MergeEventBus } from './MergeEventBus';
import { POSTGRES_POOL } from '../config/postgres-pool';

export interface PersonRow {
  personId: string;
  standardFamilyName: string | null;
  standardGivenName: string | null;
  birthDate: string | null;
  /** Coarse birth year for sources that publish year but not full DOB (e.g. FERPA-gated college rosters). */
  birthYear: number | null;
  sex: string | null;
  nationalityCode: string | null;
  tennisId: string | null;
  mergedInto: string | null;
  /**
   * Monotonic revision integer bumped on every merge of this person.
   * Consumers caching canonical fields read this with the row and
   * refetch on a mismatch.
   */
  personRevision: number;
}

export interface PersonAliasRow {
  aliasId: string;
  personId: string;
  provider: string;
  externalId: string;
  source: string | null;
  observedAt: string;
}

export interface PersonInsert {
  personId?: string;
  standardFamilyName?: string;
  standardGivenName?: string;
  birthDate?: string;
  birthYear?: number;
  sex?: string;
  nationalityCode?: string;
  tennisId?: string;
}

export interface AliasInsert {
  personId: string;
  provider: string;
  externalId: string;
  source?: string;
}

interface LockedPerson {
  tennisId: string | null;
  mergedInto: string | null;
}

export interface FuzzyCandidate {
  personId: string;
  confidence: number;
}

function rowToPerson(row: any): PersonRow {
  return {
    personId: row.person_id,
    standardFamilyName: row.standard_family_name,
    standardGivenName: row.standard_given_name,
    // Already the `YYYY-MM-DD` string Postgres sent — see the `date` type parser
    // in config/postgres-pool.ts. It used to be
    // `new Date(row.birth_date).toISOString().slice(0, 10)`, which moved the day
    // for any process east of UTC, on a date of birth. `?? null` rather than a
    // truthiness check so an empty string cannot become null silently.
    birthDate: row.birth_date ?? null,
    birthYear: typeof row.birth_year === 'number' ? row.birth_year : null,
    sex: row.sex,
    nationalityCode: row.nationality_code,
    tennisId: row.tennis_id,
    mergedInto: row.merged_into,
    personRevision: typeof row.person_revision === 'number' ? row.person_revision : 1,
  };
}

function rowToAlias(row: any): PersonAliasRow {
  return {
    aliasId: row.alias_id,
    personId: row.person_id,
    provider: row.provider,
    externalId: row.external_id,
    source: row.source,
    observedAt: row.observed_at,
  };
}

@Injectable()
export class PersonRepository {
  private readonly logger = new Logger(PersonRepository.name);

  constructor(
    @Inject(POSTGRES_POOL) private readonly pool: Pool,
    @Optional() private readonly bus?: MergeEventBus,
  ) {}

  async findById(personId: string): Promise<PersonRow | null> {
    const { rows } = await this.pool.query(
      `SELECT * FROM persons WHERE person_id = $1 AND merged_into IS NULL LIMIT 1`,
      [personId],
    );
    return rows[0] ? rowToPerson(rows[0]) : null;
  }

  /**
   * The `merged_into` of a row, retired or not: `undefined` when no such row
   * exists, `null` when it is live. `findById` hides retired rows by design;
   * this is for callers that need to know whether a merge already happened.
   */
  async findMergedInto(personId: string): Promise<string | null | undefined> {
    const { rows } = await this.pool.query(`SELECT merged_into FROM persons WHERE person_id = $1`, [personId]);
    return rows[0] ? rows[0].merged_into : undefined;
  }

  async findAliases(personId: string): Promise<PersonAliasRow[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM person_aliases WHERE person_id = $1 ORDER BY observed_at ASC`,
      [personId],
    );
    return rows.map(rowToAlias);
  }

  async findByAlias(provider: string, externalId: string): Promise<PersonRow | null> {
    const { rows } = await this.pool.query(
      `SELECT p.* FROM persons p
       JOIN person_aliases a ON a.person_id = p.person_id
       WHERE a.provider = $1 AND a.external_id = $2 AND p.merged_into IS NULL
       LIMIT 1`,
      [provider, externalId],
    );
    return rows[0] ? rowToPerson(rows[0]) : null;
  }

  async findByTennisId(tennisId: string): Promise<PersonRow | null> {
    const { rows } = await this.pool.query(
      `SELECT * FROM persons WHERE tennis_id = $1 AND merged_into IS NULL LIMIT 1`,
      [tennisId],
    );
    return rows[0] ? rowToPerson(rows[0]) : null;
  }

  async findByExactNameDOBSex(args: {
    standardFamilyName: string;
    standardGivenName: string;
    birthDate: string;
    sex: string;
  }): Promise<PersonRow[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM persons
       WHERE standard_family_name = $1
         AND standard_given_name = $2
         AND birth_date = $3
         AND sex = $4
         AND merged_into IS NULL`,
      [args.standardFamilyName, args.standardGivenName, args.birthDate, args.sex],
    );
    return rows.map(rowToPerson);
  }

  /**
   * Phase 1 stub — returns an empty list. Phase 3 will implement
   * trigram-based name similarity + DOB tolerance. The contract is fixed
   * so resolve.service.ts can be wired now and lit up later without
   * signature churn.
   */
  async fuzzyCandidates(_args: {
    standardFamilyName?: string;
    standardGivenName?: string;
    birthDate?: string;
    sex?: string;
  }): Promise<FuzzyCandidate[]> {
    return [];
  }

  async insert(input: PersonInsert): Promise<PersonRow> {
    const personId = input.personId ?? randomUUID();
    const { rows } = await this.pool.query(
      `INSERT INTO persons (
         person_id, standard_family_name, standard_given_name,
         birth_date, birth_year, sex, nationality_code, tennis_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        personId,
        input.standardFamilyName ?? null,
        input.standardGivenName ?? null,
        input.birthDate ?? null,
        input.birthYear ?? null,
        input.sex ?? null,
        input.nationalityCode ?? null,
        input.tennisId ?? null,
      ],
    );
    return rowToPerson(rows[0]);
  }

  async addAlias(input: AliasInsert): Promise<PersonAliasRow> {
    const aliasId = randomUUID();
    const { rows } = await this.pool.query(
      `INSERT INTO person_aliases (alias_id, person_id, provider, external_id, source)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (provider, external_id) DO UPDATE SET source = EXCLUDED.source
       RETURNING *`,
      [aliasId, input.personId, input.provider, input.externalId, input.source ?? null],
    );
    return rowToAlias(rows[0]);
  }

  /**
   * Merge two persons. The deprecated row gets `merged_into = survivor`;
   * downstream consumers learn via the SSE `personMerged` stream and
   * rewrite their references. Existing aliases on the deprecated row are
   * re-pointed to the survivor. The survivor's `person_revision` is
   * incremented inside the same transaction so consumers caching
   * canonical fields detect the change on their next read.
   *
   * A `merge_events` row is inserted as the final step of the transaction
   * so the audit log is atomic with the merge. After COMMIT, the event
   * is published to the in-process `MergeEventBus` for live SSE
   * subscribers.
   *
   * THE TENNISID MOVES TOO — see `takeTennisIdFromDeprecated`. It is part of
   * this transaction rather than a follow-up step for the same reason the
   * other four writes are: a merge that half-applies leaves an identity key
   * pointing at a row no read can see, and nothing later repairs it.
   *
   * REFUSALS COME BEFORE ANY WRITE (IDENTITY-004). Under the row locks the
   * merge refuses, with nothing written and nothing published:
   *
   * - a self-merge (409) — it would stamp `merged_into` with the row's own id
   *   and make a live person unreachable by every read;
   * - an unknown survivor or deprecated id (404) — `merge_events.deprecated_id`
   *   has no FK, so an unknown deprecated id used to commit an event and
   *   deliver it to every consumer, and an unknown survivor surfaced as a raw
   *   FK violation (500);
   * - a deprecated person already merged (409) — re-merging overwrote
   *   `merged_into` and emitted a second, contradictory event;
   * - a survivor already merged (409) — the result would point at a retired
   *   row, which no read can reach.
   */
  async merge(args: { survivorId: string; deprecatedId: string }): Promise<void> {
    if (args.survivorId === args.deprecatedId) {
      throw new ConflictException(`cannot merge ${args.deprecatedId} into itself`);
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // FIRST, because these are the only steps that can legitimately refuse.
      // Doing them before any write means a refusal costs a rollback of nothing.
      const held = await this.lockMergePair(client, args);
      const movedTennisId = await this.takeTennisIdFromDeprecated(client, args, held);
      await client.query(`UPDATE person_aliases SET person_id = $1 WHERE person_id = $2`, [
        args.survivorId,
        args.deprecatedId,
      ]);
      // `merged_into IS NULL` is already guaranteed under the lock; the predicate
      // and the rowCount check make the write itself refuse to overwrite, so the
      // guarantee does not rest on the pre-check alone.
      const marked = await client.query(
        `UPDATE persons SET merged_into = $1 WHERE person_id = $2 AND merged_into IS NULL`,
        [args.survivorId, args.deprecatedId],
      );
      if (marked.rowCount !== 1) {
        throw new ConflictException(`cannot merge ${args.deprecatedId}: it is no longer an active person`);
      }
      await client.query(`UPDATE persons SET person_revision = person_revision + 1 WHERE person_id = $1`, [
        args.survivorId,
      ]);
      const inserted = await client.query(
        `INSERT INTO merge_events (event_id, survivor_id, deprecated_id)
         VALUES ($1, $2, $3)
         RETURNING event_id, survivor_id, deprecated_id, occurred_at`,
        [randomUUID(), args.survivorId, args.deprecatedId],
      );
      await client.query('COMMIT');
      if (movedTennisId) {
        // Logged only after COMMIT: a rolled-back move must not be reported as
        // one. A federation identifier changing hands is worth a line in the
        // log — it is the one part of a merge that is otherwise invisible,
        // because unlike the aliases it leaves no row behind to inspect.
        this.logger.log(
          `merge ${args.deprecatedId} -> ${args.survivorId}: moved tennisId ${movedTennisId} onto the ` +
            'survivor, who had none. The identifier follows the person rather than the retired id.',
        );
      }
      if (this.bus) {
        const row = inserted.rows[0];
        this.bus.publish({
          eventId: row.event_id,
          survivorId: row.survivor_id,
          deprecatedId: row.deprecated_id,
          occurredAt: row.occurred_at,
        });
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Lock both rows and refuse a merge whose rows are missing or already retired.
   *
   * LOCKS FIRST, IN SORTED ORDER — see `takeTennisIdFromDeprecated` for why the
   * order matters and why the rows are locked one statement at a time. The
   * checks are made here, under the locks, rather than as a service-level
   * pre-read: a concurrent merge could retire either row between a pre-read and
   * the writes. A missing row used to be skipped silently, which is how an
   * unknown deprecated id reached `merge_events` and the consumers.
   */
  private async lockMergePair(
    client: PoolClient,
    args: { survivorId: string; deprecatedId: string },
  ): Promise<Map<string, LockedPerson>> {
    const held = new Map<string, LockedPerson>();
    const ids = [args.survivorId, args.deprecatedId].sort((a, b) => a.localeCompare(b));
    for (const personId of ids) {
      const { rows } = await client.query(
        `SELECT person_id, tennis_id, merged_into FROM persons WHERE person_id = $1 FOR UPDATE`,
        [personId],
      );
      if (rows[0]) held.set(personId, { tennisId: rows[0].tennis_id, mergedInto: rows[0].merged_into });
    }

    for (const [role, personId] of [
      ['survivor', args.survivorId],
      ['deprecated', args.deprecatedId],
    ] as const) {
      const row = held.get(personId);
      if (!row) throw new NotFoundException(`cannot merge: ${role} person not found: ${personId}`);
      if (row.mergedInto) {
        throw new ConflictException(
          `cannot merge: ${role} person ${personId} is already merged into ${row.mergedInto}`,
        );
      }
    }
    return held;
  }

  /**
   * Move `tennis_id` from the deprecated row onto the survivor, and refuse the
   * merge outright when both hold one.
   *
   * WHY IT MOVES AT ALL. `tennis_id` is an identity key, not a description of
   * a person: `ResolveService` reads it as rung 1b of its ladder, directly
   * below the alias rung and directly above exact name+DOB+sex, fuzzy, and a
   * LIBERAL MINT. Every read on this table filters `merged_into IS NULL`, so a
   * tennisId left on a retired row is not merely stale — it is unreachable,
   * and the ladder falls straight past it. The next resolve arriving with the
   * deprecated person's tennisId mints a THIRD person, which neither merge
   * consumer knows about: competition-factory-server's `PersonsClient` has
   * already rewritten `users` onto the survivor and courthive-rankings'
   * `MergeSubscriber` has already rewritten `point_awards`, `ranking_entries`
   * and `current_rankings`. The merge undoes itself, silently.
   *
   * Aliases were never exposed to this because they MOVE. This makes the
   * tennisId behave the same way, which is the point: one rule for identity
   * keys, not two. It is also the rule `persons_observed` was given in
   * courthive-rankings #100 — fill the gap, never overwrite.
   *
   * WHY BOTH-HOLD IS REFUSED RATHER THAN RESOLVED. When the survivor already
   * holds a tennisId there are only three things to do with the deprecated
   * one, and two of them are wrong. Dropping it reproduces the exact defect
   * above — an identifier that used to name this human now names nobody, and
   * the next resolve carrying it mints a duplicate. Keeping it on the retired
   * row is the status quo, which is the defect. So the merge is refused, and
   * refused BEFORE anything is written. Two different federation identifiers
   * on one human is a genuine identity conflict, and which one survives is a
   * question this service has no basis to answer on an operator's behalf —
   * silently minting a duplicate is the current answer and it is worse than an
   * error. NOTE that there is no endpoint today for retiring the losing
   * tennisId; that remedy is scoped in the PR rather than folded in here.
   *
   * `ConflictException` from a repository is a deliberate small layering
   * break. The check has to be inside the transaction, under the row locks, or
   * it races — a service-level pre-check would read state it cannot hold. So
   * the decision is made here, and saying what it means here is what gets both
   * `POST /persons/merge` and `POST /persons/review/:id` a 409 with a usable
   * message instead of a 500.
   *
   * LOCKS FIRST, IN SORTED ORDER. Two merges naming the same pair in opposite
   * roles would otherwise deadlock, and under READ COMMITTED a concurrent
   * merge could move a value out from under this one's read and leave the
   * survivor claiming a tennisId that now belongs elsewhere — caught by the
   * UNIQUE constraint, but as a raw constraint violation rather than a
   * decision. Sorted acquisition is the same deadlock-avoidance rule
   * `tournamentMutex` uses in competition-factory-server. Locked one statement
   * at a time rather than with `WHERE person_id = ANY(...) ORDER BY person_id
   * FOR UPDATE`, because that form sorts AFTER locking whenever the planner
   * chooses a sort node, which is precisely when the ordering was needed.
   *
   * The two UPDATEs are ordered clear-then-set, not set-then-clear:
   * `tennis_id` is table-wide `UNIQUE` including retired rows, and the
   * constraint is immediate, so setting the survivor first would collide with
   * the value the deprecated row still holds.
   */
  private async takeTennisIdFromDeprecated(
    client: PoolClient,
    args: { survivorId: string; deprecatedId: string },
    held: Map<string, LockedPerson>,
  ): Promise<string | null> {
    const deprecatedTennisId = held.get(args.deprecatedId)?.tennisId ?? null;
    if (!deprecatedTennisId) return null;

    const survivorTennisId = held.get(args.survivorId)?.tennisId ?? null;
    if (survivorTennisId) {
      throw new ConflictException(
        `cannot merge ${args.deprecatedId} into ${args.survivorId}: both hold a tennisId ` +
          `(${survivorTennisId} and ${deprecatedTennisId}). A tennisId must follow the person, and only one ` +
          'can survive on the merged record. Retire the losing identifier first, then merge.',
      );
    }

    await client.query(`UPDATE persons SET tennis_id = NULL WHERE person_id = $1`, [args.deprecatedId]);
    await client.query(`UPDATE persons SET tennis_id = $1 WHERE person_id = $2`, [deprecatedTennisId, args.survivorId]);
    return deprecatedTennisId;
  }
}
