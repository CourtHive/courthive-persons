// PersonsService — CRUD + search backing for the persons controller.
// Resolution logic (the strong/medium/weak ladder + liberal mint) lives
// in ResolveService — this service is the thin orchestration layer
// against PersonRepository.

import { Injectable, NotFoundException } from '@nestjs/common';

import { PersonAliasRow, PersonInsert, PersonRepository, PersonRow } from '../../storage/PersonRepository';

export interface PersonWithAliases {
  person: PersonRow;
  aliases: PersonAliasRow[];
}

export interface PersonSearchQuery {
  familyName?: string;
  givenName?: string;
  birthDate?: string;
  sex?: string;
  tennisId?: string;
}

@Injectable()
export class PersonsService {
  constructor(private readonly repo: PersonRepository) {}

  async getById(personId: string): Promise<PersonWithAliases> {
    const person = await this.repo.findById(personId);
    if (!person) {
      throw new NotFoundException(`person not found: ${personId}`);
    }
    const aliases = await this.repo.findAliases(personId);
    return { person, aliases };
  }

  async create(input: PersonInsert): Promise<PersonRow> {
    return this.repo.insert(input);
  }

  async addAlias(personId: string, provider: string, externalId: string, source?: string): Promise<PersonAliasRow> {
    const person = await this.repo.findById(personId);
    if (!person) {
      throw new NotFoundException(`person not found: ${personId}`);
    }
    return this.repo.addAlias({ personId, provider, externalId, source });
  }

  /**
   * Phase 1: exact-only search. tennisId match takes precedence; otherwise
   * (familyName + givenName + birthDate + sex) all-or-nothing exact match.
   * Phase 3 will plug fuzzy candidates in via PersonRepository.fuzzyCandidates().
   */
  async search(query: PersonSearchQuery): Promise<PersonRow[]> {
    if (query.tennisId) {
      const hit = await this.repo.findByTennisId(query.tennisId);
      return hit ? [hit] : [];
    }
    if (query.familyName && query.givenName && query.birthDate && query.sex) {
      return this.repo.findByExactNameDOBSex({
        standardFamilyName: query.familyName,
        standardGivenName: query.givenName,
        birthDate: query.birthDate,
        sex: query.sex,
      });
    }
    return [];
  }
}
