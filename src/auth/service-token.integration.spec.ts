// Proves the guard behaves correctly as a GLOBAL guard over real HTTP —
// registered via APP_GUARD, dispatched by Nest, against a real controller,
// with the response body checked for leaked person fields rather than just a
// status code.
//
// Scope limit, stated plainly: this builds its OWN testing module, so it does
// not prove `app.module.ts` still registers the guard. Booting the real
// AppModule would need Postgres. The structural assertion at the bottom of
// this file covers that gap instead — it reads AppModule's provider metadata
// directly, so deleting the APP_GUARD provider fails a test.

import { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { PersonsController } from '../modules/persons/persons.controller';
import { HealthController } from '../modules/health/health.controller';
import { PersonsService } from '../modules/persons/persons.service';
import { PersonRepository } from '../storage/PersonRepository';
import { SERVICE_AUTH_CONFIG } from './service-auth.tokens';
import { ServiceTokenGuard } from './service-token.guard';

const TOKEN = 'shared-secret-under-test';

const PERSON = {
  personId: '4c0c3a39-d7c4-4316-8836-145f47b7bb5f',
  standardFamilyName: 'Quillfeather',
  standardGivenName: 'Tamsin',
  birthDate: '2001-02-03',
  sex: 'MALE',
  nationalityCode: null,
  tennisId: 'QUI0000001',
  mergedInto: null,
  personRevision: 1,
};

async function buildApp(config: { token: string; disabled: boolean }): Promise<INestApplication> {
  const repoMock: any = {
    findById: vi.fn().mockResolvedValue(PERSON),
    findAliases: vi.fn().mockResolvedValue([]),
    findByTennisId: vi.fn().mockResolvedValue(null),
    findByExactNameDOBSex: vi.fn().mockResolvedValue([]),
    addAlias: vi.fn().mockResolvedValue({}),
  };
  const moduleRef = await Test.createTestingModule({
    controllers: [PersonsController, HealthController],
    providers: [
      PersonsService,
      { provide: PersonRepository, useValue: repoMock },
      { provide: SERVICE_AUTH_CONFIG, useValue: config },
      { provide: APP_GUARD, useClass: ServiceTokenGuard },
    ],
  }).compile();

  const app = moduleRef.createNestApplication();
  await app.init();
  return app;
}

describe('service-token guard over real HTTP', () => {
  describe('auth enabled', () => {
    let app: INestApplication;
    beforeAll(async () => {
      app = await buildApp({ token: TOKEN, disabled: false });
    });
    afterAll(async () => {
      await app.close();
    });

    it('401s an unauthenticated GET /persons/:id — and leaks no person data', async () => {
      const res = await request(app.getHttpServer()).get(`/persons/${PERSON.personId}`);
      expect(res.status).toBe(401);
      const body = JSON.stringify(res.body);
      expect(body).not.toContain('Quillfeather');
      expect(body).not.toContain('2001-02-03');
      expect(body).not.toContain('QUI0000001');
    });

    it('200s the same GET when the token is presented', async () => {
      const res = await request(app.getHttpServer()).get(`/persons/${PERSON.personId}`).set('X-Service-Token', TOKEN);
      expect(res.status).toBe(200);
      expect(res.body.person.standardFamilyName).toBe('Quillfeather');
    });

    it('401s a wrong token', async () => {
      const res = await request(app.getHttpServer()).get(`/persons/${PERSON.personId}`).set('X-Service-Token', 'wrong');
      expect(res.status).toBe(401);
    });

    it('leaves /health reachable without a token — @Public()', async () => {
      const res = await request(app.getHttpServer()).get('/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
    });
  });

  describe('auth explicitly disabled', () => {
    let app: INestApplication;
    beforeAll(async () => {
      app = await buildApp({ token: '', disabled: true });
    });
    afterAll(async () => {
      await app.close();
    });

    it('serves without a token (the documented local-development escape hatch)', async () => {
      const res = await request(app.getHttpServer()).get(`/persons/${PERSON.personId}`);
      expect(res.status).toBe(200);
    });
  });
});

// The wiring assertion the HTTP tests above cannot make. Reads AppModule's
// own DI metadata, so it fails if the APP_GUARD provider is ever dropped —
// the single edit that would silently return this service to answering every
// request unauthenticated.
describe('AppModule wiring', () => {
  it('registers ServiceTokenGuard as a global APP_GUARD', async () => {
    const { AppModule } = await import('../app.module');
    const providers = Reflect.getMetadata('providers', AppModule) as Array<{ provide?: unknown; useClass?: unknown }>;
    const globalGuards = providers.filter((p) => p?.provide === APP_GUARD);
    expect(globalGuards).toHaveLength(1);
    expect(globalGuards[0].useClass).toBe(ServiceTokenGuard);
  });

  it('registers a SERVICE_AUTH_CONFIG factory so the guard has a config to read', async () => {
    // Resolved here rather than shared from the test above, so this assertion stands
    // on its own. `require('../app.module')` was equivalent under jest; the vitest
    // runner transforms these files as ESM, where a CJS require cannot resolve a
    // relative TypeScript specifier. The assertion below is unchanged.
    const { AppModule } = await import('../app.module');
    const providers = Reflect.getMetadata('providers', AppModule) as Array<{ provide?: unknown }>;
    expect(providers.some((p) => p?.provide === SERVICE_AUTH_CONFIG)).toBe(true);
  });
});
