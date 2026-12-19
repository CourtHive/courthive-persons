// MergeEventBus — in-process RxJS Subject for `personMerged` events.
//
// Sits between PersonRepository.merge (publisher) and EventsController's
// SSE stream (consumer). Single-instance persons today; if we
// ever go multi-instance, swap the in-process Subject for a Postgres
// LISTEN/NOTIFY-backed bus without touching either caller.
//
// Durability contract: bus.publish is called AFTER the merge_events row
// has COMMIT'd, so the DB is the source of truth. A crash or SIGTERM
// between COMMIT and publish leaves currently-subscribed consumers
// without the live emit — but consumers reconnect with `?since=<last>`
// and pick the event up from the historical findSince() path. The
// LOW-severity gap from the 2026-05-31 punch list is bounded by that
// reconcile pattern. To make graceful exits explicit, we now complete
// the subject on application shutdown so SSE subscribers see an
// end-of-stream instead of a stalled socket — they reconnect cleanly
// with since= and the new process serves the missed events from DB.
//
// Placed in storage/ alongside PersonRepository (not in modules/events/)
// to avoid a circular dependency: PersonRepository is in StorageModule
// and must inject this; if the bus lived in EventsModule, StorageModule
// would have to depend on EventsModule, and EventsModule already
// depends on StorageModule's exports.

import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { Observable, Subject } from 'rxjs';

import { MergeEventRow } from './MergeEventRepository';

@Injectable()
export class MergeEventBus implements OnApplicationShutdown {
  private readonly logger = new Logger(MergeEventBus.name);
  private readonly subject = new Subject<MergeEventRow>();

  /** Live event stream. Late subscribers see future events only. */
  get events$(): Observable<MergeEventRow> {
    return this.subject.asObservable();
  }

  /** Publish a merge event to all current subscribers. Called by
   *  PersonRepository.merge after the SQL transaction commits.
   *  Defensive try/catch: a subscriber-side throw must not propagate
   *  back into the merge() caller and cause an out-of-band rollback —
   *  the COMMIT has already happened. */
  publish(event: MergeEventRow): void {
    try {
      this.subject.next(event);
    } catch (err) {
      this.logger.warn(
        `MergeEventBus.publish threw — event ${event.eventId} persisted but live emit lost: ${(err as Error).message}. Subscribers will pick it up on reconnect with ?since=.`,
      );
    }
  }

  /**
   * Complete the subject on graceful shutdown so SSE subscribers see
   * an end-of-stream instead of a stalled socket. Their reconnect
   * logic kicks in immediately and picks up any in-flight merge from
   * the historical findSince() path. Without this, in-process socket
   * close races with NestJS's shutdown sequence and subscribers can
   * sit on a dead connection for the OS-level TCP keepalive timeout.
   */
  onApplicationShutdown(): void {
    this.subject.complete();
  }
}
