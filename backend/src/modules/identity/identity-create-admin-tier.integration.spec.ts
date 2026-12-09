/**
 * POST /identity writes through the Hub upsert: a body that correlates to an existing identity is
 * merged into it (a source entry pushed, the profile reconciled), and a body whose email another
 * identity has without correlating writes a conflict flag onto that identity before the 409. When
 * that identity is a linked admin identity, the create is a change of the admin account, so it
 * needs a role that may create its tier (review finding 1, 2026-12-01): 403 before anything is
 * written, audited as ADMIN_ACCOUNT_CHANGE_REFUSED.
 *
 * Real Hub upsert, real correlation engine and the default correlation settings (one email rule,
 * confidence 0.7 against the threshold 0.7: a match of the same first and last name merges, a
 * match whose first and last name both differ is held for review), on in-memory MongoDB.
 */
import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  Injectable,
  NestMiddleware,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import { ZodValidationPipe } from '@anatine/zod-nestjs';
import mongoose, { Model } from 'mongoose';
import type { NextFunction, Request, Response } from 'express';
import * as request from 'supertest';
import { tenantPlugin } from '@infrastructure/multi-tenancy/tenant.plugin';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { TenantContextInterceptor } from '@infrastructure/multi-tenancy/tenant-context.interceptor';
import { CorrelationMiddleware } from '@infrastructure/middleware/correlation.middleware';
import { CorrelationHashService } from '@infrastructure/services/correlation-hash.service';
import { LoggerFactoryService } from '@infrastructure/observability/contextual-logger.service';
import { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import { globalExceptionFilters } from '@shared/filters/global-exception-filters';
import { UserStatus } from '@shared/dtos/standard-user.dto';
import { createMockLoggerFactory, createMockEventEmitter, closeTestDb, testDbUri } from '@testing';
import { IdentityController } from './identity.controller';
import { IdentityService } from './identity.service';
import { IdentityQueryService } from './identity-query.service';
import { IdentityMutationService } from './identity-mutation.service';
import { IdentityCorrelationService } from './identity-correlation.service';
import { IdentityUncorrelatedService } from './identity-uncorrelated.service';
import { IdentityProvisioningService } from './identity-provisioning.service';
import { IdentityOnionService } from './identity-onion.service';
import { IdentityDeletedMatchService } from './identity-deleted-match.service';
import { LeaverPolicy, LeaverPolicySchema } from '../leavers/schemas/leaver-policy.schema';
import { Identity, IdentitySchema, IdentityDocument } from './schemas/identity.schema';
import { ReconciliationService } from './reconciliation.service';
import { ReconciliationConfigService } from './reconciliation-config.service';
import { CorrelationConfigService } from '../correlation-config/correlation-config.service';
import { CorrelationConfigRegistry } from '../correlation-config/correlation-config.registry';
import { CorrelationRuleEngine } from './correlation/correlation-rule.engine';
import { AuditService } from '../audit/audit.service';
import { AdminTierChangeCheckService } from './admin-tier-change-check.service';

mongoose.plugin(tenantPlugin);

const TENANT = 'tenant-a';
const ADMIN_EMAIL = 'adm-ada@corp.example';

/** The caller's roles come from the test header (default operator). */
@Injectable()
class TestAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const roles = String(req.headers['x-test-roles'] ?? 'operator').split(',');
    req.user = { sub: 'op', email: 'op@corp.example', roles, tenantId: TENANT };
    return true;
  }
}

@Injectable()
class RequestContextMiddleware implements NestMiddleware {
  private readonly inner = new CorrelationMiddleware();
  use(req: Request, res: Response, next: NextFunction): void {
    this.inner.use(req, res, next);
  }
}

describe('POST /identity onto a linked admin identity (HTTP + in-memory MongoDB)', () => {
  let moduleRef: TestingModule;
  let app: INestApplication;
  let identityModel: Model<IdentityDocument>;
  const audit = { log: jest.fn() };

  beforeAll(async () => {
    const { factory: loggerFactory } = createMockLoggerFactory();
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        MongooseModule.forRoot(testDbUri()),
        MongooseModule.forFeature([
          { name: Identity.name, schema: IdentitySchema },
          { name: LeaverPolicy.name, schema: LeaverPolicySchema },
        ]),
      ],
      controllers: [IdentityController],
      providers: [
        AdminTierChangeCheckService,
        { provide: AuditService, useValue: audit },
        IdentityQueryService,
        IdentityMutationService,
        IdentityCorrelationService,
        IdentityUncorrelatedService,
        IdentityProvisioningService,
        IdentityOnionService,
        IdentityDeletedMatchService,
        IdentityService,
        // The settings as an installation without a blueprint reads them: the default email rule
        CorrelationConfigService,
        CorrelationConfigRegistry,
        CorrelationRuleEngine,
        {
          provide: ReconciliationService,
          useValue: {
            reconcile: jest.fn((identity: unknown) => Promise.resolve(identity)),
            hrOwnersOf: jest.fn().mockResolvedValue({}),
          },
        },
        {
          provide: ReconciliationConfigService,
          useValue: { getHrSourceTags: jest.fn().mockResolvedValue(['csv-hr']) },
        },
        { provide: CorrelationHashService, useValue: { hash: jest.fn() } },
        { provide: LoggerFactoryService, useValue: loggerFactory },
        { provide: DomainEventEmitterService, useValue: createMockEventEmitter() },
      ],
    })
      .useMocker(() => ({}))
      .compile();

    app = moduleRef.createNestApplication({ logger: false });
    const contextMiddleware = new RequestContextMiddleware();
    app.use((req: Request, res: Response, next: NextFunction) =>
      contextMiddleware.use(req, res, next),
    );
    app.useGlobalGuards(new TestAuthGuard());
    app.useGlobalInterceptors(new TenantContextInterceptor());
    app.useGlobalPipes(new ZodValidationPipe());
    app.useGlobalFilters(...globalExceptionFilters(app.get(HttpAdapterHost)));
    await app.init();
    identityModel = moduleRef.get(getModelToken(Identity.name));
  });

  afterEach(async () => {
    await identityModel.deleteMany({}, { skipTenantScope: true });
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await app.close();
    await closeTestDb();
  });

  /** A person with a TIER_0 admin identity, as PrivilegedAccessService creates them. */
  async function seedAdmin(): Promise<{ personId: string; adminId: string }> {
    return withTenantContext(TENANT, async () => {
      const person = await identityModel.create({
        tenantId: TENANT,
        profile: { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@corp.example' },
      });
      const admin = await identityModel.create({
        tenantId: TENANT,
        parentIdentityId: String(person._id),
        adminTier: 'TIER_0',
        profile: {
          firstName: 'Ada',
          lastName: 'Lovelace',
          email: ADMIN_EMAIL,
          employmentType: 'ADMIN_ACCOUNT',
          sourceSystem: 'euroid-pam',
          status: 'INACTIVE',
        },
        sources: [{ sourceName: 'euroid-pam', externalId: ADMIN_EMAIL, rawData: {} }],
        metadata: { correlationStatus: 'correlated' },
      });
      return { personId: String(person._id), adminId: String(admin._id) };
    });
  }

  const body = (overrides: Record<string, unknown> = {}) => ({
    sourceSystem: 'Manual-Test',
    sourceUserId: 'manual-1',
    firstName: 'Ada',
    lastName: 'Lovelace',
    email: ADMIN_EMAIL,
    status: UserStatus.ACTIVE,
    ...overrides,
  });

  const post = (payload: object, roles = 'operator') =>
    request(app.getHttpServer()).post('/identity').set('x-test-roles', roles).send(payload);

  async function adminNow(adminId: string) {
    return identityModel.findOne({ _id: adminId }, null, { skipTenantScope: true }).lean().exec();
  }

  it('refuses a body that correlates to the admin identity, before anything is written', async () => {
    const { adminId } = await seedAdmin();
    const before = await adminNow(adminId);

    const res = await post(body());

    expect(res.status).toBe(403);
    expect(res.body.message).toContain('TIER_0 admin account');
    const after = await adminNow(adminId);
    expect(after?.sources).toHaveLength(1);
    expect(after?.__v).toBe(before?.__v);
    expect(after?.metadata).toEqual(before?.metadata);
    expect(await identityModel.countDocuments({}, { skipTenantScope: true })).toBe(2);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ADMIN_ACCOUNT_CHANGE_REFUSED',
        resourceId: adminId,
        payload: expect.objectContaining({
          metadata: expect.objectContaining({ adminTier: 'TIER_0', operation: 'POST /identity' }),
        }),
      }),
    );
  });

  it('refuses a body whose email is the admin identity without correlating: no conflict flag', async () => {
    const { adminId } = await seedAdmin();

    // Both names differ: the email match is held for review, which flags the admin identity
    const res = await post(body({ firstName: 'Grace', lastName: 'Hopper' }));

    expect(res.status).toBe(403);
    const after = await adminNow(adminId);
    expect(after?.metadata?.correlationConflict).toBeUndefined();
    expect(after?.metadata?.conflictDetails).toBeUndefined();
    expect(after?.metadata?.requiresReview).toBeUndefined();
    expect(await identityModel.countDocuments({}, { skipTenantScope: true })).toBe(2);
  });

  it('lets a role that may create the tier merge the record into the admin identity', async () => {
    const { adminId } = await seedAdmin();

    const res = await post(body(), 'super-admin');

    expect(res.status).toBe(201);
    expect(res.body.user._id).toBe(adminId);
    const after = await adminNow(adminId);
    expect(after?.sources.map((s) => s.sourceName)).toEqual(['euroid-pam', 'manual-test']);
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('merges into an ordinary identity for an operator as before', async () => {
    const { personId } = await seedAdmin();

    const res = await post(body({ email: 'ada@corp.example' }));

    expect(res.status).toBe(201);
    expect(res.body.user._id).toBe(personId);
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('mints a new identity for an operator when nothing correlates', async () => {
    await seedAdmin();

    const res = await post(body({ email: 'new@corp.example', sourceUserId: 'manual-2' }));

    expect(res.status).toBe(201);
    expect(await identityModel.countDocuments({}, { skipTenantScope: true })).toBe(3);
  });
});
