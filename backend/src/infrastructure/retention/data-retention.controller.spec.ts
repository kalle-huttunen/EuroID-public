import { INestApplication } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { DataRetentionController } from './data-retention.controller';
import { DataRetentionService } from './data-retention.service';
import { AuditService } from '@modules/audit/audit.service';
import { globalExceptionFilters } from '@shared/filters/global-exception-filters';
import { requestContext } from '@infrastructure/middleware/correlation.middleware';

describe('DataRetentionController', () => {
  let app: INestApplication;
  let retentionService: {
    purgeDeletedIdentities: jest.Mock;
    runRetentionChecks: jest.Mock;
    getRetentionConfig: jest.Mock;
  };
  let auditService: { log: jest.Mock };
  const prevNodeEnv = process.env.NODE_ENV;

  beforeEach(async () => {
    process.env.NODE_ENV = 'test';
    retentionService = {
      purgeDeletedIdentities: jest.fn().mockResolvedValue({
        usersPurged: 2,
        identitiesPurged: 3,
        cutoffDate: new Date('2026-01-01T00:00:00.000Z'),
      }),
      runRetentionChecks: jest.fn().mockResolvedValue({ eligible: 3 }),
      getRetentionConfig: jest.fn().mockReturnValue({ retentionDays: 90 }),
    };
    auditService = {
      log: jest.fn().mockResolvedValue(undefined),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [DataRetentionController],
      providers: [
        { provide: DataRetentionService, useValue: retentionService },
        { provide: AuditService, useValue: auditService },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.use((req: any, _res: any, next: () => void) => {
      req.user = {
        userId: 'u-1',
        email: 'admin@euroid.local',
        roles: ['super-admin'],
        tenantId: 'tenant-1',
      };
      requestContext.run(
        {
          correlationId: 'corr-1',
          tenantId: 'tenant-1',
          actor: 'admin@euroid.local',
          startTime: Date.now(),
        },
        () => next(),
      );
    });
    app.useGlobalFilters(...globalExceptionFilters(app.get(HttpAdapterHost)));
    await app.init();
  });

  afterEach(async () => {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    await app.close();
  });

  it('returns 404 from DevToolsGuard when NODE_ENV is production, staging, or unset', async () => {
    for (const env of ['production', 'staging', undefined]) {
      if (env === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = env;

      await request(app.getHttpServer()).post('/dev/retention/purge-deleted').expect(404);
      await request(app.getHttpServer()).post('/dev/retention/dry-run').expect(404);
      await request(app.getHttpServer()).get('/dev/retention/config').expect(404);
    }
    expect(retentionService.purgeDeletedIdentities).not.toHaveBeenCalled();
  });

  it('returns HTTP 200 on purge-deleted and records an audit event', async () => {
    const res = await request(app.getHttpServer())
      .post('/dev/retention/purge-deleted?retentionDays=30')
      .expect(200);

    expect(res.body).toMatchObject({ success: true, usersPurged: 2, identitiesPurged: 3 });
    expect(retentionService.purgeDeletedIdentities).toHaveBeenCalledWith(30);
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'DATA_RETENTION_PURGE',
        actor: 'admin@euroid.local',
        tenantId: 'tenant-1',
      }),
    );
  });

  it('returns HTTP 200 on dry-run', async () => {
    const res = await request(app.getHttpServer())
      .post('/dev/retention/dry-run?retentionDays=90')
      .expect(200);

    expect(res.body).toEqual({ eligible: 3 });
    expect(retentionService.runRetentionChecks).toHaveBeenCalledWith(90);
    expect(auditService.log).not.toHaveBeenCalled();
  });

  it.each(['0', '-5', '3651', 'abc', '1.5'])(
    'rejects invalid retentionDays=%s with 400 via ZodErrorFilter',
    async (badDays) => {
      await request(app.getHttpServer())
        .post(`/dev/retention/purge-deleted?retentionDays=${badDays}`)
        .expect(400);
      await request(app.getHttpServer())
        .post(`/dev/retention/dry-run?retentionDays=${badDays}`)
        .expect(400);
    },
  );
});
