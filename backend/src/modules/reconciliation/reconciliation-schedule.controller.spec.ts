/**
 * HTTP contract of the tenant's reconciliation schedule: an operator reads it (who may start a
 * run sees when the next one is due; the answer holds a notify address, so a viewer gets 403), a
 * policy-admin changes it (a standing control and the switch that lets unattended runs start
 * orphan cleanups). Tenant and actor come from the authenticated user; the body passes the strict
 * Zod schema before the service, Temporal or the store is asked.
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
import { ReconciliationScheduleController } from './reconciliation-schedule.controller';
import { ReconciliationScheduleService } from './reconciliation-schedule.service';
import { defaultReconciliationSchedule } from './reconciliation-schedule';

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

const BODY = {
  enabled: true,
  startOrphanCleanups: false,
  timeOfDay: '05:30',
  timeZone: 'Europe/Helsinki',
  notifyOnDrift: true,
  maxDriftsBeforeAlert: 10,
  criticalDriftAlertThreshold: 5,
};

describe('Reconciliation schedule HTTP API', () => {
  let app: INestApplication;
  const seenTenants: string[] = [];
  const service = {
    getSetting: jest.fn(async () => {
      seenTenants.push(getCurrentTenantId());
      return {
        ...defaultReconciliationSchedule(),
        configured: false,
        schedule: { state: 'absent' },
      };
    }),
    updateSetting: jest.fn(async (dto: object, actor: string) => {
      seenTenants.push(getCurrentTenantId());
      return { ...dto, configured: true, updatedBy: actor, schedule: { state: 'active' } };
    }),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ReconciliationScheduleController],
      providers: [
        { provide: ReconciliationScheduleService, useValue: service },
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

  it('GET answers 403 for a viewer and 200 for an operator', async () => {
    const server = app.getHttpServer();
    await request(server).get('/reconciliation/schedule').set(as('viewer')).expect(403);
    expect(service.getSetting).not.toHaveBeenCalled();

    const res = await request(server)
      .get('/reconciliation/schedule')
      .set(as('operator', 'tenant-b'))
      .expect(200);

    expect(res.body).toMatchObject({ enabled: false, configured: false });
    expect(seenTenants).toEqual(['tenant-b']);
  });

  it('PUT answers 403 for an operator', async () => {
    await request(app.getHttpServer())
      .put('/reconciliation/schedule')
      .set(as('operator'))
      .send(BODY)
      .expect(403);

    expect(service.updateSetting).not.toHaveBeenCalled();
  });

  it('PUT passes the parsed body and the authenticated actor for a policy-admin', async () => {
    const res = await request(app.getHttpServer())
      .put('/reconciliation/schedule')
      .set(as('policy-admin', 'tenant-b'))
      .send(BODY)
      .expect(200);

    expect(service.updateSetting).toHaveBeenCalledWith(BODY, 'admin@tenant-b.example');
    expect(seenTenants).toEqual(['tenant-b']);
    expect(res.body).toMatchObject({ configured: true, updatedBy: 'admin@tenant-b.example' });
  });

  it('PUT answers 400 for a time zone that is none, with the field in the message, and asks neither Temporal nor the store', async () => {
    const res = await request(app.getHttpServer())
      .put('/reconciliation/schedule')
      .set(as('policy-admin'))
      .send({ ...BODY, timeZone: 'Mars/Olympus' })
      .expect(400);

    expect(JSON.stringify(res.body)).toContain('timeZone');
    expect(service.updateSetting).not.toHaveBeenCalled();
  });

  it('PUT answers 400 for a time that is not HH:mm', async () => {
    const res = await request(app.getHttpServer())
      .put('/reconciliation/schedule')
      .set(as('policy-admin'))
      .send({ ...BODY, timeOfDay: '5:30' })
      .expect(400);

    expect(JSON.stringify(res.body)).toContain('timeOfDay');
    expect(service.updateSetting).not.toHaveBeenCalled();
  });

  it('PUT answers 400 for a tenantId or a schedule field the setting does not have', async () => {
    for (const extra of [{ tenantId: 'tenant-c' }, { cronSchedule: '* * * * *' }]) {
      await request(app.getHttpServer())
        .put('/reconciliation/schedule')
        .set(as('policy-admin'))
        .send({ ...BODY, ...extra })
        .expect(400);
    }
    expect(service.updateSetting).not.toHaveBeenCalled();
  });
});
