import { createScratchDatabase, type Scratch } from './harness';
import { createRequire } from 'node:module';
import path from 'node:path';

const requireScript = createRequire(__filename);
const script = requireScript(path.resolve(__dirname, '../../../scripts/backfill-from-cfs-tournaments.cjs'));

const PARTICIPANTS = [
  { participantId: 'a', person: { personId: 'p1', standardFamilyName: 'Abe' } },
  { participantId: 'b', person: { personId: 'p2', standardFamilyName: 'Brun' } },
];

/**
 * The backfill reads each tournament's participants, which a record keeps under `participants` (CODES). CFS stores a
 * tournament in one of two layouts (CFS migrations 061-071): a `document` tournament is its `tournaments.data`; a
 * `sharded` one has `data` NULL and keeps its participants in one `tournament_rosters` row. The same participants
 * stored either way must be read the same.
 */
describe('backfill reads participants from both CFS storage layouts', () => {
  let scratch: Scratch;

  beforeAll(async () => {
    scratch = await createScratchDatabase('backfill');
    // The CFS tables the read touches, with their CFS column types (001 tournaments; 068 data nullable for a
    // sharded tournament; 071 tournament_rosters). These belong to CFS, not to this service's migrations.
    await scratch.pool.query(`
      CREATE TABLE public.tournaments (
        tournament_id TEXT PRIMARY KEY,
        provider_id TEXT,
        start_date DATE,
        data JSONB
      );
      CREATE TABLE public.tournament_rosters (
        tournament_id TEXT PRIMARY KEY,
        participants JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await scratch.pool.query(
      `INSERT INTO public.tournaments VALUES
         ('doc', 'prov', '2026-01-01', $1),
         ('shard', 'prov', '2026-01-01', NULL),
         ('other', 'elsewhere', '2026-01-01', $1)`,
      [{ tournamentId: 'doc', participants: PARTICIPANTS }],
    );
    await scratch.pool.query('INSERT INTO public.tournament_rosters (tournament_id, participants) VALUES ($1, $2)', [
      'shard',
      JSON.stringify(PARTICIPANTS),
    ]);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  it('a document and a sharded tournament give the same participants', async () => {
    const rows = await script.fetchTournamentsBatch(scratch.pool, ['prov'], null, 10, 0);
    expect(rows.map((row: any) => row.tournament_id)).toEqual(['doc', 'shard']);
    for (const row of rows) expect(row.participants).toEqual(PARTICIPANTS);
  });

  it('groups them by provider and personId', async () => {
    const rows = await script.fetchTournamentsBatch(scratch.pool, ['prov'], null, 10, 0);
    const groups = script.groupParticipantsByProviderAndPersonId(rows);
    expect([...groups.keys()].sort()).toEqual(['prov|p1', 'prov|p2']);
  });
});
