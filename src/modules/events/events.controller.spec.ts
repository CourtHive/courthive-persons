// Unit tests for the @Sse() EventsController — historical catch-up
// concatenated with live bus stream.

import { Subject, filter, firstValueFrom, take, toArray } from 'rxjs';

import { MergeEventBus } from '../../storage/MergeEventBus';
import { MergeEventRepository, MergeEventRow } from '../../storage/MergeEventRepository';
import { EventsController } from './events.controller';
import type { Mocked } from 'vitest';

function row(id: string, ts: string): MergeEventRow {
  return {
    eventId: id,
    survivorId: 'survivor-' + id,
    deprecatedId: 'deprecated-' + id,
    occurredAt: ts,
  };
}

function makeRepo(rowsToReturn: MergeEventRow[]): Mocked<MergeEventRepository> {
  return {
    record: vi.fn(),
    findSince: vi.fn().mockResolvedValue(rowsToReturn),
  } as any;
}

function makeBus(): MergeEventBus & { _subject: Subject<MergeEventRow> } {
  const subject = new Subject<MergeEventRow>();
  const bus: any = new MergeEventBus();
  // Replace the private Subject with one we control for assertions.
  bus.subject = subject;
  bus._subject = subject;
  return bus;
}

describe('EventsController.events (SSE)', () => {
  it('emits historical events on subscribe', async () => {
    const repo = makeRepo([row('h1', '2026-05-30T10:00:00Z'), row('h2', '2026-05-30T10:00:01Z')]);
    const bus = makeBus();
    const controller = new EventsController(repo, bus);

    const events = await firstValueFrom(
      controller
        .events('2026-05-30T09:00:00Z')
        .pipe(filter((e) => e.type === 'personMerged'), take(2), toArray()),
    );
    expect(events.map((e: any) => e.data.eventId)).toEqual(['h1', 'h2']);
    expect(events.every((e) => e.type === 'personMerged')).toBe(true);
  });

  it('emits live bus events after historical drains', async () => {
    const repo = makeRepo([]); // empty historical so concat switches immediately to bus
    const bus = makeBus();
    const controller = new EventsController(repo, bus);

    const eventsPromise = firstValueFrom(
      controller.events().pipe(filter((e) => e.type === 'personMerged'), take(1), toArray()),
    );
    // Give the empty-historical observable a tick to drain so concat switches.
    await new Promise((r) => setImmediate(r));
    bus._subject.next(row('live-1', '2026-05-30T10:00:02Z'));

    const events = await eventsPromise;
    expect(events.map((e: any) => e.data.eventId)).toEqual(['live-1']);
  });

  it('forwards `?since=` to the repository', async () => {
    const repo = makeRepo([]);
    const bus = makeBus();
    const controller = new EventsController(repo, bus);

    // Trigger the historical fetch by subscribing briefly.
    const sub = controller.events('2026-01-01T00:00:00Z').subscribe();
    // Give the async repo call a tick to fire.
    await new Promise((r) => setImmediate(r));
    sub.unsubscribe();

    expect(repo.findSince).toHaveBeenCalledWith('2026-01-01T00:00:00Z');
  });

  it("passes null when ?since isn't provided", async () => {
    const repo = makeRepo([]);
    const bus = makeBus();
    const controller = new EventsController(repo, bus);

    const sub = controller.events().subscribe();
    await new Promise((r) => setImmediate(r));
    sub.unsubscribe();

    expect(repo.findSince).toHaveBeenCalledWith(null);
  });

  it('shape: each personMerged emission has type=personMerged and data=MergeEventRow', async () => {
    const repo = makeRepo([row('h1', '2026-05-30T10:00:00Z')]);
    const bus = makeBus();
    const controller = new EventsController(repo, bus);

    const events = await firstValueFrom(
      controller.events().pipe(filter((e) => e.type === 'personMerged'), take(1), toArray()),
    );
    expect(events[0]).toEqual({
      type: 'personMerged',
      data: row('h1', '2026-05-30T10:00:00Z'),
    });
  });

  it('merges in a heartbeat event so the SSE socket stays warm during idle stretches', async () => {
    // F3 in architectural-standards.md A6: the original spec used
    // `vi.advanceTimersByTime` + a single `await Promise.resolve()`.
    // The merge into `concat(historical$, bus.events$)` flows through
    // `from(this.mergeEvents.findSince(...))` — an `from(Promise)` —
    // which doesn't reliably drain in one microtask under Jest worker
    // scheduling. Result: the first heartbeat occasionally landed on
    // an unsubscribed downstream and the test went red.
    //
    // Fix: use `advanceTimersByTimeAsync` (flushes microtasks around
    // each timer step) + an explicit negative-tick assertion that
    // locks in the interval value.
    vi.useFakeTimers();
    try {
      const repo = makeRepo([]);
      const bus = makeBus();
      const controller = new EventsController(repo, bus);

      const events: any[] = [];
      const sub = controller
        .events()
        .pipe(filter((e) => e.type === 'heartbeat'))
        .subscribe((e) => events.push(e));

      // Let the empty historical observable + downstream subscriptions
      // settle. Two queueMicrotask passes covers from(Promise) +
      // concat's inner-subscribe handoff under fake timers.
      await Promise.resolve();
      await Promise.resolve();

      // Negative tick — just below the interval must produce no
      // emissions. If HEARTBEAT_INTERVAL_MS shifts from 25_000, the
      // 24_999 advance crosses the new boundary and this fails.
      await vi.advanceTimersByTimeAsync(24_999);
      expect(events.length).toBe(0);

      // Step past the boundary.
      await vi.advanceTimersByTimeAsync(2);
      expect(events.length).toBe(1);
      expect(events[0].type).toBe('heartbeat');
      expect(typeof events[0].data.at).toBe('string');

      sub.unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  // LOW (2026-05-31 punch list): SSE replay race — events published on
  // the bus during the historical fetch must reach the subscriber.
  // Under the previous `concat(historical$, bus.events$)` shape, bus
  // was only subscribed after historical drained; the ~50-200ms gap
  // dropped any live emission. The fix switches to merge() with a
  // request-scoped eventId dedup.
  it('does not lose a live event that fires while the historical fetch is in flight', async () => {
    // Hold the historical fetch pending for 50ms — wide enough to fire
    // a bus event in the gap that the old `concat` would have lost.
    const repo: Mocked<MergeEventRepository> = {
      record: vi.fn(),
      findSince: vi.fn().mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve([]), 50)),
      ),
    } as any;
    const bus = makeBus();
    const controller = new EventsController(repo, bus);

    const received: any[] = [];
    const sub = controller
      .events()
      .pipe(filter((e) => e.type === 'personMerged'))
      .subscribe((e) => received.push(e));

    // Fire a bus event 10ms in — well inside the historical-pending window.
    setTimeout(() => bus._subject.next(row('race-1', '2026-05-30T10:00:00Z')), 10);

    await new Promise((r) => setTimeout(r, 100));
    sub.unsubscribe();

    expect(received).toHaveLength(1);
    expect(received[0].data.eventId).toBe('race-1');
  });

  it('dedupes an eventId that appears in both historical and live (concat→merge overlap)', async () => {
    // Historical and bus both publish the same eventId — common case
    // when CFS reconnects with `?since=X` shortly after a merge fired:
    // the row is in the DB AND about to re-broadcast on the bus.
    const repo = makeRepo([row('dup-1', '2026-05-30T10:00:00Z')]);
    const bus = makeBus();
    const controller = new EventsController(repo, bus);

    const received: any[] = [];
    const sub = controller
      .events()
      .pipe(filter((e) => e.type === 'personMerged'))
      .subscribe((e) => received.push(e));

    // Let historical drain, then publish the same eventId.
    await new Promise((r) => setTimeout(r, 20));
    bus._subject.next(row('dup-1', '2026-05-30T10:00:00Z'));
    await new Promise((r) => setTimeout(r, 20));

    sub.unsubscribe();
    expect(received.map((e) => e.data.eventId)).toEqual(['dup-1']);
  });

  it('emits subsequent heartbeats on each interval boundary', async () => {
    vi.useFakeTimers();
    try {
      const repo = makeRepo([]);
      const bus = makeBus();
      const controller = new EventsController(repo, bus);

      const events: any[] = [];
      const sub = controller
        .events()
        .pipe(filter((e) => e.type === 'heartbeat'))
        .subscribe((e) => events.push(e));

      await Promise.resolve();
      await Promise.resolve();

      // Cross three interval boundaries — expect three heartbeats.
      await vi.advanceTimersByTimeAsync(25_000);
      await vi.advanceTimersByTimeAsync(25_000);
      await vi.advanceTimersByTimeAsync(25_000);

      expect(events.length).toBe(3);

      sub.unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });
});
