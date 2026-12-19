// Unit tests for MergeEventBus — the in-process RxJS Subject sitting
// between PersonRepository.merge (publisher) and EventsController's
// SSE stream (subscriber).

import { firstValueFrom, toArray, take } from 'rxjs';

import { MergeEventBus } from './MergeEventBus';
import { MergeEventRow } from './MergeEventRepository';

function makeEvent(eventId: string): MergeEventRow {
  return {
    eventId,
    survivorId: 'survivor-1',
    deprecatedId: 'deprecated-1',
    occurredAt: new Date().toISOString(),
  };
}

describe('MergeEventBus', () => {
  it('emits published events to current subscribers', async () => {
    const bus = new MergeEventBus();
    const captured: MergeEventRow[] = [];
    bus.events$.subscribe((event) => captured.push(event));
    bus.publish(makeEvent('e1'));
    bus.publish(makeEvent('e2'));
    expect(captured.map((e) => e.eventId)).toEqual(['e1', 'e2']);
  });

  it('late subscribers see future events only (no replay)', () => {
    const bus = new MergeEventBus();
    bus.publish(makeEvent('e1')); // before any subscriber
    const captured: string[] = [];
    bus.events$.subscribe((event) => captured.push(event.eventId));
    bus.publish(makeEvent('e2'));
    expect(captured).toEqual(['e2']);
  });

  it('supports multiple concurrent subscribers', () => {
    const bus = new MergeEventBus();
    const a: string[] = [];
    const b: string[] = [];
    bus.events$.subscribe((event) => a.push(event.eventId));
    bus.events$.subscribe((event) => b.push(event.eventId));
    bus.publish(makeEvent('x'));
    bus.publish(makeEvent('y'));
    expect(a).toEqual(['x', 'y']);
    expect(b).toEqual(['x', 'y']);
  });

  it('events$ returns an Observable (not the underlying Subject)', async () => {
    const bus = new MergeEventBus();
    const sub = bus.events$.pipe(take(1), toArray());
    setTimeout(() => bus.publish(makeEvent('only')), 0);
    const events = await firstValueFrom(sub);
    expect(events.map((e) => e.eventId)).toEqual(['only']);
  });

  // LOW (2026-05-31 punch list): graceful shutdown completes the
  // subject so SSE subscribers see end-of-stream and reconnect with
  // ?since=, instead of holding a stalled socket while the new
  // process is starting.
  it('completes the subject on application shutdown so SSE subscribers see end-of-stream', () => {
    const bus = new MergeEventBus();
    let completed = false;
    let receivedEventCount = 0;
    bus.events$.subscribe({
      next: () => receivedEventCount++,
      complete: () => {
        completed = true;
      },
    });

    bus.publish(makeEvent('pre-shutdown'));
    expect(receivedEventCount).toBe(1);
    expect(completed).toBe(false);

    bus.onApplicationShutdown();
    expect(completed).toBe(true);

    // A publish after shutdown is a no-op for the closed subject —
    // does not throw, does not deliver to the completed subscriber.
    bus.publish(makeEvent('post-shutdown'));
    expect(receivedEventCount).toBe(1);
  });

});
