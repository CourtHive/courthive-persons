/* global console, process, require, module, __dirname, fetch */
/**
 * Backfill canonical Persons from CFS tournament Participants for trusted providers.
 *
 * Reads tournament participants from the shared CFS courthive Postgres database (either storage layout)
 * read-only, filters to tournaments owned by the target providers, groups
 * Participants by `(provider_id, person.personId)`, and POSTs each unique
 * group to `/persons/resolve` on the local courthive-persons service.
 *
 * The "trusted providers" are those whose personIds are stable across
 * tournaments and therefore usable as alias keys without name+DOB
 * heuristics. Which providers qualify is the operator's call, passed as
 * --abbreviation or --org-id. Other providers' personIds can be
 * inconsistent across tournaments and are left to mint-on-first-claim.
 *
 * Idempotency: re-running is a no-op on already-aliased (provider, personId)
 * pairs — the resolve endpoint returns 'resolved' on alias hits.
 *
 * Env:
 *   CFS_DATABASE_URL    postgres://... (read-only CFS courthive DB)
 *   PERSONS_BASE_URL    http://localhost:3100 (this service)
 *
 * CLI:
 *   node scripts/backfill-from-cfs-tournaments.cjs --abbreviation ACME,FED
 *   node scripts/backfill-from-cfs-tournaments.cjs --org-id <uuid> [--org-id <uuid>...]
 *   node scripts/backfill-from-cfs-tournaments.cjs --dry-run
 *   node scripts/backfill-from-cfs-tournaments.cjs --limit 100
 *   node scripts/backfill-from-cfs-tournaments.cjs --since 2025-01-01
 *   node scripts/backfill-from-cfs-tournaments.cjs --output backfill-output.json
 *   node scripts/backfill-from-cfs-tournaments.cjs --batch-size 50
 *   node scripts/backfill-from-cfs-tournaments.cjs --persons-url http://localhost:3100
 */

const fs = require('fs');
const { Client } = require('pg');

require('dotenv').config();

const BACKFILL_SOURCE_TAG = 'cfs-backfill-tournaments';
const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_PERSONS_URL = 'http://localhost:3100';

// ── Pure helpers (exported for tests) ──────────────────────────────────

function parseArgs(argv) {
  const args = {
    orgIds: [],
    abbreviations: [],
    dryRun: false,
    limit: Infinity,
    since: null,
    output: null,
    batchSize: DEFAULT_BATCH_SIZE,
    personsUrl: null,
    help: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--org-id':
        args.orgIds.push(argv[++i]);
        break;
      case '--abbreviation':
      case '--abbreviations':
        args.abbreviations.push(
          ...argv[++i]
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        );
        break;
      case '--dry-run':
        args.dryRun = true;
        break;
      case '--limit':
        args.limit = Number.parseInt(argv[++i], 10);
        break;
      case '--since':
        args.since = argv[++i];
        break;
      case '--output':
        args.output = argv[++i];
        break;
      case '--batch-size':
        args.batchSize = Number.parseInt(argv[++i], 10);
        break;
      case '--persons-url':
        args.personsUrl = argv[++i];
        break;
      case '-h':
      case '--help':
        args.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function buildFragment(participant, providerId) {
  const person = participant?.person;
  if (!person?.personId) return null;
  return {
    standardFamilyName: person.standardFamilyName,
    standardGivenName: person.standardGivenName,
    birthDate: person.birthDate,
    sex: person.sex,
    nationalityCode: person.nationalityCode,
    personOtherIds: [{ provider: providerId, externalId: person.personId }],
    source: BACKFILL_SOURCE_TAG,
  };
}

/**
 * Groups participants across a batch of tournaments by (providerId, personId).
 * First-write wins — later occurrences of the same (provider, personId) are
 * discarded since the canonical fields they'd carry should be the same
 * person. The resolve endpoint is idempotent on alias hits anyway.
 */
function groupParticipantsByProviderAndPersonId(tournaments) {
  const groups = new Map();
  for (const t of tournaments) {
    const providerId = t.provider_id;
    if (!providerId) continue;
    const participants = Array.isArray(t.participants) ? t.participants : [];
    for (const participant of participants) {
      const fragment = buildFragment(participant, providerId);
      if (!fragment) continue;
      const key = `${providerId}|${participant.person.personId}`;
      if (!groups.has(key)) groups.set(key, fragment);
    }
  }
  return groups;
}

function emptyOutcomes() {
  return {
    resolved: 0,
    minted: 0,
    candidate: 0,
    incomplete: 0,
    error: 0,
    details: [],
  };
}

function tallyOutcome(outcomes, key, result) {
  const status = result?.status ?? 'error';
  if (status in outcomes && typeof outcomes[status] === 'number') {
    outcomes[status]++;
  } else {
    outcomes.error++;
  }
  if (status === 'candidate' || status === 'incomplete' || status === 'error') {
    outcomes.details.push({ key, result });
  }
}

// ── Side-effecting orchestration ───────────────────────────────────────

async function resolveProviderIds(client, { explicit, abbreviations }) {
  const ids = new Map();
  for (const id of explicit) ids.set(id, '(explicit)');
  if (abbreviations.length > 0) {
    const { rows } = await client.query(
      'SELECT provider_id, organisation_abbreviation FROM providers WHERE organisation_abbreviation = ANY($1::text[])',
      [abbreviations],
    );
    for (const row of rows) ids.set(row.provider_id, row.organisation_abbreviation);
    const found = new Set(rows.map((r) => r.organisation_abbreviation));
    const missing = abbreviations.filter((a) => !found.has(a));
    if (missing.length > 0) {
      throw new Error(`Unknown abbreviations in providers table: ${missing.join(', ')}`);
    }
  }
  return ids;
}

/**
 * A batch of tournaments with their participants. A record keeps them under `participants` (CODES). CFS stores a
 * tournament in one of two layouts (CFS migrations 061-071): a `document` tournament's participants are in
 * `tournaments.data`; a `sharded` one has `data` NULL and keeps them in its one `tournament_rosters` row. Only the
 * participants are read, never a whole record.
 */
async function fetchTournamentsBatch(client, providerIds, sinceDate, batchSize, offset) {
  const params = [providerIds];
  let sql = `SELECT t.tournament_id, t.provider_id,
                    CASE WHEN t.data IS NULL THEN r.participants ELSE t.data->'participants' END AS participants
               FROM tournaments t
               LEFT JOIN tournament_rosters r ON r.tournament_id = t.tournament_id AND t.data IS NULL
              WHERE t.provider_id = ANY($1::text[])`;
  if (sinceDate) {
    sql += ' AND t.start_date >= $2';
    params.push(sinceDate);
  }
  sql += ` ORDER BY t.tournament_id LIMIT ${batchSize} OFFSET ${offset}`;
  const { rows } = await client.query(sql, params);
  return rows;
}

async function callResolve(personsUrl, fragment) {
  try {
    const res = await fetch(`${personsUrl}/persons/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(fragment),
    });
    if (!res.ok) {
      return { status: 'error', error: `HTTP ${res.status}` };
    }
    return await res.json();
  } catch (err) {
    return { status: 'error', error: err.message };
  }
}

function printHelp() {
  console.log(`
Backfill canonical Persons from CFS tournament Participants.

Usage:
  node scripts/backfill-from-cfs-tournaments.cjs [options]

Required (at least one):
  --abbreviation <list>   Comma-separated provider abbreviations (e.g. ACME,FED).
                          Resolved via the CFS providers.organisation_abbreviation column.
  --org-id <uuid>         Explicit provider UUID. Repeatable for multiple providers.

Options:
  --dry-run               Log fragments, do not POST to /persons/resolve.
  --limit N               Process at most N unique (provider, personId) groups.
  --since YYYY-MM-DD      Only consider tournaments with start_date >= the given date.
  --output <path>         Write outcomes JSON to a file (default: summary to stdout only).
  --batch-size N          Tournaments per DB page (default: ${DEFAULT_BATCH_SIZE}).
  --persons-url <url>     Override PERSONS_BASE_URL env (default: ${DEFAULT_PERSONS_URL}).
  -h, --help              Show this message.

Env:
  CFS_DATABASE_URL        Required. postgres://... (read-only CFS courthive DB).
  PERSONS_BASE_URL        Default: ${DEFAULT_PERSONS_URL}.
`);
}

function printSummary(outcomes, args) {
  const total = outcomes.resolved + outcomes.minted + outcomes.candidate + outcomes.incomplete + outcomes.error;
  console.log('');
  console.log('── Backfill summary ──');
  console.log(`  resolved (existing alias): ${outcomes.resolved}`);
  console.log(`  minted (new canonical):    ${outcomes.minted}`);
  console.log(`  candidate (review):        ${outcomes.candidate}`);
  console.log(`  incomplete (skipped):      ${outcomes.incomplete}`);
  console.log(`  error:                     ${outcomes.error}`);
  console.log(`  total processed:           ${total}`);
  if (args.dryRun) console.log('  (dry-run — no POSTs sent)');
  if (outcomes.details.length > 0 && !args.output) {
    console.log('');
    console.log('  Details (first 20):');
    for (const d of outcomes.details.slice(0, 20)) {
      const r = d.result ?? {};
      const note = r.missingFields
        ? `missing=${r.missingFields.join(',')}`
        : r.candidates
          ? `${r.candidates.length} candidates`
          : (r.error ?? '');
      console.log(`    ${r.status ?? 'error'}  ${d.key}  ${note}`);
    }
  }
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    printHelp();
    return;
  }

  const personsUrl = args.personsUrl ?? process.env.PERSONS_BASE_URL ?? DEFAULT_PERSONS_URL;
  const cfsUrl = process.env.CFS_DATABASE_URL;
  if (!cfsUrl) {
    console.error('backfill: CFS_DATABASE_URL env var is required');
    process.exit(1);
  }
  if (args.orgIds.length === 0 && args.abbreviations.length === 0) {
    console.error('backfill: provide --org-id <uuid> or --abbreviation <abbr,...> (see --help)');
    process.exit(1);
  }

  const client = new Client({ connectionString: cfsUrl });
  await client.connect();

  try {
    const providerIds = await resolveProviderIds(client, {
      explicit: args.orgIds,
      abbreviations: args.abbreviations,
    });
    if (providerIds.size === 0) {
      throw new Error('No provider IDs resolved');
    }
    const providerLabels = [...providerIds.entries()].map(([id, abbr]) => `${abbr}=${id}`).join(', ');
    console.log(`backfill: target providers — ${providerLabels}`);
    console.log(`backfill: persons url — ${personsUrl}`);
    console.log(`backfill: dry-run — ${args.dryRun}`);
    if (args.since) console.log(`backfill: since — ${args.since}`);
    if (Number.isFinite(args.limit)) console.log(`backfill: limit — ${args.limit}`);

    const outcomes = emptyOutcomes();
    let processed = 0;
    let offset = 0;
    const providerIdArray = [...providerIds.keys()];

    while (processed < args.limit) {
      const tournaments = await fetchTournamentsBatch(client, providerIdArray, args.since, args.batchSize, offset);
      if (tournaments.length === 0) break;
      const groups = groupParticipantsByProviderAndPersonId(tournaments);
      console.log(`backfill: tournaments ${offset}..${offset + tournaments.length} → ${groups.size} unique groups`);

      for (const [key, fragment] of groups) {
        if (processed >= args.limit) break;
        processed++;
        if (args.dryRun) {
          if (processed <= 20) {
            console.log(`  [dry] ${key}  ${fragment.standardGivenName ?? '?'} ${fragment.standardFamilyName ?? '?'}`);
          }
          continue;
        }
        const result = await callResolve(personsUrl, fragment);
        tallyOutcome(outcomes, key, result);
      }
      offset += tournaments.length;
    }

    printSummary(outcomes, args);

    if (args.output && !args.dryRun) {
      fs.writeFileSync(args.output, JSON.stringify(outcomes, null, 2));
      console.log(`backfill: wrote ${args.output}`);
    }
  } finally {
    await client.end();
  }
}

module.exports = {
  parseArgs,
  buildFragment,
  groupParticipantsByProviderAndPersonId,
  fetchTournamentsBatch,
  emptyOutcomes,
  tallyOutcome,
  BACKFILL_SOURCE_TAG,
};

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
