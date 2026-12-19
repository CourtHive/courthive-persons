// ReviewService — manual_review_queue orchestration + merge plumbing.
//
// Phase 1 ships the wiring so the controllers respond meaningfully and
// the merge endpoint actually merges. The fuzzy matcher that enqueues
// reviews lands in Phase 3.
//
// On a 'merged' resolution the survivor wins, the deprecated row is
// marked merged_into, aliases are re-pointed, and a merge_events row is
// emitted so SSE subscribers can rewrite their references.

import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';

import { PersonRepository } from '../../storage/PersonRepository';
import { ReviewRepository, ReviewRow } from '../../storage/ReviewRepository';

export interface ResolveReviewArgs {
  reviewId: string;
  decision: 'merge' | 'reject';
  survivorId?: string;
  deprecatedId?: string;
  resolvedBy: string;
}

export interface DirectMergeArgs {
  survivorId: string;
  deprecatedId: string;
  resolvedBy: string;
}

@Injectable()
export class ReviewService {
  constructor(
    private readonly reviews: ReviewRepository,
    private readonly persons: PersonRepository,
  ) {}

  async pending(): Promise<ReviewRow[]> {
    return this.reviews.findPending();
  }

  async resolveReview(
    args: ResolveReviewArgs,
  ): Promise<{ review: ReviewRow; mergedFrom?: string; mergedInto?: string }> {
    const existing = await this.reviews.findById(args.reviewId);
    if (!existing) {
      throw new NotFoundException(`review not found: ${args.reviewId}`);
    }
    if (args.decision === 'reject') {
      if (existing.status === 'merged') {
        throw new ConflictException(`review ${args.reviewId} is already resolved as merged`);
      }
      const review = await this.reviews.resolve({
        reviewId: args.reviewId,
        status: 'rejected',
        resolvedBy: args.resolvedBy,
      });
      return { review: review ?? existing };
    }
    if (!args.survivorId || !args.deprecatedId) {
      throw new NotFoundException('merge decision requires survivorId + deprecatedId');
    }
    if (existing.status === 'rejected') {
      throw new ConflictException(`review ${args.reviewId} is already resolved as rejected`);
    }
    const prior = { mergedFrom: args.deprecatedId, mergedInto: args.survivorId };

    // IDEMPOTENT ON RETRY (IDENTITY-004). The merge commits in its own
    // transaction and the review is updated afterwards, so a failure between
    // the two leaves a committed merge behind a review still marked pending.
    // The merge itself now refuses an already-merged deprecated id, so a retry
    // must not call it again: when this exact pair is already merged, the
    // review records the merge that happened rather than attempting another.
    const alreadyMerged = (await this.persons.findMergedInto(args.deprecatedId)) === args.survivorId;
    if (existing.status === 'merged') {
      if (!alreadyMerged) {
        throw new ConflictException(
          `review ${args.reviewId} is already resolved as merged, but not as ${args.deprecatedId} -> ${args.survivorId}`,
        );
      }
      return { review: existing, ...prior };
    }

    // persons.merge() inserts merge_events + publishes to MergeEventBus
    // inside its own transaction; the extra mergeEvents.record() call
    // here was a double-write that produced phantom duplicate event
    // rows visible as two SSE emits per merge. Dropped.
    if (!alreadyMerged) {
      try {
        await this.persons.merge({ survivorId: args.survivorId, deprecatedId: args.deprecatedId });
      } catch (err) {
        // A concurrent retry of this same review won the race: the merge it
        // refused is the one this call was about to make.
        const wonByPeer =
          err instanceof ConflictException &&
          (await this.persons.findMergedInto(args.deprecatedId)) === args.survivorId;
        if (!wonByPeer) throw err;
      }
    }
    const review = await this.reviews.resolve({
      reviewId: args.reviewId,
      status: 'merged',
      resolvedBy: args.resolvedBy,
    });
    return { review: review ?? existing, ...prior };
  }

  async directMerge(args: DirectMergeArgs): Promise<{ survivorId: string; deprecatedId: string }> {
    // Same as resolveReview's merge path — persons.merge() already
    // inserts merge_events and publishes to the bus. The previous
    // mergeEvents.record() here was a redundant second insert.
    await this.persons.merge({ survivorId: args.survivorId, deprecatedId: args.deprecatedId });
    return { survivorId: args.survivorId, deprecatedId: args.deprecatedId };
  }
}
