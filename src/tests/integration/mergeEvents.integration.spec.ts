// `MergeEventRepository.findSince`, against a real Postgres — the resume query
// two other services depend on.
//
// This is the SSE stream's history: `EventsController` serves `findSince(since)`
// and then merges the live bus, and both consumers reconnect with
// `?since=<last occurredAt>` — competition-factory-server's `PersonsClient`
// since HiveID Phase 1, and courthive-rankings' `MergeSubscriber` since
// 2026-09-07. A defect in this query's ordering or its bound is a defect in a
// cross-repo wire (**A5**), and it is invisible to every unit test on either
// side: a mocked `findSince` returns whatever the mock was told to return.
//
// Three properties matter, and all three are properties of the data:
//
//   * STRICTLY AFTER, not at-or-after. `occurred_at > $1` — an inclusive bound
//     would redeliver the last event on every reconnect, forever.
//   * ASCENDING. A consumer advances its cursor as it goes, so out-of-order
//     delivery makes it skip everything before the newest row it saw.
//   * BOUNDED. `LIMIT 200` by default; a reconnect after a long outage must not
//     stream the whole table into a socket.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';

import { MergeEventRepository } from '../../storage/MergeEventRepository';
import { createScratchDatabase, Scratch, seedPerson } from './harness';

describe('MergeEventRepository.findSince — the reconnect contract', () => {
  let scratch: Scratch;
  let pool: Pool;
  let repository: MergeEventRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase('mergeevents');
    pool = scratch.pool;
    repository = new MergeEventRepository(pool);
  }, 60000);

  beforeEach(async () => {
    await pool.query('TRUNCATE merge_events, person_aliases, persons CASCADE');
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  /**
   * Record `count` merges with DISTINCT, increasing `occurred_at`.
   *
   * The timestamps are set explicitly rather than left to `now()`: several rows
   * inserted in the same statement share a transaction timestamp to the
   * microsecond, and ties make an `ORDER BY occurred_at` assertion pass or fail
   * on insertion order rather than on the ordering being tested.
   */
  async function recordMerges(count: number) {
    const recorded: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const survivorId = await seedPerson(pool);
      const deprecatedId = await seedPerson(pool);
      const event = await repository.record({ survivorId, deprecatedId });
      await pool.query(
        `UPDATE merge_events SET occurred_at = timestamptz '2026-01-01T00:00:00Z' + ($2::int * interval '1 minute')
          WHERE event_id = $1`,
        [event.eventId, index],
      );
      recorded.push(event.eventId);
    }
    return recorded;
  }

  it('returns everything, oldest first, when a consumer has never connected', async () => {
    const ids = await recordMerges(3);

    const events = await repository.findSince(null);

    expect(events.map((event) => event.eventId)).toEqual(ids);
  }, 60000);

  it('returns events STRICTLY after the cursor — a reconnect does not replay the last one', async () => {
    const ids = await recordMerges(3);
    const all = await repository.findSince(null);
    const cursor = all[1].occurredAt;

    const resumed = await repository.findSince(cursor);

    // Only the third. An inclusive `>=` would return the second as well, and a
    // consumer that advances its cursor to the last event it applied would
    // reapply that event on every single reconnect.
    expect(resumed.map((event) => event.eventId)).toEqual([ids[2]]);
  }, 60000);

  it('returns nothing when the consumer is already current', async () => {
    await recordMerges(2);
    const all = await repository.findSince(null);

    expect(await repository.findSince(all[all.length - 1].occurredAt)).toEqual([]);
  }, 60000);

  it('is BOUNDED — a reconnect after a long outage cannot stream the whole table', async () => {
    await recordMerges(12);

    const page = await repository.findSince(null, 5);

    expect(page).toHaveLength(5);
    // And the page is the OLDEST five, so paging forward by the last
    // `occurredAt` walks the backlog in order rather than skipping into it.
    const all = await repository.findSince(null, 100);
    expect(page.map((event) => event.eventId)).toEqual(all.slice(0, 5).map((event) => event.eventId));
  }, 60000);

  it('round-trips occurredAt in a form the consumers can send straight back', async () => {
    // Both consumers put this value into a URL — `?since=<occurredAt>` — and
    // hand it back unmodified. If it did not survive the round trip, the
    // reconnect would silently restart from the beginning or from nothing.
    await recordMerges(2);
    const all = await repository.findSince(null);

    const resumed = await repository.findSince(all[0].occurredAt);

    expect(resumed.map((event) => event.eventId)).toEqual([all[1].eventId]);
  }, 60000);
});
