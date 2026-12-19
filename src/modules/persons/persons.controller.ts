// PersonsController — REST surface for canonical person records.
//
// Phase 1: CRUD + alias add + exact-only search. The /persons/resolve
// pre-processing entrypoint lives in ResolveController to keep that
// (more frequently called) hot path in its own controller file.

import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';

import { PersonsService } from './persons.service';

interface CreatePersonBody {
  personId?: string;
  standardFamilyName?: string;
  standardGivenName?: string;
  birthDate?: string;
  sex?: string;
  nationalityCode?: string;
  tennisId?: string;
}

interface AddAliasBody {
  provider: string;
  externalId: string;
  source?: string;
}

@Controller('persons')
export class PersonsController {
  constructor(private readonly service: PersonsService) {}

  @Get('search')
  search(
    @Query('familyName') familyName?: string,
    @Query('givenName') givenName?: string,
    @Query('birthDate') birthDate?: string,
    @Query('sex') sex?: string,
    @Query('tennisId') tennisId?: string,
  ) {
    return this.service.search({ familyName, givenName, birthDate, sex, tennisId });
  }

  @Get(':id')
  getById(@Param('id') id: string) {
    return this.service.getById(id);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(@Body() body: CreatePersonBody) {
    return this.service.create(body);
  }

  @Post(':id/aliases')
  @HttpCode(HttpStatus.CREATED)
  addAlias(@Param('id') id: string, @Body() body: AddAliasBody) {
    return this.service.addAlias(id, body.provider, body.externalId, body.source);
  }
}
