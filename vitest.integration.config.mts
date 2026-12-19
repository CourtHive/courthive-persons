/**
 * `pnpm test:integration` — the specs that talk to a REAL Postgres.
 *
 * `courthive-persons` had no database in CI (architectural standard A11): seven
 * migrations, four repositories issuing `.query(`, 132 unit tests, and not one
 * that ever opened a connection. These specs each create and drop their own
 * scratch database via `src/tests/integration/harness.ts`.
 *
 * Run locally with a cluster you do not mind writing to:
 *   TEST_DATABASE_URL=postgres://<user>@<host>:<port>/postgres pnpm test:integration
 *
 * And at least once from east of UTC, which is the only place the calendar-day
 * defect is visible:
 *   TZ=Pacific/Auckland TEST_DATABASE_URL=... pnpm test:integration
 */
import { defineConfig, mergeConfig } from 'vitest/config';

import base from './vitest.config.mts';

const config = mergeConfig(
  base,
  defineConfig({
    test: {
      // Each spec owns its scratch database, so files do not contend for rows —
      // but they each run the full migration chain against one server.
      fileParallelism: false,
      testTimeout: 60000,
      hookTimeout: 60000,
    },
  }),
);

// Assigned AFTER the merge, deliberately: mergeConfig CONCATENATES arrays rather
// than replacing them, so passing these through `defineConfig` above would
// produce include = [unit, integration] and an exclude carrying the base's
// integration exclusion — i.e. it would run the unit suite and exclude every
// integration file, the exact inverse of this project. Falsified by reading the
// collected file count.
// Anchored on the DIRECTORY. `src/auth/service-token.integration.spec.ts`
// carries the same suffix, needs no database, and belongs in the unit suite —
// a filename glob here would drag it in and make an auth-guard test depend on
// Postgres. See the matching note in vitest.config.mts.
config.test.include = ['src/tests/integration/**/*.spec.ts'];
config.test.exclude = ['**/node_modules/**', '**/build/**', '**/dist/**', '**/.claude/**'];

export default config;
