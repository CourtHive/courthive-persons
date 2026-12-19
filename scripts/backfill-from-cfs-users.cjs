/* global console, process, require, module, __dirname, fetch */
/**
 * Backfill canonical Persons from CFS `users` rows.
 *
 * Two-pass design honors Tier-2.10 "strong-match-only auto-link":
 *
 *   Pass A — alias-only fragment. Send only personOtherIds (the user's
 *     `(cfs-users, user_id)` plus any federation IDs found in users.data).
 *     No canonical fields, so mint cannot fire. Outcome is either
 *     'resolved' (strong alias hit) or 'incomplete' (no hit).
 *
 *   Pass B — full fragment. Only if Pass A returned 'incomplete'. Send
 *     everything available (alias + name + any DOB/sex/nationality from
 *     users.data). Outcomes: 'resolved' (medium), 'minted' (new Person
 *     created with the (cfs-users, user_id) alias automatically attached
 *     by the resolve service), 'candidate', or 'incomplete'.
 *
 * Match-source classifier:
 *   Pass A 'resolved'                  → match_source='alias'      → auto-link
 *   Pass B 'resolved'                  → match_source='medium'     → manual review
 *   Pass B 'minted'                    → match_source='mint'       → auto-link
 *   Pass B 'candidate'                 → match_source='candidate'  → manual review
 *   Pass B 'incomplete'                → match_source='incomplete' → manual review
 *
 * PR-E (Phase 1, `users.personId` FK migration) uses ONLY the alias and
 * mint rows for auto-population. The rest land in manual review.
 *
 * users.data JSONB has no enforced schema. The script probes common keys:
 *   firstName / givenName / standardGivenName
 *   lastName / familyName / standardFamilyName
 *   dateOfBirth / birthDate
 *   sex / gender
 *   nationalityCode / nationality
 *   tennisId, plus any key named with --alias-key
 *
 * Env:
 *   CFS_DATABASE_URL    postgres://... (read-only CFS courthive DB)
 *   PERSONS_BASE_URL    http://localhost:3100
 *
 * CLI:
 *   node scripts/backfill-from-cfs-users.cjs
 *   node scripts/backfill-from-cfs-users.cjs --dry-run --limit 50
 *   node scripts/backfill-from-cfs-users.cjs --output backfill-users.csv
 *   node scripts/backfill-from-cfs-users.cjs --strict-strong   # Pass A only
 *   node scripts/backfill-from-cfs-users.cjs --alias-key memberNo=FED
 */

const fs = require('fs');
const { Client } = require('pg');

require('dotenv').config();

const BACKFILL_SOURCE_TAG = 'cfs-backfill-users';
const USERS_ALIAS_PROVIDER = 'cfs-users';
const DEFAULT_BATCH_SIZE = 200;
const DEFAULT_PERSONS_URL = 'http://localhost:3100';
const DEFAULT_OUTPUT_PATH = 'backfill-users.csv';
// users.data keys probed for federation IDs, and the persons provider each is
// recorded under. persons matches aliases by (provider, externalId), so a
// re-run must name the same providers as the run before it, or every person
// it already resolved comes back as a new one. Hence the providers are
// arguments (--alias-key), never guessed from the key.
const DEFAULT_ALIAS_KEYS = Object.freeze([{ dataKey: 'tennisId', provider: 'tennisId' }]);

// ── Pure helpers (exported for tests) ──────────────────────────────────

function parseArgs(argv) {
  const args = {
    dryRun: false,
    limit: Infinity,
    output: DEFAULT_OUTPUT_PATH,
    batchSize: DEFAULT_BATCH_SIZE,
    personsUrl: null,
    strictStrong: false,
    aliasKeys: DEFAULT_ALIAS_KEYS,
    help: false,
  };
  let aliasKeysGiven = false;
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--dry-run':
        args.dryRun = true;
        break;
      case '--limit':
        args.limit = Number.parseInt(argv[++i], 10);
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
      case '--strict-strong':
        args.strictStrong = true;
        break;
      case '--alias-key': {
        const spec = argv[++i] ?? '';
        const match = /^([A-Za-z_][\w.-]*)=(\S+)$/.exec(spec);
        if (!match) throw new Error(`--alias-key expects <dataKey>=<provider>, got "${spec}"`);
        if (!aliasKeysGiven) args.aliasKeys = [...DEFAULT_ALIAS_KEYS];
        aliasKeysGiven = true;
        args.aliasKeys.push({ dataKey: match[1], provider: match[2] });
        break;
      }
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

/**
 * Extracts alias entries from a CFS user row.
 *
 *   - Always: `(cfs-users, user_id)` — the canonical identity alias for
 *     this CFS user account.
 *   - Probed from users.data: each `aliasKeys` entry, `data[dataKey]`
 *     recorded under `provider` (default: tennisId only).
 *
 * Returns an array of `{ provider, externalId }`.
 */
function extractAliases(user, aliasKeys = DEFAULT_ALIAS_KEYS) {
  const aliases = [];
  if (user?.user_id) {
    aliases.push({ provider: USERS_ALIAS_PROVIDER, externalId: String(user.user_id) });
  }
  const data = user?.data ?? {};
  for (const { dataKey, provider } of aliasKeys) {
    if (data[dataKey]) aliases.push({ provider, externalId: String(data[dataKey]) });
  }
  return aliases;
}

function pickFirst(obj, ...keys) {
  for (const k of keys) {
    if (obj?.[k]) return obj[k];
  }
  return undefined;
}

/**
 * Pulls canonical fields from `users.data` JSONB. Returns only the keys
 * the resolve endpoint understands; omits undefined values so the
 * fragment stays clean.
 */
function extractCanonicalFields(user) {
  const data = user?.data ?? {};
  const result = {};
  const familyName = pickFirst(data, 'standardFamilyName', 'lastName', 'familyName');
  const givenName = pickFirst(data, 'standardGivenName', 'firstName', 'givenName');
  const birthDate = pickFirst(data, 'birthDate', 'dateOfBirth');
  const sex = pickFirst(data, 'sex', 'gender');
  const nationality = pickFirst(data, 'nationalityCode', 'nationality');
  if (familyName) result.standardFamilyName = familyName;
  if (givenName) result.standardGivenName = givenName;
  if (birthDate) result.birthDate = birthDate;
  if (sex) result.sex = sex;
  if (nationality) result.nationalityCode = nationality;
  return result;
}

function buildAliasOnlyFragment(user, aliasKeys = DEFAULT_ALIAS_KEYS) {
  return {
    personOtherIds: extractAliases(user, aliasKeys),
    source: BACKFILL_SOURCE_TAG,
  };
}

function buildFullFragment(user, aliasKeys = DEFAULT_ALIAS_KEYS) {
  return {
    ...extractCanonicalFields(user),
    personOtherIds: extractAliases(user, aliasKeys),
    source: BACKFILL_SOURCE_TAG,
  };
}

/**
 * Two-pass classifier. Inputs are the resolve responses for Pass A
 * (alias-only) and Pass B (full fragment); passB is `null` when Pass A
 * succeeded or when --strict-strong was set.
 */
function classifyOutcome(passA, passB) {
  if (passA?.status === 'resolved') {
    return { matchSource: 'alias', status: 'resolved', personId: passA.personId };
  }
  if (passA?.status === 'error') {
    return { matchSource: 'error', status: 'error', error: passA.error };
  }
  if (!passB) {
    // Pass A was 'incomplete' and Pass B was skipped (strict-strong mode).
    return { matchSource: 'incomplete', status: 'incomplete', missingFields: passA?.missingFields };
  }
  switch (passB.status) {
    case 'resolved':
      return { matchSource: 'medium', status: 'resolved', personId: passB.personId };
    case 'minted':
      return { matchSource: 'mint', status: 'minted', personId: passB.personId };
    case 'candidate':
      return { matchSource: 'candidate', status: 'candidate', candidates: passB.candidates };
    case 'incomplete':
      return { matchSource: 'incomplete', status: 'incomplete', missingFields: passB.missingFields };
    case 'error':
      return { matchSource: 'error', status: 'error', error: passB.error };
    default:
      return { matchSource: 'error', status: 'error', error: `Unknown status: ${passB.status}` };
  }
}

function emptyOutcomes() {
  return {
    alias: 0,
    medium: 0,
    mint: 0,
    candidate: 0,
    incomplete: 0,
    error: 0,
    rows: [],
  };
}

function csvHeader() {
  return 'user_id,email,status,match_source,personId,candidates_count,missing_fields,error\n';
}

function escapeCsv(value) {
  if (value === null || value === undefined) return '';
  const s = String(value);
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replaceAll('"', '""')}"`;
  }
  return s;
}

function csvRow({ user, classified }) {
  const candidatesCount = classified.candidates ? classified.candidates.length : '';
  const missingFields = classified.missingFields ? classified.missingFields.join('|') : '';
  return [
    user.user_id ?? '',
    user.email ?? '',
    classified.status ?? '',
    classified.matchSource ?? '',
    classified.personId ?? '',
    candidatesCount,
    missingFields,
    classified.error ?? '',
  ].map(escapeCsv).join(',') + '\n';
}

function tallyOutcome(outcomes, user, classified) {
  const bucket = classified.matchSource;
  if (bucket in outcomes && typeof outcomes[bucket] === 'number') {
    outcomes[bucket]++;
  } else {
    outcomes.error++;
  }
  outcomes.rows.push({ user_id: user.user_id, email: user.email, classified });
}

// ── Side-effecting orchestration ───────────────────────────────────────

async function fetchUsersBatch(client, batchSize, offset) {
  const { rows } = await client.query(
    `SELECT user_id, email, data FROM users ORDER BY user_id LIMIT ${batchSize} OFFSET ${offset}`,
  );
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
Backfill canonical Persons from CFS users rows.

Two-pass resolve honors Tier-2.10 strong-match-only auto-link.

Usage:
  node scripts/backfill-from-cfs-users.cjs [options]

Options:
  --dry-run                Log fragments, do not POST to /persons/resolve.
  --limit N                Process at most N users.
  --output <path>          CSV output (default: ${DEFAULT_OUTPUT_PATH}).
  --batch-size N           Users per DB page (default: ${DEFAULT_BATCH_SIZE}).
  --persons-url <url>      Override PERSONS_BASE_URL env (default: ${DEFAULT_PERSONS_URL}).
  --strict-strong          Pass-A-only mode; never sends canonical fields.
                           Use when you want zero medium/mint attempts.
  --alias-key <key>=<provider>
                           Also record users.data[key] as a persons alias under
                           <provider>. Repeatable. A re-run must pass the same
                           list as earlier runs: persons matches on the provider.
  -h, --help               Show this message.

Env:
  CFS_DATABASE_URL         Required. postgres://... (read-only CFS courthive DB).
  PERSONS_BASE_URL         Default: ${DEFAULT_PERSONS_URL}.

Output CSV columns:
  user_id, email, status, match_source, personId, candidates_count,
  missing_fields, error

match_source values:
  alias       — strong alias hit; auto-link in PR-E.
  medium      — single exact name+DOB+sex match; MANUAL REVIEW.
  mint        — new Person created; auto-link in PR-E.
  candidate   — multi-match medium; MANUAL REVIEW.
  incomplete  — missing fields, no match; MANUAL REVIEW.
  error       — HTTP / parse error during resolve.
`);
}

function printSummary(outcomes, args) {
  const total =
    outcomes.alias +
    outcomes.medium +
    outcomes.mint +
    outcomes.candidate +
    outcomes.incomplete +
    outcomes.error;
  console.log('');
  console.log('── Users backfill summary ──');
  console.log(`  alias       (auto-link):    ${outcomes.alias}`);
  console.log(`  mint        (auto-link):    ${outcomes.mint}`);
  console.log(`  medium      (review):       ${outcomes.medium}`);
  console.log(`  candidate   (review):       ${outcomes.candidate}`);
  console.log(`  incomplete  (review):       ${outcomes.incomplete}`);
  console.log(`  error:                      ${outcomes.error}`);
  console.log(`  total processed:            ${total}`);
  if (args.dryRun) console.log('  (dry-run — no POSTs sent)');
  if (!args.dryRun) {
    console.log(`  CSV: ${args.output}`);
  }
}

async function processOneUser(user, personsUrl, args) {
  const aliasOnly = buildAliasOnlyFragment(user, args.aliasKeys);
  const passA = args.dryRun ? { status: 'incomplete', missingFields: ['(dry-run)'] } : await callResolve(personsUrl, aliasOnly);

  if (passA.status === 'resolved' || args.strictStrong || passA.status === 'error') {
    return classifyOutcome(passA, null);
  }

  const full = buildFullFragment(user, args.aliasKeys);
  const passB = args.dryRun ? { status: 'incomplete', missingFields: ['(dry-run)'] } : await callResolve(personsUrl, full);
  return classifyOutcome(passA, passB);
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
    console.error('backfill-users: CFS_DATABASE_URL env var is required');
    process.exit(1);
  }

  const client = new Client({ connectionString: cfsUrl });
  await client.connect();

  let csvStream = null;
  if (!args.dryRun) {
    csvStream = fs.createWriteStream(args.output);
    csvStream.write(csvHeader());
  }

  try {
    console.log(`backfill-users: persons url — ${personsUrl}`);
    console.log(`backfill-users: dry-run — ${args.dryRun}`);
    console.log(`backfill-users: strict-strong — ${args.strictStrong}`);
    if (Number.isFinite(args.limit)) console.log(`backfill-users: limit — ${args.limit}`);

    const outcomes = emptyOutcomes();
    let processed = 0;
    let offset = 0;

    while (processed < args.limit) {
      const users = await fetchUsersBatch(client, args.batchSize, offset);
      if (users.length === 0) break;
      console.log(`backfill-users: users ${offset}..${offset + users.length}`);

      for (const user of users) {
        if (processed >= args.limit) break;
        processed++;
        const classified = await processOneUser(user, personsUrl, args);
        tallyOutcome(outcomes, user, classified);
        if (csvStream) csvStream.write(csvRow({ user, classified }));
        if (args.dryRun && processed <= 20) {
          console.log(`  [dry] ${user.user_id}  ${user.email}  → match_source=${classified.matchSource}`);
        }
      }
      offset += users.length;
    }

    printSummary(outcomes, args);
  } finally {
    if (csvStream) await new Promise((r) => csvStream.end(r));
    await client.end();
  }
}

module.exports = {
  parseArgs,
  extractAliases,
  extractCanonicalFields,
  buildAliasOnlyFragment,
  buildFullFragment,
  classifyOutcome,
  emptyOutcomes,
  tallyOutcome,
  csvHeader,
  csvRow,
  escapeCsv,
  BACKFILL_SOURCE_TAG,
  USERS_ALIAS_PROVIDER,
};

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
