/* global console, process, require, module, fetch, performance */
/**
 * Synthetic load test for POST /persons/resolve.
 *
 * Operator-facing tool — not part of `pnpm test`. Sends synthetic
 * fragments at a configurable rate for a configurable duration, then
 * prints latency percentiles. Captured for the HiveID Integration
 * workstream (Phase 0 PR-D) to validate the resolve endpoint can
 * absorb the expected signup load (target: 10 rps sustained,
 * 30 rps burst).
 *
 * Scenarios:
 *   alias   — random `(provider, externalId)` pairs. Most miss
 *             (no canonical Person matches), so every request hits the
 *             strong → medium → incomplete path without mutating data.
 *             Cheapest read-mostly scenario; best baseline.
 *   new     — full fragments with random name + DOB + sex + alias.
 *             Forces medium-or-mint on every request. Mutates the DB —
 *             do NOT run against production.
 *   mixed   — 50/50 of the above.
 *
 * CLI:
 *   node scripts/load-test-resolve.cjs --rate 10 --duration 60
 *   node scripts/load-test-resolve.cjs --rate 30 --burst --duration 10
 *   node scripts/load-test-resolve.cjs --scenario new --rate 5 --duration 30
 *   node scripts/load-test-resolve.cjs --persons-url http://localhost:3100
 */

require('dotenv').config();

const DEFAULT_RATE = 10;
const DEFAULT_DURATION_SEC = 60;
const DEFAULT_PERSONS_URL = 'http://localhost:3100';
const DEFAULT_SCENARIO = 'alias';

// ── Pure helpers (exported for tests) ──────────────────────────────────

function parseArgs(argv) {
  const args = {
    rate: DEFAULT_RATE,
    duration: DEFAULT_DURATION_SEC,
    burst: false,
    personsUrl: null,
    scenario: DEFAULT_SCENARIO,
    help: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--rate':
        args.rate = Number.parseFloat(argv[++i]);
        break;
      case '--duration':
        args.duration = Number.parseFloat(argv[++i]);
        break;
      case '--burst':
        args.burst = true;
        break;
      case '--persons-url':
        args.personsUrl = argv[++i];
        break;
      case '--scenario':
        args.scenario = argv[++i];
        break;
      case '-h':
      case '--help':
        args.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!['alias', 'new', 'mixed'].includes(args.scenario)) {
    throw new Error(`--scenario must be one of: alias, new, mixed (got: ${args.scenario})`);
  }
  return args;
}

function randomAlphaUpper(len) {
  let s = '';
  for (let i = 0; i < len; i++) s += String.fromCharCode(65 + Math.floor(Math.random() * 26));
  return s;
}

function randomDigits(len) {
  let s = '';
  for (let i = 0; i < len; i++) s += String(Math.floor(Math.random() * 10));
  return s;
}

function randomDate(minYear, maxYear) {
  const year = minYear + Math.floor(Math.random() * (maxYear - minYear + 1));
  const month = 1 + Math.floor(Math.random() * 12);
  const day = 1 + Math.floor(Math.random() * 28);
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
}

function buildAliasFragment() {
  return {
    personOtherIds: [
      { provider: `load-${randomAlphaUpper(3)}`, externalId: `${randomAlphaUpper(2)}-${randomDigits(6)}` },
    ],
    source: 'load-test-resolve',
  };
}

function buildNewFragment() {
  return {
    standardFamilyName: `Load${randomAlphaUpper(5)}`,
    standardGivenName: randomAlphaUpper(6),
    birthDate: randomDate(1970, 2010),
    sex: Math.random() < 0.5 ? 'M' : 'F',
    personOtherIds: [
      { provider: 'load-NEW', externalId: `${randomAlphaUpper(2)}-${randomDigits(8)}` },
    ],
    source: 'load-test-resolve',
  };
}

function buildFragment(scenario) {
  if (scenario === 'alias') return buildAliasFragment();
  if (scenario === 'new') return buildNewFragment();
  return Math.random() < 0.5 ? buildAliasFragment() : buildNewFragment();
}

function percentile(sortedAscending, p) {
  if (sortedAscending.length === 0) return 0;
  const idx = Math.min(sortedAscending.length - 1, Math.floor((p / 100) * sortedAscending.length));
  return sortedAscending[idx];
}

function summarize(samples, errors, durationMs) {
  const sorted = [...samples].sort((a, b) => a - b);
  const total = samples.length + errors;
  return {
    requests: total,
    successful: samples.length,
    errors,
    error_rate: total === 0 ? 0 : errors / total,
    duration_ms: Math.round(durationMs),
    rps: durationMs === 0 ? 0 : Math.round((total * 1000) / durationMs),
    latency_ms: {
      mean: samples.length === 0 ? 0 : Math.round(samples.reduce((a, b) => a + b, 0) / samples.length),
      p50: Math.round(percentile(sorted, 50)),
      p95: Math.round(percentile(sorted, 95)),
      p99: Math.round(percentile(sorted, 99)),
      max: sorted.length === 0 ? 0 : Math.round(sorted[sorted.length - 1]),
    },
  };
}

// ── Side-effecting orchestration ───────────────────────────────────────

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function sendOne(personsUrl, fragment, samples, errorRef) {
  const start = performance.now();
  try {
    const res = await fetch(`${personsUrl}/persons/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(fragment),
    });
    if (!res.ok) {
      errorRef.count++;
      return;
    }
    await res.json();
    samples.push(performance.now() - start);
  } catch {
    errorRef.count++;
  }
}

function printHelp() {
  console.log(`
Load test the POST /persons/resolve endpoint.

Usage:
  node scripts/load-test-resolve.cjs [options]

Options:
  --rate N          Target requests per second (default: ${DEFAULT_RATE}).
  --duration N      Test duration in seconds (default: ${DEFAULT_DURATION_SEC}).
  --burst           Fire all requests as fast as possible during duration,
                    ignoring rate-pacing. Use with --duration 10 to spike.
  --scenario X      One of: alias (default), new, mixed.
                    'new' mutates the DB — do NOT run against production.
  --persons-url U   Override PERSONS_BASE_URL env (default: ${DEFAULT_PERSONS_URL}).
  -h, --help        Show this message.

Outputs a JSON summary to stdout: { requests, successful, errors,
error_rate, duration_ms, rps, latency_ms: { mean, p50, p95, p99, max } }.
`);
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    printHelp();
    return;
  }

  const personsUrl = args.personsUrl ?? process.env.PERSONS_BASE_URL ?? DEFAULT_PERSONS_URL;
  const intervalMs = args.burst ? 0 : 1000 / args.rate;
  const durationMs = args.duration * 1000;
  const startedAt = performance.now();
  const samples = [];
  const errorRef = { count: 0 };
  const inFlight = new Set();

  console.error(`load-test-resolve: target=${personsUrl} scenario=${args.scenario} rate=${args.rate} duration=${args.duration}s burst=${args.burst}`);

  while (performance.now() - startedAt < durationMs) {
    const fragment = buildFragment(args.scenario);
    const promise = sendOne(personsUrl, fragment, samples, errorRef);
    inFlight.add(promise);
    promise.finally(() => inFlight.delete(promise));
    if (intervalMs > 0) await sleep(intervalMs);
  }

  // Drain in-flight requests.
  await Promise.all([...inFlight]);

  const summary = summarize(samples, errorRef.count, performance.now() - startedAt);
  console.log(JSON.stringify(summary, null, 2));
}

module.exports = {
  parseArgs,
  buildAliasFragment,
  buildNewFragment,
  buildFragment,
  percentile,
  summarize,
};

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
