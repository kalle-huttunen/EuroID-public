/**
 * HTTP contract of the read of a person's admin side: operator and up (the call makes EuroID
 * read the target systems), in the token's tenant, 404 for an identity not in it.
 */
import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  Injectable,
  NestMiddleware,
} from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR, HttpAdapterHost } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { NextFunction, Request, Response } from 'express';
import * as request from 'supertest';
import { RolesGuard } from '@infrastructure/auth/roles.guard';
import { TenantContextInterceptor } from '@infrastructure/multi-tenancy/tenant-context.interceptor';
import { CorrelationMiddleware } from '@infrastructure/middleware/correlation.middleware';
import { pamConfig } from '@infrastructure/config/pam.config';
import { globalExceptionFilters } from '@shared/filters/global-exception-filters';
import { LinkedAdminAccessController } from './linked-admin-access.controller';
import { LinkedAdminAccessOverviewService } from './linked-admin-access-overview.service';
import { LinkedAdminAccessReadCache } from './linked-admin-access-read-cache';

/** Stand-in for JwtAuthGuard: the caller's roles and tenant come from its (trusted) token. */
@Injectable()
class TestAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const tenantId = String(req.headers['x-test-tenant'] ?? 'tenant-a');
    req.user = {
      sub: 'user-1',
      email: `ops@${tenantId}.example`,
      roles: String(req.headers['x-test-roles'] ?? '').split(','),
      tenantId,
    };
    return true;
  }
}

const IDENTITY_ID = '64b7f0c2a1b2c3d4e5f60720';

describe('Linked admin access HTTP API', () => {
  let app: INestApplication;
  const overview = {
    forPerson: jest.fn(async (id: string, tenantId: string) => ({
      identityId: id,
      readAt: `read in ${tenantId}`,
      accounts: [],
      withoutAccount: [],
    })),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [LinkedAdminAccessController],
      providers: [
        LinkedAdminAccessReadCache,
        { provide: pamConfig.KEY, useValue: { adminAccessReadCacheMs: 0 } },
        { provide: LinkedAdminAccessOverviewService, useValue: overview },
        { provide: APP_GUARD, useClass: TestAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_INTERCEPTOR, useClass: TenantContextInterceptor },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    const correlation = new CorrelationMiddleware();
    app.use((req: Request, res: Response, next: NextFunction) =>
      (correlation as NestMiddleware).use(req, res, next),
    );
    app.useGlobalFilters(...globalExceptionFilters(app.get(HttpAdapterHost)));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => jest.clearAllMocks());

  const as = (roles: string, tenant = 'tenant-a') => ({
    'x-test-roles': roles,
    'x-test-tenant': tenant,
  });
  const read = (id = IDENTITY_ID) =>
    request(app.getHttpServer()).get(`/identity/${id}/access/admin-accounts`);

  it('an operator reads the overview, in the token tenant', async () => {
    const res = await read().set(as('operator', 'tenant-b')).expect(200);
    expect(overview.forPerson).toHaveBeenCalledWith(IDENTITY_ID, 'tenant-b');
    expect(res.body).toMatchObject({ identityId: IDENTITY_ID, readAt: 'read in tenant-b' });
    expect(typeof res.body.nextReadAt).toBe('string');
  });

  it('a viewer is refused (403) and nothing is read', async () => {
    await read().set(as('viewer')).expect(403);
    expect(overview.forPerson).not.toHaveBeenCalled();
  });

  it('answers 404 for an identity not in the tenant', async () => {
    overview.forPerson.mockResolvedValueOnce(null as never);
    await read().set(as('operator')).expect(404);
  });

  it('refuses an id that is not an ObjectId', async () => {
    await read('not-an-id').set(as('operator')).expect(400);
    expect(overview.forPerson).not.toHaveBeenCalled();
  });
});
