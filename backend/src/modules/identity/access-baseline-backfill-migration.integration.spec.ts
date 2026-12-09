/**
 * Migration 20261129000000: identities that bulk provisioning marked SYNCED in Entra ID without an
 * access baseline get their first one, built as onboarding's first SYNCED target builds it
 * (IdentityOnionService.recordInitialAccessBaseline), so the HR-sync mover no longer skips them.
 */
import { MongoClient, ObjectId, type Db } from 'mongodb';
import mongoose, { type Connection, type Model } from 'mongoose';
import { closeTestDb, testDbUri } from '@testing/test-db';
import { createMockLoggerFactory } from '@testing';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { up, down } from '../../../migrations/20261129000000-access-baseline-backfill';
import { IdentityOnionService } from './identity-onion.service';
import { Identity, IdentitySchema, type IdentityDocument } from './schemas/identity.schema';
import type { ReconciliationConfigService } from './reconciliation-config.service';

const EARLIER = new Date('2026-10-01T10:00:00Z');

describe('Migration: a first access baseline for identities SYNCED in Entra ID (MongoDB)', () => {
  let client: MongoClient;
  let connection: Connection;
  let db: Db;

  beforeAll(async () => {
    const uri = testDbUri('access-baseline-backfill');
    client = await MongoClient.connect(uri);
    db = client.db();
    connection = await mongoose.createConnection(uri, { autoIndex: false }).asPromise();
  });

  afterAll(async () => {
    await client?.close();
    await connection?.close();
    await closeTestDb();
  });

  beforeEach(async () => {
    await db.collection('identities').deleteMany({});
    await db.collection('reconciliation_configs').deleteMany({});
  });

  const synced = (targetSystem = 'entra-id', status = 'SYNCED') => ({
    targetSystem,
    status,
    provisionedAt: EARLIER,
  });
  // No `status`: the schema default (PENDING) is what the API reads, and so must the migration
  const profile = {
    email: 'ada@corp.example',
    firstName: 'Ada',
    lastName: 'Lovelace',
    departmentName: 'Sales',
    jobTitle: 'Manager',
    location: 'Helsinki',
  };
  const hrSource = {
    sourceName: 'csv-hr',
    externalId: 'E-1',
    sourceRole: 'primary-hr',
    rawData: { departmentName: 'Sales', jobTitle: 'Manager' },
  };
  const identity = (key: string, extra: Record<string, unknown> = {}) => ({
    _id: new ObjectId(),
    key,
    tenantId: 'a',
    profile: {
      ...profile,
      email:
        key === 'bulk' || key === 'moved-after-bulk' ? profile.email : `ada.${key}@corp.example`,
    },
    sources: [hrSource, { sourceName: 'entra-id', externalId: `obj-${key}`, sourceRole: 'target' }],
    provisioning: [synced()],
    ...extra,
  });

  async function seed() {
    // Stored as typed: the API lower-cases and trims the tags it reads
    await db
      .collection('reconciliation_configs')
      .insertOne({ tenantId: 'a', hrSourceTags: [' CSV-HR'] });
    await db.collection('identities').insertMany([
      identity('bulk'),
      identity('twin'),
      identity('entra-named', { provisioning: [synced('ad'), synced('Entra')] }),
      identity('other-tenant', { tenantId: 'b' }),
      // Not to be touched: a baseline already, Entra ID not SYNCED, no Entra ID entry, deleted
      identity('has-baseline', {
        accessBaseline: {
          attributes: { departmentName: 'R&D' },
          recordedAt: EARLIER,
          recordedBy: 'mover',
        },
      }),
      identity('pending', { provisioning: [synced('entra-id', 'PENDING')] }),
      identity('deprovisioned', { provisioning: [synced('entra', 'DEPROVISIONED')] }),
      identity('ad-only', { provisioning: [synced('ad')] }),
      identity('no-entry', { provisioning: [] }),
      identity('deleted', { deletedAt: EARLIER }),
    ]);
  }

  const byKey = async () =>
    Object.fromEntries(
      (await db.collection('identities').find({}).toArray()).map((i) => [i.key as string, i]),
    );

  it('records the first baseline where Entra ID is SYNCED and none exists, once', async () => {
    await seed();

    await up(db);
    const first = await byKey();
    await up(db);
    const second = await byKey();

    const recorded = Object.keys(second).filter((k) => second[k].accessBaseline);
    expect(recorded.sort()).toEqual([
      'bulk',
      'entra-named',
      'has-baseline',
      'other-tenant',
      'twin',
    ]);
    expect(second['has-baseline'].accessBaseline).toEqual({
      attributes: { departmentName: 'R&D' },
      recordedAt: EARLIER,
      recordedBy: 'mover',
    });
    const baseline = second.bulk.accessBaseline;
    expect(baseline.recordedBy).toBe('provisioning');
    expect(baseline.recordedAt).toBeInstanceOf(Date);
    // A rerun leaves the baseline it recorded
    expect(baseline.recordedAt).toEqual(first.bulk.accessBaseline.recordedAt);
    expect(baseline.attributes).toMatchObject({
      departmentName: 'Sales',
      jobTitle: 'Manager',
      location: 'Helsinki',
      status: 'PENDING',
      contracts: [
        expect.objectContaining({ department: 'Sales', title: 'Manager', isPrimary: true }),
      ],
    });
    // Names and contact data no access policy reads stay out, as in every baseline
    expect(baseline.attributes).not.toHaveProperty('email');
    expect(baseline.attributes).not.toHaveProperty('firstName');
  });

  it('builds the baseline onboarding would record for the same identity', async () => {
    await seed();
    const model = connection.model(
      Identity.name,
      IdentitySchema,
    ) as unknown as Model<IdentityDocument>;
    const reconConfig = {
      getHrSourceTags: async () => ['csv-hr'],
    } as unknown as ReconciliationConfigService;
    const onion = new IdentityOnionService(
      model,
      reconConfig,
      createMockLoggerFactory().factory as never,
    );
    const twinId = String((await byKey()).twin._id);
    await db.collection('identities').updateOne({ key: 'twin' }, { $set: { key: 'twin-service' } });
    await withTenantContext('a', () => onion.recordInitialAccessBaseline(twinId));

    await up(db);

    const after = await byKey();
    expect(after.bulk.accessBaseline.attributes).toEqual(
      after['twin-service'].accessBaseline.attributes,
    );
  });

  /**
   * The case the backfill cannot get right (second review round): HR moved the person after bulk
   * provisioning applied their access, before the migration. The baseline is the profile now, so
   * the mover finds "access already matches" and never removes what the old department gave, and
   * reconciliation compares no group memberships. Each backfilled baseline is therefore marked
   * and its identity named in the output, so an operator can check that access.
   */
  it('marks each baseline it backfilled and names those identities, by id only', async () => {
    const LATER = new Date('2026-11-20T08:00:00Z');
    const moved = identity('moved-after-bulk', {
      // The profile is newer than the Entra ID provisioning entry (provisionedAt EARLIER)
      profile: { ...profile, departmentName: 'R&D' },
      sources: [
        { ...hrSource, lastSync: LATER, rawData: { departmentName: 'R&D' } },
        { sourceName: 'entra-id', externalId: 'obj-moved', sourceRole: 'target' },
      ],
    });
    const settled = identity('has-baseline', {
      accessBaseline: {
        attributes: { departmentName: 'R&D' },
        recordedAt: EARLIER,
        recordedBy: 'mover',
      },
    });
    await db.collection('identities').insertMany([moved, settled]);
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await up(db);
      const output = log.mock.calls.map((c) => c.join(' ')).join('\n');
      const after = await byKey();
      expect(after['moved-after-bulk'].accessBaseline.backfilledAt).toBeInstanceOf(Date);
      expect(after['moved-after-bulk'].accessBaseline.attributes.departmentName).toBe('R&D');
      expect(after['has-baseline'].accessBaseline).not.toHaveProperty('backfilledAt');
      expect(output).toContain(`tenant a: ${String(moved._id)}`);
      expect(output).not.toContain(String(settled._id));
      // Ids only: no name, email or department reaches the output
      expect(output).not.toMatch(/ada@corp\.example|Lovelace|R&D/);

      // A rerun names nobody again: the baseline is no longer missing
      log.mockClear();
      await up(db);
      expect(log.mock.calls.join('\n')).not.toContain(String(moved._id));
    } finally {
      log.mockRestore();
    }
  });

  it('down leaves the baselines: removing them would make the mover skip those people again', async () => {
    await seed();
    await up(db);

    await down();

    expect((await byKey()).bulk.accessBaseline).toBeDefined();
  });
});
