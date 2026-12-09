/**
 * The access baseline on the identity (in-memory MongoDB): recorded once from the policy profile
 * (the first SYNCED target), never overwritten by a later provisioning, advanced field by field
 * by a completed mover run, and only within the caller's tenant. A backfilled baseline is marked
 * verified once, and the migration 20261130000000 builds the index that lists the backfilled ones.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import mongoose, { Model } from 'mongoose';
import type { Db } from 'mongodb';
import { tenantPlugin } from '@infrastructure/multi-tenancy/tenant.plugin';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { IdentityOnionService } from './identity-onion.service';
import { Identity, IdentitySchema, IdentityDocument } from './schemas/identity.schema';
import { ReconciliationConfigService } from './reconciliation-config.service';
import { LoggerFactoryService } from '@infrastructure/observability/contextual-logger.service';
import { createMockLoggerFactory, TEST_TENANT_ID, closeTestDb, testDbUri } from '@testing';
import { up } from '../../../migrations/20261130000000-identity-backfilled-baseline-index';
import {
  BACKFILLED_BASELINE_INDEX,
  BACKFILLED_BASELINE_INDEX_KEY,
  BACKFILLED_BASELINE_INDEX_OPTIONS,
} from './identity-backfilled-baseline';

mongoose.plugin(tenantPlugin);

const OTHER_TENANT = 'tenant-other';

describe('access baseline (MongoDB)', () => {
  let moduleRef: TestingModule;
  let onion: IdentityOnionService;
  let identityModel: Model<IdentityDocument>;

  beforeAll(async () => {
    const { factory: loggerFactory } = createMockLoggerFactory();
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        MongooseModule.forRoot(testDbUri()),
        MongooseModule.forFeature([{ name: Identity.name, schema: IdentitySchema }]),
      ],
      providers: [
        IdentityOnionService,
        {
          provide: ReconciliationConfigService,
          useValue: { getHrSourceTags: jest.fn().mockResolvedValue(['hr']) },
        },
        { provide: LoggerFactoryService, useValue: loggerFactory },
      ],
    }).compile();
    onion = moduleRef.get(IdentityOnionService);
    identityModel = moduleRef.get(getModelToken(Identity.name));
  });

  afterAll(async () => {
    await moduleRef?.close();
    await closeTestDb();
  });

  afterEach(async () => {
    await identityModel.collection.deleteMany({});
  });

  async function seed(tenantId: string, profile: Record<string, unknown>): Promise<string> {
    return withTenantContext(tenantId, async () => {
      const doc = await identityModel.create({
        tenantId,
        profile: {
          firstName: 'Ada',
          lastName: 'Lovelace',
          email: 'ada@acme.test',
          mobilePhone: '+358 40 123 4567',
          status: 'ACTIVE',
          ...profile,
        },
        sources: [
          {
            sourceName: 'csv-hr',
            externalId: 'E-1',
            sourceRole: 'primary-hr',
            rawData: { jobTitle: 'Engineer', departmentName: profile.departmentName },
          },
        ],
      });
      return doc._id.toString();
    });
  }

  /** The stored baseline, read past the tenant plugin. */
  const baselineOf = async (id: string) =>
    (await identityModel.collection.findOne({ _id: new mongoose.Types.ObjectId(id) }))
      ?.accessBaseline as
      | {
          attributes: Record<string, unknown>;
          recordedBy: string;
          recordedAt: Date;
          backfilledAt?: Date;
          backfillVerified?: { at: Date; by: string; as: string };
        }
      | undefined;

  /** A baseline as migration 20261129000000 backfilled it. */
  async function seedBackfilled(tenantId: string, profile: Record<string, unknown>) {
    const id = await seed(tenantId, profile);
    await withTenantContext(tenantId, () => onion.recordInitialAccessBaseline(id));
    await identityModel.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(id) },
      { $set: { 'accessBaseline.backfilledAt': new Date('2026-11-29T00:00:00Z') } },
    );
    return id;
  }

  it('records the policy profile once, without names or contact data', async () => {
    const id = await seed(TEST_TENANT_ID, { departmentName: 'Sales', costCenter: 'CC-1' });

    await expect(
      withTenantContext(TEST_TENANT_ID, () => onion.recordInitialAccessBaseline(id)),
    ).resolves.toBe(true);
    const first = await baselineOf(id);
    expect(first?.recordedBy).toBe('provisioning');
    expect(first?.attributes).toMatchObject({
      departmentName: 'Sales',
      costCenter: 'CC-1',
      status: 'ACTIVE',
      contracts: [expect.objectContaining({ title: 'Engineer', department: 'Sales' })],
    });
    expect(JSON.stringify(first?.attributes)).not.toMatch(/Ada|Lovelace|acme\.test|4567/);

    // A later SYNCED target (an onboarding re-run that only adds) does not move it.
    await identityModel.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(id) },
      { $set: { 'profile.departmentName': 'Engineering' } },
    );
    await expect(
      withTenantContext(TEST_TENANT_ID, () => onion.recordInitialAccessBaseline(id)),
    ).resolves.toBe(false);
    expect((await baselineOf(id))?.attributes.departmentName).toBe('Sales');
  });

  it('a completed mover run advances only the attributes it applied', async () => {
    const id = await seed(TEST_TENANT_ID, { departmentName: 'Sales', costCenter: 'CC-1' });
    await withTenantContext(TEST_TENANT_ID, () => onion.recordInitialAccessBaseline(id));

    await withTenantContext(TEST_TENANT_ID, () =>
      onion.advanceAccessBaseline(id, { departmentName: 'Engineering', location: null }),
    );

    const baseline = await baselineOf(id);
    expect(baseline?.recordedBy).toBe('mover');
    expect(baseline?.attributes).toMatchObject({
      departmentName: 'Engineering',
      costCenter: 'CC-1', // not applied by this run: still pending for the preview
      location: null,
    });
  });

  it('a mover run on an identity without a baseline records a first one', async () => {
    const id = await seed(TEST_TENANT_ID, { departmentName: 'Engineering' });

    await withTenantContext(TEST_TENANT_ID, () =>
      onion.advanceAccessBaseline(id, { departmentName: 'Engineering' }),
    );

    expect((await baselineOf(id))?.attributes.departmentName).toBe('Engineering');
  });

  describe('a backfilled baseline marked verified', () => {
    it('marks a backfilled baseline verified once: backfilledAt goes, who and how stay, the attributes are untouched', async () => {
      const id = await seedBackfilled(TEST_TENANT_ID, { departmentName: 'Sales' });
      const before = await baselineOf(id);

      await expect(
        withTenantContext(TEST_TENANT_ID, () =>
          onion.markAccessBaselineVerified(id, 'system:baseline-verification', 'nothing-held'),
        ),
      ).resolves.toBe(true);

      const after = await baselineOf(id);
      expect(after).not.toHaveProperty('backfilledAt');
      expect(after?.backfillVerified).toEqual({
        at: expect.any(Date),
        by: 'system:baseline-verification',
        as: 'nothing-held',
      });
      expect(after?.attributes).toEqual(before?.attributes);
      expect(after?.recordedAt).toEqual(before?.recordedAt);
      expect(after?.recordedBy).toBe(before?.recordedBy);

      await expect(
        withTenantContext(TEST_TENANT_ID, () =>
          onion.markAccessBaselineVerified(id, 'admin@acme.test', 'kept'),
        ),
      ).resolves.toBe(false);
      expect((await baselineOf(id))?.backfillVerified?.by).toBe('system:baseline-verification');
    });

    it("leaves a baseline that was not backfilled, and another tenant's identity, as they are", async () => {
      const recorded = await seed(TEST_TENANT_ID, { departmentName: 'Sales' });
      await withTenantContext(TEST_TENANT_ID, () => onion.recordInitialAccessBaseline(recorded));
      const other = await seedBackfilled(OTHER_TENANT, { departmentName: 'Sales' });

      for (const id of [recorded, other]) {
        await expect(
          withTenantContext(TEST_TENANT_ID, () =>
            onion.markAccessBaselineVerified(id, 'admin@acme.test', 'removed'),
          ),
        ).resolves.toBe(false);
        expect(await baselineOf(id)).not.toHaveProperty('backfillVerified');
      }
      expect((await baselineOf(other))?.backfilledAt).toEqual(new Date('2026-11-29T00:00:00Z'));
    });

    it('a mover run after it advances the baseline and keeps backfillVerified', async () => {
      const id = await seedBackfilled(TEST_TENANT_ID, { departmentName: 'Sales' });
      await withTenantContext(TEST_TENANT_ID, () =>
        onion.markAccessBaselineVerified(id, 'admin@acme.test', 'removed'),
      );

      await withTenantContext(TEST_TENANT_ID, () =>
        onion.advanceAccessBaseline(id, { departmentName: 'Engineering' }),
      );

      const baseline = await baselineOf(id);
      expect(baseline?.attributes.departmentName).toBe('Engineering');
      expect(baseline?.recordedBy).toBe('mover');
      expect(baseline?.backfillVerified).toMatchObject({ by: 'admin@acme.test', as: 'removed' });
      expect(baseline).not.toHaveProperty('backfilledAt');
    });

    it('the migration builds the index the schema declares for backfilled baselines', async () => {
      const db = identityModel.db.db as unknown as Db;
      const backfilled = await seedBackfilled(TEST_TENANT_ID, { departmentName: 'Sales' });
      await seed(TEST_TENANT_ID, { departmentName: 'Engineering', email: 'grace@acme.test' });

      // Twice: safe to rerun, and the same name, key and options as the schema's (Mongoose
      // may have built the schema's index at start; another definition would conflict)
      await up(db);
      await up(db);

      const declared = IdentitySchema.indexes().find(
        ([, options]) => options?.name === BACKFILLED_BASELINE_INDEX,
      );
      expect(declared).toEqual([BACKFILLED_BASELINE_INDEX_KEY, BACKFILLED_BASELINE_INDEX_OPTIONS]);
      const built = (await identityModel.collection.indexes()).find(
        (i) => i.name === BACKFILLED_BASELINE_INDEX,
      );
      expect(built?.key).toEqual(BACKFILLED_BASELINE_INDEX_KEY);
      expect(built?.partialFilterExpression).toEqual(
        BACKFILLED_BASELINE_INDEX_OPTIONS.partialFilterExpression,
      );
      // Only the backfilled identity is in it
      const listed = await identityModel.collection
        .find({ tenantId: TEST_TENANT_ID, 'accessBaseline.backfilledAt': { $exists: true } })
        .hint(BACKFILLED_BASELINE_INDEX)
        .sort({ _id: 1 })
        .toArray();
      expect(listed.map((d) => String(d._id))).toEqual([backfilled]);
    });
  });

  it("does not touch another tenant's identity", async () => {
    const id = await seed(OTHER_TENANT, { departmentName: 'Sales' });

    await expect(
      withTenantContext(TEST_TENANT_ID, () => onion.recordInitialAccessBaseline(id)),
    ).resolves.toBe(false);
    await withTenantContext(TEST_TENANT_ID, () =>
      onion.advanceAccessBaseline(id, { departmentName: 'Engineering' }),
    );

    expect(await baselineOf(id)).toBeUndefined();
  });
});
