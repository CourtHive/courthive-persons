// ResolveController — POST /persons/resolve.
//
// The hottest endpoint in the service. Rankings ingestion calls this once
// per inbound participant; future sanctioning registration check-in will
// call it once per check-in. Keep the wrapper thin — all logic in
// ResolveService.

import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';

import { PersonFragmentInput, ResolveService } from './resolve.service';

@Controller('persons')
export class ResolveController {
  constructor(private readonly service: ResolveService) {}

  @Post('resolve')
  @HttpCode(HttpStatus.OK)
  resolve(@Body() body: PersonFragmentInput) {
    return this.service.resolve(body);
  }
}
