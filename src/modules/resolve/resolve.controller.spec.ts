// Integration-style controller test: the full NestJS test module is
// built but the PersonRepository is replaced with a vitest mock so no
// Postgres is needed. Exercises the wiring of body → controller →
// service → mocked repo.

import { Test } from '@nestjs/testing';

import { PersonRepository } from '../../storage/PersonRepository';
import { ResolveController } from './resolve.controller';
import { ResolveService } from './resolve.service';

describe('ResolveController (POST /persons/resolve)', () => {
  const repoMock: any = {
    findByAlias: vi.fn(),
    findByTennisId: vi.fn().mockResolvedValue(null),
    findByExactNameDOBSex: vi.fn().mockResolvedValue([]),
    fuzzyCandidates: vi.fn().mockResolvedValue([]),
    addAlias: vi.fn().mockResolvedValue({}),
    insert: vi.fn(),
  };

  let controller: ResolveController;

  beforeEach(async () => {
    vi.clearAllMocks();
    const moduleRef = await Test.createTestingModule({
      controllers: [ResolveController],
      providers: [
        ResolveService,
        { provide: PersonRepository, useValue: repoMock },
      ],
    }).compile();
    controller = moduleRef.get(ResolveController);
  });

  it('returns resolved on alias hit', async () => {
    repoMock.findByAlias.mockResolvedValueOnce({ personId: 'p-resolved', mergedInto: null });
    const result = await controller.resolve({
      personOtherIds: [{ provider: 'FED', externalId: 'U-1' }],
    });
    expect(result).toEqual({ status: 'resolved', personId: 'p-resolved' });
  });

  it('mints a person when liberal preconditions met and no match exists', async () => {
    repoMock.findByAlias.mockResolvedValue(null);
    repoMock.insert.mockResolvedValueOnce({
      personId: 'p-minted',
      standardFamilyName: 'Brown',
      standardGivenName: 'Pat',
      birthDate: '2002-09-09',
      sex: 'X',
      nationalityCode: null,
      tennisId: null,
      mergedInto: null,
    });
    const result = await controller.resolve({
      standardFamilyName: 'Brown',
      standardGivenName: 'Pat',
      birthDate: '2002-09-09',
      sex: 'X',
      personOtherIds: [{ provider: 'FED', externalId: 'U-NEW' }],
    });
    expect(result).toEqual({ status: 'minted', personId: 'p-minted' });
    expect(repoMock.insert).toHaveBeenCalled();
    expect(repoMock.addAlias).toHaveBeenCalledWith(
      expect.objectContaining({ personId: 'p-minted', provider: 'FED', externalId: 'U-NEW' }),
    );
  });

  it('returns incomplete when the fragment lacks required fields', async () => {
    const result = await controller.resolve({ standardFamilyName: 'OnlyName' });
    expect(result.status).toBe('incomplete');
    expect(result.missingFields).toEqual(
      expect.arrayContaining(['standardGivenName', 'birthDate', 'sex', 'personOtherIds']),
    );
  });
});
