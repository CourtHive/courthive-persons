// Unit tests for the strong → medium → weak → mint/incomplete ladder.
// Repository is fully mocked — no real Postgres connection. The four
// ladder branches each get a dedicated test plus a couple of edge cases.

import { Logger } from '@nestjs/common';

import { PersonRepository } from '../../storage/PersonRepository';
import { ResolveService } from './resolve.service';
import type { Mock, Mocked } from 'vitest';

function makeRepo(overrides: Partial<Mocked<PersonRepository>> = {}): Mocked<PersonRepository> {
  const base: any = {
    findByAlias: vi.fn().mockResolvedValue(null),
    findByTennisId: vi.fn().mockResolvedValue(null),
    findByExactNameDOBSex: vi.fn().mockResolvedValue([]),
    fuzzyCandidates: vi.fn().mockResolvedValue([]),
    findById: vi.fn().mockResolvedValue(null),
    findAliases: vi.fn().mockResolvedValue([]),
    insert: vi.fn(),
    addAlias: vi.fn().mockResolvedValue({}),
    merge: vi.fn().mockResolvedValue(undefined),
  };
  return Object.assign(base, overrides);
}

function makeService(repo: PersonRepository): ResolveService {
  return new ResolveService(repo);
}

describe('ResolveService.resolve', () => {
  describe('strong match', () => {
    it('returns resolved on alias hit, with personRevision', async () => {
      const repo = makeRepo({
        findByAlias: vi.fn().mockResolvedValue({
          personId: 'p-1',
          standardFamilyName: 'Doe',
          standardGivenName: 'Jane',
          birthDate: '2000-01-01',
          sex: 'F',
          nationalityCode: null,
          tennisId: null,
          mergedInto: null,
          personRevision: 1,
        }) as any,
      });
      const service = makeService(repo);
      const result = await service.resolve({
        personOtherIds: [{ provider: 'FED', externalId: '12345' }],
      });
      expect(result).toEqual({ status: 'resolved', personId: 'p-1', personRevision: 1 });
      expect(repo.findByAlias).toHaveBeenCalledWith('FED', '12345');
    });

    it('returns resolved on tennisId hit when no alias matches, with personRevision', async () => {
      const repo = makeRepo({
        findByTennisId: vi.fn().mockResolvedValue({
          personId: 'p-2',
          standardFamilyName: 'Roe',
          standardGivenName: 'John',
          birthDate: '1999-05-04',
          sex: 'M',
          nationalityCode: null,
          tennisId: 'TID-99',
          mergedInto: null,
          personRevision: 4,
        }) as any,
      });
      const service = makeService(repo);
      const result = await service.resolve({
        tennisId: 'TID-99',
        personOtherIds: [{ provider: 'FED', externalId: 'no-match' }],
      });
      expect(result).toEqual({ status: 'resolved', personId: 'p-2', personRevision: 4 });
    });
  });

  // A2 (2026-08-26). Both strong rungs used to return the moment they matched,
  // without recording the fragment's OTHER alias keys. The person stayed
  // unlinked under every provider except the one that happened to match first,
  // and the resolve tally still reported `resolved`, so the loss was invisible.
  // A league backfill hit it: one human under two source-system personIds,
  // second id never linked.
  describe('strong match — alias back-fill (A2)', () => {
    const hit = {
      personId: 'p-1',
      standardFamilyName: 'Quillfeather',
      standardGivenName: 'Tamsin',
      birthDate: '2001-02-03',
      sex: 'MALE',
      nationalityCode: null,
      tennisId: null,
      mergedInto: null,
      personRevision: 1,
    };

    it('writes the fragment OTHER alias keys when the FIRST key is the one that hit', async () => {
      const repo = makeRepo({
        // Only the FED key resolves; the LEAGUE key is new and must be recorded.
        findByAlias: vi
          .fn()
          .mockImplementation(async (provider: string) => (provider === 'FED' ? hit : null)) as any,
        addAlias: vi.fn().mockImplementation(async (input: any) => ({ ...input, aliasId: 'a-1' })) as any,
      });
      const result = await makeService(repo).resolve({
        personOtherIds: [
          { provider: 'FED', externalId: '1000000002' },
          { provider: 'LEAGUE', externalId: 'second-source-id' },
        ],
        source: 'league-backfill',
      });

      expect(result).toEqual({ status: 'resolved', personId: 'p-1', personRevision: 1 });
      expect(repo.addAlias).toHaveBeenCalledWith({
        personId: 'p-1',
        provider: 'LEAGUE',
        externalId: 'second-source-id',
        source: 'league-backfill',
      });
    });

    it('writes the fragment other alias keys when a LATER key is the one that hit', async () => {
      const repo = makeRepo({
        findByAlias: vi
          .fn()
          .mockImplementation(async (provider: string) => (provider === 'LEAGUE' ? hit : null)) as any,
        addAlias: vi.fn().mockImplementation(async (input: any) => ({ ...input, aliasId: 'a-1' })) as any,
      });
      await makeService(repo).resolve({
        personOtherIds: [
          { provider: 'FED', externalId: '1000000002' },
          { provider: 'LEAGUE', externalId: 'second-source-id' },
        ],
      });

      const providers = (repo.addAlias as Mock).mock.calls
        .map((c) => c[0].provider)
        .sort((a, b) => a.localeCompare(b));
      expect(providers).toEqual(['FED', 'LEAGUE']);
    });

    it('back-fills aliases on a tennisId hit too', async () => {
      const repo = makeRepo({
        findByTennisId: vi.fn().mockResolvedValue({ ...hit, personId: 'p-2', tennisId: 'QUI0000001' }) as any,
        addAlias: vi.fn().mockImplementation(async (input: any) => ({ ...input, aliasId: 'a-2' })) as any,
      });
      const result = await makeService(repo).resolve({
        tennisId: 'QUI0000001',
        personOtherIds: [{ provider: 'FED', externalId: '1000000002' }],
      });

      expect(result.status).toBe('resolved');
      expect(repo.addAlias).toHaveBeenCalledWith(
        expect.objectContaining({ personId: 'p-2', provider: 'FED', externalId: '1000000002' }),
      );
    });

    // The sharp edge the punch list insists any A2 fix must preserve:
    // addAlias is an `ON CONFLICT (provider, external_id) DO UPDATE SET source`
    // upsert that does NOT re-point person_id. When the key already belongs to
    // someone else it returns THAT person's row and never throws. Attaching
    // without checking would report a link that does not exist.
    it('warns and does not claim success when the alias is already owned by a different person', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const repo = makeRepo({
        findByAlias: vi
          .fn()
          .mockImplementation(async (provider: string) => (provider === 'FED' ? hit : null)) as any,
        // Silent no-op: succeeds, but hands back a DIFFERENT personId.
        addAlias: vi.fn().mockResolvedValue({ aliasId: 'a-x', personId: 'someone-else' }) as any,
      });

      const result = await makeService(repo).resolve({
        personOtherIds: [
          { provider: 'FED', externalId: '1000000002' },
          { provider: 'LEAGUE', externalId: 'owned-by-another' },
        ],
      });

      expect(result).toEqual({ status: 'resolved', personId: 'p-1', personRevision: 1 });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('already owned by person someone-else'));
      warn.mockRestore();
    });

    it('skips alias entries missing a provider or externalId', async () => {
      const repo = makeRepo({
        findByAlias: vi
          .fn()
          .mockImplementation(async (provider: string) => (provider === 'FED' ? hit : null)) as any,
        addAlias: vi.fn().mockImplementation(async (input: any) => ({ ...input, aliasId: 'a-1' })) as any,
      });
      await makeService(repo).resolve({
        personOtherIds: [
          { provider: 'FED', externalId: '1000000002' },
          { provider: '', externalId: 'no-provider' },
          { provider: 'LEAGUE', externalId: '' },
        ],
      });

      expect(repo.addAlias).toHaveBeenCalledTimes(1);
      expect(repo.addAlias).toHaveBeenCalledWith(expect.objectContaining({ provider: 'FED' }));
    });
  });

  describe('medium match (exact name+DOB+sex)', () => {
    it('returns resolved and backfills aliases on single exact match, with personRevision', async () => {
      const addAlias = vi.fn().mockResolvedValue({});
      const repo = makeRepo({
        findByExactNameDOBSex: vi.fn().mockResolvedValue([
          {
            personId: 'p-3',
            standardFamilyName: 'Smith',
            standardGivenName: 'Alice',
            birthDate: '2001-03-15',
            sex: 'F',
            nationalityCode: null,
            tennisId: null,
            mergedInto: null,
            personRevision: 2,
          },
        ]) as any,
        addAlias,
      });
      const service = makeService(repo);
      const result = await service.resolve({
        standardFamilyName: 'Smith',
        standardGivenName: 'Alice',
        birthDate: '2001-03-15',
        sex: 'F',
        personOtherIds: [{ provider: 'LTA', externalId: 'L-999' }],
      });
      expect(result).toEqual({ status: 'resolved', personId: 'p-3', personRevision: 2 });
      expect(addAlias).toHaveBeenCalledWith(
        expect.objectContaining({ personId: 'p-3', provider: 'LTA', externalId: 'L-999' }),
      );
    });

    it('returns candidates on ambiguous exact match (>1 row)', async () => {
      const repo = makeRepo({
        findByExactNameDOBSex: vi
          .fn()
          .mockResolvedValue([
            { personId: 'p-a', mergedInto: null } as any,
            { personId: 'p-b', mergedInto: null } as any,
          ]) as any,
      });
      const service = makeService(repo);
      const result = await service.resolve({
        standardFamilyName: 'Lopez',
        standardGivenName: 'Maria',
        birthDate: '1995-07-20',
        sex: 'F',
      });
      expect(result.status).toBe('candidate');
      expect(result.candidates).toHaveLength(2);
      expect(result.candidates?.map((c) => c.personId)).toEqual(['p-a', 'p-b']);
    });
  });

  describe('weak match (fuzzy candidates)', () => {
    it('returns candidate when fuzzy hits surface', async () => {
      const repo = makeRepo({
        fuzzyCandidates: vi.fn().mockResolvedValue([{ personId: 'p-fuzzy', confidence: 0.78 }]) as any,
      });
      const service = makeService(repo);
      const result = await service.resolve({
        standardFamilyName: 'Wood',
        standardGivenName: 'Sam',
      });
      expect(result).toEqual({
        status: 'candidate',
        candidates: [{ personId: 'p-fuzzy', confidence: 0.78 }],
      });
    });
  });

  describe('mint vs incomplete', () => {
    it('mints when all liberal-mint preconditions met, with personRevision=1', async () => {
      const insertMock = vi.fn().mockResolvedValue({
        personId: 'p-new',
        standardFamilyName: 'Brown',
        standardGivenName: 'Pat',
        birthDate: '2002-09-09',
        sex: 'X',
        nationalityCode: null,
        tennisId: null,
        mergedInto: null,
        personRevision: 1,
      });
      const addAlias = vi.fn().mockResolvedValue({});
      const repo = makeRepo({ insert: insertMock as any, addAlias });
      const service = makeService(repo);
      const result = await service.resolve({
        standardFamilyName: 'Brown',
        standardGivenName: 'Pat',
        birthDate: '2002-09-09',
        sex: 'X',
        personOtherIds: [{ provider: 'FED', externalId: 'U-1' }],
      });
      expect(result).toEqual({ status: 'minted', personId: 'p-new', personRevision: 1 });
      expect(insertMock).toHaveBeenCalled();
      expect(addAlias).toHaveBeenCalledWith(
        expect.objectContaining({ personId: 'p-new', provider: 'FED', externalId: 'U-1' }),
      );
    });

    it('returns incomplete when fragment lacks required fields', async () => {
      const repo = makeRepo();
      const service = makeService(repo);
      const result = await service.resolve({
        standardFamilyName: 'OnlyName',
      });
      expect(result.status).toBe('incomplete');
      expect(result.missingFields).toEqual(
        expect.arrayContaining(['standardGivenName', 'birthDate', 'sex', 'personOtherIds']),
      );
    });

    it('returns incomplete when name+DOB+sex present but no provider ID', async () => {
      const repo = makeRepo();
      const service = makeService(repo);
      const result = await service.resolve({
        standardFamilyName: 'Brown',
        standardGivenName: 'Pat',
        birthDate: '2002-09-09',
        sex: 'X',
      });
      expect(result.status).toBe('incomplete');
      expect(result.missingFields).toEqual(['personOtherIds']);
    });

    // D-BY (2026-08-01): birthYear alone satisfies the birth requirement.
    it('mints on birthYear-only (no birthDate) when other preconditions met', async () => {
      const insertMock = vi.fn().mockResolvedValue({
        personId: 'p-by',
        standardFamilyName: 'Brightwater',
        standardGivenName: 'Odo',
        birthDate: null,
        birthYear: 2004,
        sex: 'M',
        nationalityCode: 'DEU',
        tennisId: null,
        mergedInto: null,
        personRevision: 1,
      });
      const repo = makeRepo({ insert: insertMock as any });
      const service = makeService(repo);
      const result = await service.resolve({
        standardFamilyName: 'Brightwater',
        standardGivenName: 'Odo',
        birthYear: 2004,
        sex: 'M',
        personOtherIds: [{ provider: 'LEAGUE-A', externalId: 'a0000001' }],
      });
      expect(result).toEqual({ status: 'minted', personId: 'p-by', personRevision: 1 });
      expect(insertMock).toHaveBeenCalledWith(expect.objectContaining({ birthYear: 2004, birthDate: undefined }));
    });

    it('still incomplete when neither birthDate nor birthYear is present', async () => {
      const repo = makeRepo();
      const service = makeService(repo);
      const result = await service.resolve({
        standardFamilyName: 'Brown',
        standardGivenName: 'Pat',
        sex: 'X',
        personOtherIds: [{ provider: 'LEAGUE-A', externalId: 'x-1' }],
      });
      expect(result.status).toBe('incomplete');
      expect(result.missingFields).toEqual(['birthDate']);
    });
  });
});
