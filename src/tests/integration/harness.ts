// Integration-test harness — a REAL Postgres, a REAL migration chain.
//
// WHY THIS EXISTS. `courthive-persons` is one of the repos architectural
// standard A11 names as issuing SQL with no database in CI: seven migrations,
// four repositories calling `.query(`, 132 unit tests, and not one that ever
// opened a connection. A mocked repository spec compares a query against the
// string its own author just wrote, so it cannot fail for the reason you care
// about.
//
// THE METHOD THAT MOST NEEDED THIS IS `PersonRepository.merge`. It is the
// producer for the `personMerged` wire courthive-rankings began consuming on
// 2026-09-07, and everything it does is a property of the database rather than
// of the SQL text: one transaction re-points `person_aliases`, sets
// `persons.merged_into`, bumps the survivor's `person_revision`, appends
// `merge_events`, and publishes to the in-process bus only after COMMIT.
// Whether the alias rewrite survives `UNIQUE (provider, external_id)`, whether
// a failure rolls the whole thing back, and whether a merged person is still
// reachable by the identifiers that used to find them are all questions a mock
// answers by agreeing with itself.
//
// `MergeEventRepository.findSince` matters for the same reason from the other
// end: it is the exact query the rankings subscriber's `?since=<occurredAt>`
// reconnect depends on, so a defect in its ordering or its bound is a defect in
// a cross-repo wire (**A5**) that neither repo's unit tests can see.
//
// Each spec gets its OWN scratch database, created and dropped per file, so
// specs cannot see each other's rows and need no ordering. The migration chain
// therefore also runs in full on every CI run, which is the first time it has
// been executed by anything but a developer's hand.

import { execFileSync } from 'child_process';
import * as path from 'path';
import { Pool } from 'pg';

// Imported for its SIDE EFFECT, not for `createPostgresPool`: this module
// registers the `date` type parser at load time, and `types.setTypeParser` is
// global to the `pg` module rather than per-Pool. Without this import the pools
// built below would decode `date` columns the old way and the calendar-day spec
// would test something production does not do.
import '../../config/postgres-pool';

import { requireTestDatabaseUrl } from './testDatabaseUrl';

// Where the scratch databases live. CI pointed this at the service container; a
// developer points it at a throwaway cluster
// (`TEST_DATABASE_URL=postgres://<user>@<host>:<port>/postgres`).
//
// It has NO default at all: unset, the harness throws here, at import, before
// any spec can open a connection (see ./testDatabaseUrl.ts). A harness that
// drops databases must never be one forgotten export away from a cluster with
// data in it. courthive-query's opt-in specs defaulted to the shared
// `courthive` database and then deleted rows from it, which is what that rule
// looks like when it is not followed.
const ADMIN_URL = requireTestDatabaseUrl();

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function urlFor(database: string): string {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${database}`;
  return url.toString();
}

export interface Scratch {
  pool: Pool;
  databaseName: string;
  drop: () => Promise<void>;
}

/**
 * Run the production migration runner against a named database.
 *
 * Shells out to `scripts/migrate.cjs` rather than reimplementing it, for the
 * same reason the harness exists at all: a test that reimplements the thing it
 * is testing proves something about the reimplementation and drifts from the
 * real one silently.
 */
function runMigrations(databaseName: string): void {
  execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'migrate.cjs')], {
    cwd: REPO_ROOT,
    // dotenv does not overwrite an already-set variable, so the repo's .env
    // cannot redirect this at the developer's real database.
    env: { ...process.env, DATABASE_URL: urlFor(databaseName) },
    stdio: 'pipe',
  });
}

/**
 * Create a uniquely-named scratch database and apply the full migration chain.
 */
export async function createScratchDatabase(label: string): Promise<Scratch> {
  const databaseName = `persons_it_${label}_${Math.random().toString(36).slice(2, 10)}`.toLowerCase();

  const admin = new Pool({ connectionString: urlFor('postgres') });
  try {
    await admin.query(`CREATE DATABASE ${databaseName}`);
  } finally {
    await admin.end();
  }

  runMigrations(databaseName);
  const pool = new Pool({ connectionString: urlFor(databaseName) });

  return {
    pool,
    databaseName,
    drop: async () => {
      await pool.end();
      const cleanup = new Pool({ connectionString: urlFor('postgres') });
      try {
        await cleanup.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
      } finally {
        await cleanup.end();
      }
    },
  };
}

export interface SeedPersonArgs {
  standardFamilyName?: string;
  standardGivenName?: string;
  birthDate?: string;
  sex?: string;
  nationalityCode?: string;
  tennisId?: string;
}

/**
 * Insert a `persons` row and return its id.
 *
 * `tennis_id` is UNIQUE and defaults to NULL rather than to a generated value:
 * a spec that wants two people to hold tennisIds has to say so, and the ones
 * that do not must not accidentally exercise a uniqueness constraint they were
 * not written to think about.
 */
export async function seedPerson(pool: Pool, args: SeedPersonArgs = {}): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO persons (person_id, standard_family_name, standard_given_name, birth_date, sex, nationality_code, tennis_id)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6)
     RETURNING person_id`,
    [
      args.standardFamilyName ?? 'Harness',
      args.standardGivenName ?? 'Person',
      args.birthDate ?? null,
      args.sex ?? null,
      args.nationalityCode ?? null,
      args.tennisId ?? null,
    ],
  );
  return rows[0].person_id;
}

/** Attach a `(provider, externalId)` alias to a person. */
export async function seedAlias(
  pool: Pool,
  personId: string,
  provider: string,
  externalId: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO person_aliases (alias_id, person_id, provider, external_id, source)
     VALUES (gen_random_uuid(), $1, $2, $3, 'harness')`,
    [personId, provider, externalId],
  );
}
