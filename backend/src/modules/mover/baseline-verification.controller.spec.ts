/**
 * HTTP contract of the backfilled baseline check: policy-admin and super-admin only (RolesGuard,
 * with the role hierarchy), the tenant and the audited actor from the authenticated user (never
 * the body), and strict Zod validation of the decision at the gate.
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
import { getCurrentTenantId } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { globalExceptionFilters } from '@shared/filters/global-exception-filters';
import { BaselineVerificationController } from './baseline-verification.controller';
import { BaselineVerificationService } from './baseline-verification.service';

/** Stand-in for JwtAuthGuard: the caller's roles and tenant come from its (trusted) token. */
@Injectable()
class TestAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const tenantId = String(req.headers['x-test-tenant'] ?? 'tenant-a');
    req.user = {
      sub: 'user-1',
      email: `admin@${tenantId}.example`,
      roles: String(req.headers['x-test-roles'] ?? '').split(','),
      tenantId,
    };
    return true;
  }
}

const ID = '64b7f0c2a1b2c3d4e5f60718';
const BASE = '/movers/baseline-verification';
const SALES = { system: 'entra', type: 'group', nativeId: 'g-sales' };
/** When the list the admin decided on was checked. */
const SEEN = '2026-12-01T09:00:00.123Z';

describe('Backfilled baseline check HTTP API', () => {
  let app: INestApplication;
  const seenTenants: string[] = [];
  const service = {
    overview: jest.fn(async () => {
      seenTenants.push(getCurrentTenantId());
      return { unverified: 0, counts: {}, items: [], total: 0, running: false };
    }),
    start: jest.fn(async () => {
      seenTenants.push(getCurrentTenantId());
      return { workflowId: 'wf-pass' };
    }),
    decide: jest.fn(async () => {
      seenTenants.push(getCurrentTenantId());
      return { workflowId: 'wf-removal' };
    }),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [BaselineVerificationController],
      providers: [
        { provide: BaselineVerificationService, useValue: service },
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

  beforeEach(() => {
    jest.clearAllMocks();
    seenTenants.length = 0;
  });

  const as = (roles: string, tenant = 'tenant-a') => ({
    'x-test-roles': roles,
    'x-test-tenant': tenant,
  });

  it.each(['viewer', 'operator', 'connector-admin'])(
    'every route requires policy-admin (%s gets 403)',
    async (role) => {
      const server = app.getHttpServer();
      await request(server).get(BASE).set(as(role)).expect(403);
      await request(server).post(`${BASE}/run`).set(as(role)).send({}).expect(403);
      await request(server)
        .post(`${BASE}/${ID}/decide`)
        .set(as(role))
        .send({ remove: [SALES], checkedAt: SEEN })
        .expect(403);
      expect(service.overview).not.toHaveBeenCalled();
      expect(service.start).not.toHaveBeenCalled();
      expect(service.decide).not.toHaveBeenCalled();
    },
  );

  it.each(['policy-admin', 'super-admin'])('%s may read, start and decide', async (role) => {
    const server = app.getHttpServer();
    await request(server).get(BASE).set(as(role)).expect(200);
    await request(server).post(`${BASE}/run`).set(as(role)).send({}).expect(202);
    await request(server)
      .post(`${BASE}/${ID}/decide`)
      .set(as(role))
      .send({ remove: [SALES], checkedAt: SEEN })
      .expect(202);
  });

  it('runs in the token tenant and records the token user', async () => {
    const server = app.getHttpServer();
    const run = await request(server).post(`${BASE}/run`).set(as('policy-admin', 'tenant-b'));
    expect(run.status).toBe(202);
    expect(run.body).toEqual({ workflowId: 'wf-pass' });
    await request(server)
      .post(`${BASE}/${ID}/decide`)
      .set(as('policy-admin', 'tenant-b'))
      .send({ remove: [SALES], checkedAt: SEEN, comment: 'Left over from Sales' })
      .expect(202);
    await request(server)
      .get(`${BASE}?status=pending-review&page=2&limit=10`)
      .set(as('policy-admin', 'tenant-b'))
      .expect(200);

    expect(service.start).toHaveBeenCalledWith('admin@tenant-b.example');
    expect(service.decide).toHaveBeenCalledWith(
      ID,
      { remove: [SALES], checkedAt: new Date(SEEN), comment: 'Left over from Sales' },
      'admin@tenant-b.example',
    );
    expect(service.overview).toHaveBeenCalledWith({ status: 'pending-review', page: 2, limit: 10 });
    expect(seenTenants).toEqual(['tenant-b', 'tenant-b', 'tenant-b']);
  });

  it('a body cannot name the actor or the tenant (400, nothing decided)', async () => {
    const server = app.getHttpServer();
    await request(server)
      .post(`${BASE}/${ID}/decide`)
      .set(as('policy-admin'))
      .send({ remove: [SALES], checkedAt: SEEN, decidedBy: 'someone-else', tenantId: 'tenant-b' })
      .expect(400);
    await request(server)
      .post(`${BASE}/run`)
      .set(as('policy-admin'))
      .send({ tenantId: 'tenant-b' })
      .expect(400);
    expect(service.decide).not.toHaveBeenCalled();
    expect(service.start).not.toHaveBeenCalled();
  });

  it('decide refuses an unknown type and more than 200 removals with 400', async () => {
    const server = app.getHttpServer();
    const decide = (body: unknown) =>
      request(server)
        .post(`${BASE}/${ID}/decide`)
        .set(as('policy-admin'))
        .send(body as object);

    await decide({ remove: [{ ...SALES, type: 'application' }], checkedAt: SEEN }).expect(400);
    await decide({
      remove: Array.from({ length: 201 }, (_, i) => ({ ...SALES, nativeId: `g-${i}` })),
      checkedAt: SEEN,
    }).expect(400);
    await decide({ remove: [{ ...SALES, extra: true }], checkedAt: SEEN }).expect(400);
    await decide({}).expect(400);
    await request(server)
      .post(`${BASE}/not-an-id/decide`)
      .set(as('policy-admin'))
      .send({ remove: [], checkedAt: SEEN })
      .expect(400);
    expect(service.decide).not.toHaveBeenCalled();
  });

  it('decide needs the check time of the list the admin saw (400 without it, nothing decided)', async () => {
    const server = app.getHttpServer();
    const decide = (body: unknown) =>
      request(server)
        .post(`${BASE}/${ID}/decide`)
        .set(as('policy-admin'))
        .send(body as object);

    await decide({ remove: [SALES] }).expect(400);
    await decide({ remove: [SALES], checkedAt: 'yesterday' }).expect(400);
    expect(service.decide).not.toHaveBeenCalled();
    await decide({ remove: [SALES], checkedAt: SEEN }).expect(202);
    expect(service.decide).toHaveBeenCalledWith(
      ID,
      { remove: [SALES], checkedAt: new Date(SEEN) },
      'admin@tenant-a.example',
    );
  });

  it('refuses an unknown status filter and a page size above 100', async () => {
    const server = app.getHttpServer();
    await request(server).get(`${BASE}?status=everything`).set(as('policy-admin')).expect(400);
    await request(server).get(`${BASE}?limit=101`).set(as('policy-admin')).expect(400);
    expect(service.overview).not.toHaveBeenCalled();
  });
});
