/**
 * AdminTierTargetsService resolves the identities the users of a batch request would change
 * before the batch starts (review finding 3, 2026-12-01): the identity the Hub upsert itself
 * picks (run with hooks that stop it before its first write), the live identity with the user's
 * email and the identity its `_id` names. Real Hub upsert, real correlation engine and the default
 * correlation settings (one email rule), on in-memory MongoDB.
 */
import { ForbiddenException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import mongoose, { Model } from 'mongoose';
import { tenantPlugin } from '@infrastructure/multi-tenancy/tenant.plugin';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { CorrelationHashService } from '@infrastructure/services/correlation-hash.service';
import { LoggerFactoryService } from '@infrastructure/observability/contextual-logger.service';
import { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import { UserStatus } from '@shared/dtos/standard-user.dto';
import { createMockLoggerFactory, createMockEventEmitter, closeTestDb, testDbUri } from '@testing';
import { IdentityCorrelationService } from './identity-correlation.service';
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
import { AdminTierTargetsService } from './admin-tier-targets.service';

mongoose.plugin(tenantPlugin);

const TENANT = 'tenant-a';
const ADMIN_EMAIL = 'adm-ada@corp.example';
const OP = 'POST /bulk-provisioning/start';
const operator = { email: 'op@corp.example', sub: 'op', roles: ['operator'] };

describe('AdminTierTargetsService (in-memory MongoDB)', () => {
  let moduleRef: TestingModule;
  let identityModel: Model<IdentityDocument>;
  let targets: AdminTierTargetsService;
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
      providers: [
        AdminTierTargetsService,
        AdminTierChangeCheckService,
        { provide: AuditService, useValue: audit },
        IdentityCorrelationService,
        IdentityOnionService,
        IdentityDeletedMatchService,
        CorrelationConfigService,
        CorrelationConfigRegistry,
        CorrelationRuleEngine,
        {
          provide: ReconciliationService,
          useValue: { reconcile: jest.fn((identity: unknown) => Promise.resolve(identity)) },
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
    identityModel = moduleRef.get(getModelToken(Identity.name));
    targets = moduleRef.get(AdminTierTargetsService);
  });

  afterEach(async () => {
    await identityModel.deleteMany({}, { skipTenantScope: true });
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await moduleRef.close();
    await closeTestDb();
  });

  const inTenant = <T>(fn: () => Promise<T>) => withTenantContext(TENANT, fn);

  /** A person with a TIER_0 admin identity, as PrivilegedAccessService creates them. */
  async function seed(): Promise<{ personId: string; adminId: string }> {
    return inTenant(async () => {
      const person = await identityModel.create({
        tenantId: TENANT,
        profile: { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@corp.example' },
        sources: [{ sourceName: 'csv', externalId: 'p-1', rawData: {} }],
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
        },
        sources: [{ sourceName: 'csv', externalId: 'adm-1', rawData: {} }],
      });
      return { personId: String(person._id), adminId: String(admin._id) };
    });
  }

  const user = (overrides: Record<string, unknown> = {}) => ({
    sourceSystem: 'Bulk',
    sourceUserId: 'b-1',
    firstName: 'Ada',
    lastName: 'Lovelace',
    email: 'new@corp.example',
    status: UserStatus.ACTIVE,
    tenantId: TENANT,
    ...overrides,
  });

  it('names the identity the Hub upsert would merge into, and writes nothing', async () => {
    const { adminId } = await seed();
    const before = await identityModel.find({}, null, { skipTenantScope: true }).lean().exec();

    const ids = await inTenant(() => targets.identitiesOf(user({ email: ADMIN_EMAIL })));

    expect(ids).toEqual([adminId]);
    const after = await identityModel.find({}, null, { skipTenantScope: true }).lean().exec();
    expect(after).toEqual(before);
  });

  it("names the identity a source key matches, and the one with the user's email", async () => {
    const { personId, adminId } = await seed();

    // The source key is the admin identity's; the email is the person's
    const ids = await inTenant(() =>
      targets.identitiesOf(
        user({ sourceSystem: 'csv', sourceUserId: 'adm-1', email: 'ada@corp.example' }),
      ),
    );

    expect(ids.sort()).toEqual([adminId, personId].sort());
  });

  it('names the identity a user read from the Hub carries as its _id', async () => {
    const { adminId } = await seed();

    const ids = await inTenant(() => targets.identitiesOf({ _id: adminId }));

    expect(ids).toEqual([adminId]);
  });

  it('names nothing for a user that would mint a new identity', async () => {
    await seed();

    expect(await inTenant(() => targets.identitiesOf(user()))).toEqual([]);
  });

  it('refuses an operator naming the entries, audited per admin identity', async () => {
    const { adminId } = await seed();

    const err = await Promise.resolve(
      inTenant(() =>
        targets.assertMayWriteUsers(
          [
            { entry: 'operation 1 (op-1)', user: user() },
            { entry: 'operation 2 (op-2)', user: user({ email: ADMIN_EMAIL }) },
          ],
          operator,
          OP,
        ),
      ),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as Error).message).toContain('Not started: operation 2 (op-2) would change');
    expect((err as Error).message).not.toContain('op-1');
    expect((err as Error).message).not.toContain(ADMIN_EMAIL);
    expect((err as Error).message).toContain(
      'TIER_0 admin account creation requires the super-admin',
    );
    expect(audit.log).toHaveBeenCalledTimes(1);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ADMIN_ACCOUNT_CHANGE_REFUSED',
        resourceId: adminId,
        payload: expect.objectContaining({
          metadata: expect.objectContaining({ operation: OP, entry: 'operation 2 (op-2)' }),
        }),
      }),
    );
  });

  it('lets a role that passes every tier through without resolving', async () => {
    await seed();
    const spy = jest.spyOn(targets, 'identitiesOf');

    await inTenant(() =>
      targets.assertMayWriteUsers(
        [{ entry: 'operation 1 (op-1)', user: user({ email: ADMIN_EMAIL }) }],
        { ...operator, roles: ['super-admin'] },
        OP,
      ),
    );

    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('lets an operator through for ordinary identities', async () => {
    await seed();

    await expect(
      inTenant(() =>
        targets.assertMayWriteUsers(
          [{ entry: 'operation 1 (op-1)', user: user({ email: 'ada@corp.example' }) }],
          operator,
          OP,
        ),
      ),
    ).resolves.toBeUndefined();
    expect(audit.log).not.toHaveBeenCalled();
  });
});
