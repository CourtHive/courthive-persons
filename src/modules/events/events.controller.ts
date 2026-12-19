// EventsController — GET /persons/events (Server-Sent Events).
//
// Downstream consumers (HiveID's CFS account module in Phase 1; eventual
// sanctioning pipeline) subscribe and rewrite their references from
// deprecated -> survivor on every `personMerged` event.
//
// The endpoint emits historical events first (filtered by `?since=ISO8601`
// if provided), then merges to the live in-process bus so subscribers see
// continuous coverage from connect-time forward. Reconnect by re-issuing
// with `?since=<last_event_occurred_at>` to fill any gap.
//
// A periodic `heartbeat` event keeps the underlying TCP socket warm so
// idle dev environments (no `personMerged` traffic for hours) don't get
// cut by HTTP keepalive timeouts. Consumers filter by
// `event.event === 'personMerged'` and drop heartbeats; CFS's
// PersonsClient already does this in dispatchEvent.
//
// persons runs as a single instance today; the in-process
// `MergeEventBus` is sufficient. If we ever go multi-instance, swap the
// bus for a Postgres LISTEN/NOTIFY-backed implementation without
// changing this controller.

import { Controller, Query, Sse } from '@nestjs/common';
import { Observable, from, interval, merge } from 'rxjs';
import { filter, map, mergeMap } from 'rxjs/operators';

import { MergeEventBus } from '../../storage/MergeEventBus';
import { MergeEventRepository, MergeEventRow } from '../../storage/MergeEventRepository';

interface PersonMergedMessage {
  type: 'personMerged';
  data: MergeEventRow;
}

interface HeartbeatMessage {
  type: 'heartbeat';
  data: { at: string };
}

type EventsMessage = PersonMergedMessage | HeartbeatMessage;

const HEARTBEAT_INTERVAL_MS = 25_000;

@Controller('persons')
export class EventsController {
  constructor(
    private readonly mergeEvents: MergeEventRepository,
    private readonly bus: MergeEventBus,
  ) {}

  @Sse('events')
  events(@Query('since') since?: string): Observable<EventsMessage> {
    // Switched from `concat(historical$, bus.events$)` to merge() in
    // 2026-06-01 to close a 50-200ms replay race (LOW item from the
    // design-flaws punch list). With concat, bus.events$ was only
    // subscribed AFTER historical drained — events fired in that gap
    // were lost. merge() subscribes to both upfront so live emissions
    // during the historical fetch are captured; the request-scoped
    // `seen` Set keeps any overlap between findSince results and
    // re-broadcast bus events from double-emitting. Set growth is
    // bounded in practice — merge events are rare per connection.
    const seen = new Set<string>();
    const historical$ = from(this.mergeEvents.findSince(since ?? null)).pipe(
      mergeMap((rows) => from(rows)),
    );
    const personMerged$ = merge(historical$, this.bus.events$).pipe(
      filter((row) => {
        if (seen.has(row.eventId)) return false;
        seen.add(row.eventId);
        return true;
      }),
      map((row) => ({ type: 'personMerged' as const, data: row })),
    );
    const heartbeat$ = interval(HEARTBEAT_INTERVAL_MS).pipe(
      map(() => ({ type: 'heartbeat' as const, data: { at: new Date().toISOString() } })),
    );
    return merge(personMerged$, heartbeat$);
  }
}
