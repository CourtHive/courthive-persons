// ReviewController — manual review queue + direct merge endpoints.
//
// Phase 1 surface:
//   GET  /persons/review/pending     — list pending reviews
//   POST /persons/review/:id         — resolve a pending review
//   POST /persons/merge              — direct admin merge (bypass queue)
//
// Phase 3 lights up the fuzzy matcher that actually populates the queue.

import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';

import { ReviewService } from './review.service';

interface ResolveReviewBody {
  decision: 'merge' | 'reject';
  survivorId?: string;
  deprecatedId?: string;
  resolvedBy: string;
}

interface DirectMergeBody {
  survivorId: string;
  deprecatedId: string;
  resolvedBy: string;
}

@Controller('persons')
export class ReviewController {
  constructor(private readonly service: ReviewService) {}

  @Get('review/pending')
  pending() {
    return this.service.pending();
  }

  @Post('review/:reviewId')
  @HttpCode(HttpStatus.OK)
  resolveReview(@Param('reviewId') reviewId: string, @Body() body: ResolveReviewBody) {
    return this.service.resolveReview({ reviewId, ...body });
  }

  @Post('merge')
  @HttpCode(HttpStatus.OK)
  merge(@Body() body: DirectMergeBody) {
    return this.service.directMerge(body);
  }
}
