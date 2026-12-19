# courthive-persons

Canonical identity service (PersonService) for the CourtHive ecosystem.
NestJS 11 + Postgres. The authoritative store for `Person` records across
all federations, providers, and downstream consumers (rankings, TMX
participants, future sanctioning pipeline).

Its main consumers are the CourtHive server (accounts) and
[`courthive-rankings`](https://github.com/CourtHive/courthive-rankings), which resolves every
ranked player through it.

> **Status:** In production as a single instance (port 3100). Shipped: `/persons/resolve`, `/persons/search`, `/persons/events` (SSE with 25s heartbeat). Phase 0 backfills (tournament + users) and Phase 3 fuzzy/review tooling remain on the roadmap.

## Purpose

- One row per real human across all sources (`persons`).
- `(provider, externalId)` aliases per person (`person_aliases`).
- Strong / medium / weak / fuzzy resolution against an inbound `PersonFragment`.
- Manual review queue for ambiguous matches (`manual_review_queue`).
- Merge events for downstream rewrites (`merge_events`, SSE stream).
- Pluggable federation adapters (`ProviderAdapter`) for enrichment + bulk import.

## Layout

```text
migrations/        # SQL migrations, applied in order by scripts/migrate.cjs
scripts/
  husky/           # Hook bodies (copied into .husky/ on prepare)
  install-husky-hooks.cjs
  migrate.cjs      # idempotent migration runner
src/
  main.ts          # NestJS bootstrap
  app.module.ts
  config/          # env loader, pg Pool factory
  storage/         # PersonRepository + Review/MergeEvent/AdapterCall repos
  modules/
    persons/       # CRUD, search
    resolve/       # POST /persons/resolve — the strong→medium→weak ladder
    review/        # manual review queue (Phase 3 stubs)
    events/        # SSE stream of personMerged events
    adapters/      # ProviderAdapter contract + manual/csv-import adapters
    health/        # GET /health
    import/        # Bulk CSV import
```

## Scripts

```bash
pnpm install                # pnpm only — npm is blocked
pnpm build                  # NestJS CLI compile to build/
pnpm start                  # Production server (build/main.js)
pnpm watch                  # Dev server with watch
pnpm lint                   # ESLint — non-mutating, fails on any warning
pnpm lint:fix               # ESLint with auto-fix (rewrites source)
pnpm check-types            # tsc --noEmit
pnpm test                   # Vitest — unit suite, no database
pnpm test:watch             # Vitest watch mode
pnpm test:integration       # Vitest against a real Postgres (TEST_DATABASE_URL)
pnpm migrate                # Apply pending SQL migrations
pnpm backfill:tournaments   # Backfill canonical Persons from CFS tournament Participants 
pnpm backfill:users         # Backfill canonical Persons from CFS users rows
pnpm load-test:resolve      # Synthetic load test against POST /persons/resolve
```

### Backfill: CFS tournament Participants → canonical Persons

`scripts/backfill-from-cfs-tournaments.cjs` is a one-shot backfill. It reads
the CFS `courthive` Postgres database read-only, filters tournaments to the
providers you name as trusted (those whose personIds are stable across
tournaments), groups Participants by
`(provider_id, person.personId)`, and POSTs each unique group to
`/persons/resolve` on this service.

```bash
# Required env
CFS_DATABASE_URL=postgres://user:pass@host:5432/courthive
PERSONS_BASE_URL=http://localhost:3100   # default

# Dry-run first (does not POST):
pnpm backfill:tournaments -- --abbreviation ACME,FED --dry-run --limit 20

# Real run:
pnpm backfill:tournaments -- --abbreviation ACME,FED --output backfill.json

# Or with explicit provider UUIDs (skips the abbreviation lookup):
pnpm backfill:tournaments -- --org-id <uuid> --org-id <uuid> --output backfill.json
```

Idempotent — re-running is a no-op on already-aliased `(provider, personId)`
pairs because the resolve endpoint returns `'resolved'` on alias hits.

### Backfill: CFS `users` rows → canonical Persons

`scripts/backfill-from-cfs-users.cjs` is the user-side companion to the
tournament backfill above, designed to find the overlap between
admin/director/official accounts in CFS and canonical Persons minted from
tournament Participants.

Two-pass design enforces "strong-match-only auto-link": Pass A sends only alias `(cfs-users, user_id)` (mint cannot
fire without canonical fields, so 'resolved' here is a true strong-alias
hit); Pass B sends the full fragment only if Pass A came back
'incomplete'. The `match_source` column in the CSV distinguishes
`alias` / `medium` / `mint` / `candidate` / `incomplete`.

```bash
# Required env
CFS_DATABASE_URL=postgres://user:pass@host:5432/courthive
PERSONS_BASE_URL=http://localhost:3100   # default

# Dry-run first:
pnpm backfill:users -- --dry-run --limit 50

# Real run, default output to backfill-users.csv:
pnpm backfill:users

# Strict pass-A-only mode (no medium/mint attempts):
pnpm backfill:users -- --strict-strong

# Also record federation IDs held in users.data, under a stated provider:
pnpm backfill:users -- --alias-key memberNo=FED
```

Only `tennisId` is probed by default. Each `--alias-key <dataKey>=<provider>`
adds one key. Aliases match on `(provider, externalId)`, so **a re-run must pass
the same list as the run before it**; a renamed provider re-mints every person
the earlier run resolved.

The output CSV is what populates CFS's `users.personId` column. Only `match_source IN ('alias', 'mint')` rows
auto-populate; everything else lands in manual review.

### Load testing the resolve endpoint

`scripts/load-test-resolve.cjs` (operator tool, not part of `pnpm test`)
pounds `POST /persons/resolve` with synthetic fragments at a configurable
rate, to confirm the endpoint can absorb account-signup load (target:
**10 rps sustained, 30 rps burst**).

```bash
# Baseline (read-mostly, no DB mutation):
PERSONS_BASE_URL=http://localhost:3100 pnpm load-test:resolve -- --rate 10 --duration 60

# Burst (do not run against production):
pnpm load-test:resolve -- --scenario new --rate 30 --duration 10 --burst
```

Three scenarios:

- `alias` (default) — random `(provider, externalId)` aliases that won't
  match anything; exercises the strong → medium → incomplete path
  without mutating data.
- `new` — full fragments with random name + DOB + sex + alias; forces
  mint or medium on every request. **Mutates the DB — never against
  production.**
- `mixed` — 50/50 of the above.

Prints a JSON summary: `requests`, `successful`, `errors`, `error_rate`,
`duration_ms`, `rps`, `latency_ms: { mean, p50, p95, p99, max }`.

## Environment

Copy [`.env.example`](.env.example) to `.env`.

| Variable | Required? | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Yes | Postgres connection string. |
| `PORT` | No (default `3100`) | HTTP listen port. |
| `NODE_ENV` | No (default `development`) | `development` \| `production` \| `test`. |
| `PERSONS_SERVICE_TOKEN` | Yes, unless `PERSONS_AUTH_DISABLED=true` | Shared secret every caller presents as `X-Service-Token`. Only `/health` is public. **Boot refuses to start without it** (fail-closed). |
| `PERSONS_AUTH_DISABLED` | No | `true` (exactly) runs every route open — local development only. |

## Deployment

The service holds personal data, some of it about minors, so it is meant to run
with no external ingress: its callers reach it on `localhost` or a private
network, with the service token. Any process manager works; `ecosystem.config.js`
is a PM2 example. A blue-green layout fits it — a `releases/` directory per
version and a `shared/.env` symlinked into each — with `scripts/migrate.cjs`
run **before** the new process starts, then a check of `/health` and the
`/persons/events` stream.

On a single host, **peer authentication over a Unix socket** keeps credentials
out of the URL — Postgres trusts the OS user the service runs as:

```bash
# production — peer auth via Unix socket, no password:
DATABASE_URL=postgres:///courthive_persons?host=/var/run/postgresql

# local (development) — TCP with explicit user/password:
DATABASE_URL=postgres://user:pass@localhost:5432/courthive_persons
```

## Key endpoints

| Method | Path                                  | Purpose                                                                |
| ------ | ------------------------------------- | ---------------------------------------------------------------------- |
| `POST` | `/persons/resolve`                    | Strong → medium → weak match; mints or returns `incomplete`/`candidate` |
| `GET`  | `/persons/:id`                        | Full record with aliases                                                |
| `POST` | `/persons`                            | Create canonical person (admin / bulk)                                  |
| `POST` | `/persons/:id/aliases`                | Add `(provider, externalId)` mapping                                    |
| `GET`  | `/persons/search`                     | Name/DOB-based search (exact only in Phase 1; fuzzy in Phase 3)         |
| `POST` | `/persons/bulk-import`                | Stream a CSV roster; dedup against existing aliases                     |
| `GET`  | `/persons/review/pending`             | Pending manual reviews (stub — Phase 3)                                 |
| `POST` | `/persons/review/:reviewId`           | Resolve a pending review (stub — Phase 3)                               |
| `POST` | `/persons/merge`                      | Direct admin merge; emits `personMerged`                                |
| `GET`  | `/persons/events?since=...`           | Long-poll/SSE stream of `personMerged` events                           |
| `GET`  | `/health`                             | Liveness                                                                |

## `personMerged` event contract

When two canonical Persons are merged via `PersonRepository.merge`, the
deprecated row gets `merged_into = survivor` (transactionally) and a row
is appended to `merge_events`. Downstream consumers (HiveID's CFS
account module from Phase 1 onward) subscribe and rewrite their
references from `deprecatedId` → `survivorId`.

**Delivery model:** Server-Sent Events. The endpoint emits any
historical events filtered by `?since=ISO8601` first, then merges to a
live in-process bus so subscribers see continuous coverage from
connect-time forward.

```
GET /persons/events?since=<ISO8601>          (optional)
Accept: text/event-stream

→ 200 (stream of SSE messages, each:)
   event: personMerged
   data: {"eventId":"<uuid>","survivorId":"<uuid>","deprecatedId":"<uuid>","occurredAt":"<ISO8601>"}
```

The `since` query parameter is the ISO8601 timestamp of the last event
the consumer already processed. Omit it on the first call to pull the
full history. **Reconnect by re-issuing the request with
`since=<last_event_occurred_at>`** to fill any gap.

persons runs as a single instance today, with an
in-process RxJS Subject. Multi-instance deployments will require a
Postgres LISTEN/NOTIFY-backed bus (same controller, same payload).

## Cache invalidation via `personRevision` (Tier-2.9 decision, 2026-05-30)

Each `persons` row carries a monotonic `personRevision` integer (added
in migration `0006_add_person_revision.sql`). It defaults to 1 and is
incremented on every merge of the row. Consumers that cache canonical
fields (`standardFamilyName`, `birthDate`, etc.) write `(personId,
personRevision)` into their local store and compare on subsequent reads.

Every `POST /persons/resolve` response that returns a `personId` also
carries the row's current `personRevision`:

```
{ "status": "resolved" | "minted",
  "personId": "<uuid>",
  "personRevision": <int> }
```

Consumer pattern (HiveID's CFS `users` row, from Phase 1 PR-F):

1. Cache `(personId, personRevision, cached_*)` on signup.
2. Subscribe to `personMerged` events; on each event whose `deprecatedId`
   matches a locally-cached `personId`, rewrite the row to point at
   `survivorId` and refetch the survivor.
3. Even without SSE delivery, periodically refetch the row via
   `GET /persons/:id` and compare revisions — refetch canonical fields
   on mismatch.

## Mint policy (locked decision, 2026-05-16)

Liberal mint: auto-mints when a fragment carries

- `standardFamilyName`
- `standardGivenName`
- `birthDate`
- `sex`
- `personOtherIds[i]` (≥ 1 provider ID)

Otherwise returns `{ status: 'incomplete', missingFields }` and the operator
enriches before re-submission. Fuzzy candidates (Phase 3) go to the review
queue regardless of fragment completeness.

`POST /persons/resolve` return shape:

```ts
{ status: 'resolved' | 'minted' | 'candidate' | 'incomplete',
  personId?: string,
  candidates?: { personId: string; confidence: number }[],
  missingFields?: string[] }
```

## License

MIT
