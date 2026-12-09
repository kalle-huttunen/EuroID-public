/**
 * Whose linked admin identity is whose (in-memory MongoDB): an admin identity is a person's when
 * its own parentIdentityId names the person, or when it has none and an entry of the person's
 * linkedAdminAccounts names it. One whose parentIdentityId names someone else is never the
 * person's, whatever the person's entry says, in every answer of the shared read: offboarding
 * (findLiveLinkedAdmins), the offboard impact (findLiveLinkedAdminAccounts), the mover's plan
 * (findLiveLinkedAdminIdentities) and the HR mover batch list (liveLinkedAdminTiersOf).
 */
import mongoose, { Model } from 'mongoose';
import { tenantPlugin } from '@infrastructure/multi-tenancy/tenant.plugin';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { connectTestDb, clearTestDb, closeTestDb } from '@testing';
import { Identity, IdentitySchema, type IdentityDocument } from './schemas/identity.schema';
import type { Db } from 'mongodb';
import {
  findLinkedAdminOwner,
  linkedAdminParentId,
  findLiveLinkedAdminAccounts,
  findLiveLinkedAdminIdentities,
  findLiveLinkedAdmins,
  isLinkedAdminIdentityById,
  isNamedAsLinkedAdmin,
  LINKED_ADMIN_ENTRY_INDEX,
  LINKED_ADMIN_ENTRY_INDEX_KEY,
  LINKED_ADMIN_ENTRY_INDEX_OPTIONS,
  liveLinkedAdminTiersOf,
  readLiveLinkedAdmins,
} from './linked-admin-identities';
import { up } from '../../../migrations/20261201000001-identity-linked-admin-entry-index';

mongoose.plugin(tenantPlugin);

const A = 'tenant-a';

describe('linked-admin-identities: an identity whose parent is someone else (MongoDB)', () => {
  let identities: Model<IdentityDocument>;

  beforeAll(async () => {
    await connectTestDb();
    identities = (mongoose.models[Identity.name] ??
      mongoose.model(Identity.name, IdentitySchema)) as unknown as Model<IdentityDocument>;
    await identities.syncIndexes();
  });

  afterEach(async () => {
    await clearTestDb();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  const create = (doc: Record<string, unknown>) =>
    withTenantContext(A, async () =>
      String((await identities.create({ tenantId: A, sources: [], ...doc }))._id),
    );
  const profile = (name: string, extra: Record<string, unknown> = {}) => ({
    firstName: name,
    lastName: 'Test',
    email: `${name}@a.example`,
    ...extra,
  });
  const admin = (name: string) => profile(name, { employmentType: 'ADMIN_ACCOUNT' });
  const entries = (personId: string, list: Array<{ identityId: string; adminTier: string }>) =>
    withTenantContext(A, () =>
      identities.updateOne({ _id: personId }, { $set: { linkedAdminAccounts: list } }).exec(),
    );

  /**
   * Ada's entries name her own TIER_1 admin identity and Bob's TIER_0 one (a broken link); Bob's
   * points at Bob. Ada also has an entry-only TIER_2 admin identity without a parent.
   */
  async function seed() {
    const ada = await create({ profile: profile('ada') });
    const bob = await create({ profile: profile('bob') });
    const adaT1 = await create({
      profile: admin('ada-t1'),
      parentIdentityId: ada,
      adminTier: 'TIER_1',
    });
    const adaT2 = await create({ profile: admin('ada-t2') });
    const bobT0 = await create({
      profile: admin('bob-t0'),
      parentIdentityId: bob,
      adminTier: 'TIER_0',
    });
    await entries(ada, [
      { identityId: adaT1, adminTier: 'TIER_1' },
      { identityId: bobT0, adminTier: 'TIER_0' },
      { identityId: adaT2, adminTier: 'TIER_2' },
    ]);
    await entries(bob, [{ identityId: bobT0, adminTier: 'TIER_0' }]);
    return { ada, bob, adaT1, adaT2, bobT0 };
  }

  it("leaves another person's admin identity out of the person's offboarding, impact and move", async () => {
    const { ada, adaT1, adaT2 } = await seed();

    const offboarded = await findLiveLinkedAdmins(identities, ada, A);
    const impact = await findLiveLinkedAdminAccounts(identities, ada, A);
    const moved = await findLiveLinkedAdminIdentities(identities, ada, A);

    expect(offboarded.map((a) => a.identityId)).toEqual([adaT1, adaT2]);
    expect(impact).toEqual([
      { identityId: adaT1, adminTier: 'TIER_1' },
      { identityId: adaT2, adminTier: 'TIER_2' },
    ]);
    expect(moved.map((a) => [a.identityId, a.adminTier])).toEqual([
      [adaT1, 'TIER_1'],
      [adaT2, 'TIER_2'],
    ]);
  });

  it('names the broken link: the entry, the identity it names and that identity’s own parent', async () => {
    const { ada, bob, bobT0 } = await seed();

    const { foreign } = await readLiveLinkedAdmins(identities, ada, A);

    expect(foreign).toEqual([{ identityId: bobT0, parentIdentityId: bob }]);
  });

  it('keeps the admin identity with the person its parentIdentityId names', async () => {
    const { bob, bobT0 } = await seed();

    expect((await findLiveLinkedAdmins(identities, bob, A)).map((a) => a.identityId)).toEqual([
      bobT0,
    ]);
    expect((await readLiveLinkedAdmins(identities, bob, A)).foreign).toEqual([]);
  });

  it('names the tier for its parent only in the HR mover batch list', async () => {
    const { ada, bob } = await seed();

    const tiers = await liveLinkedAdminTiersOf(identities, [ada, bob], A);
    const adaOnly = await liveLinkedAdminTiersOf(identities, [ada], A);

    expect(tiers.get(ada)).toEqual(['TIER_1', 'TIER_2']);
    expect(tiers.get(bob)).toEqual(['TIER_0']);
    expect(adaOnly.get(ada)).toEqual(['TIER_1', 'TIER_2']);
  });

  it('marks a linked admin identity without adminTier on itself or its entry as UNTIERED', async () => {
    const ada = await create({ profile: profile('ada') });
    const untieredParent = await create({
      profile: admin('ada-untiered'),
      parentIdentityId: ada,
    });
    const bob = await create({ profile: profile('bob') });
    const untieredEntry = await create({ profile: admin('bob-untiered') });
    await withTenantContext(A, () =>
      identities
        .updateOne({ _id: bob }, { $set: { linkedAdminAccounts: [{ identityId: untieredEntry }] } })
        .exec(),
    );

    const tiers = await liveLinkedAdminTiersOf(identities, [ada, bob], A);

    expect(tiers.get(ada)).toEqual(['UNTIERED']);
    expect(tiers.get(bob)).toEqual(['UNTIERED']);
    expect(
      (await findLiveLinkedAdminAccounts(identities, ada, A)).map((a) => a.identityId),
    ).toEqual([untieredParent]);
  });
});

/**
 * Review finding 5 (2026-12-01): SCIM refuses a write to an identity some person's
 * linkedAdminAccounts entry names. That is one query per write, in the tenant, on the index
 * { tenantId, linkedAdminAccounts.identityId } (partial: documents with an entry), which the
 * schema declares and migration 20261201000001 builds on existing databases.
 */
describe('isNamedAsLinkedAdmin (MongoDB)', () => {
  let identities: Model<IdentityDocument>;

  beforeAll(async () => {
    await connectTestDb();
    identities = (mongoose.models[Identity.name] ??
      mongoose.model(Identity.name, IdentitySchema)) as unknown as Model<IdentityDocument>;
  });

  afterEach(async () => {
    await clearTestDb();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  const create = (tenantId: string, doc: Record<string, unknown>) =>
    withTenantContext(tenantId, async () =>
      String((await identities.create({ tenantId, sources: [], ...doc }))._id),
    );

  it("answers whether a person's entry in the tenant names the identity, on the index", async () => {
    const db = identities.db.db as unknown as Db;
    // Twice: safe to rerun, and the schema's own definition (Mongoose may build it at start)
    await up(db);
    await up(db);
    const declared = IdentitySchema.indexes().find(
      ([, options]) => options?.name === LINKED_ADMIN_ENTRY_INDEX,
    );
    expect(declared).toEqual([LINKED_ADMIN_ENTRY_INDEX_KEY, LINKED_ADMIN_ENTRY_INDEX_OPTIONS]);
    const built = (await identities.collection.indexes()).find(
      (i) => i.name === LINKED_ADMIN_ENTRY_INDEX,
    );
    expect(built?.key).toEqual(LINKED_ADMIN_ENTRY_INDEX_KEY);
    expect(built?.partialFilterExpression).toEqual(
      LINKED_ADMIN_ENTRY_INDEX_OPTIONS.partialFilterExpression,
    );

    const named = await create(A, {
      profile: { firstName: 'Adm', lastName: 'Ada', email: 'adm@a.example' },
    });
    const other = await create(A, {
      profile: { firstName: 'Bob', lastName: 'B', email: 'bob@a.example' },
    });
    await create(A, {
      profile: { firstName: 'Ada', lastName: 'A', email: 'ada@a.example' },
      linkedAdminAccounts: [{ identityId: named, adminTier: 'TIER_0', status: 'PENDING' }],
    });
    // Another tenant's entry naming `other` does not count here
    await create('tenant-b', {
      profile: { firstName: 'Cy', lastName: 'C', email: 'cy@b.example' },
      linkedAdminAccounts: [{ identityId: other, adminTier: 'TIER_0', status: 'PENDING' }],
    });

    await withTenantContext(A, async () => {
      expect(await isNamedAsLinkedAdmin(identities, named, A)).toBe(true);
      expect(await isNamedAsLinkedAdmin(identities, other, A)).toBe(false);
    });

    const plan = (await identities.collection
      .find({ tenantId: A, 'linkedAdminAccounts.identityId': named })
      .limit(1)
      .explain('queryPlanner')) as unknown as { queryPlanner: { winningPlan: unknown } };
    expect(JSON.stringify(plan.queryPlanner.winningPlan)).toContain(LINKED_ADMIN_ENTRY_INDEX);
  });
});

/**
 * Reconciliation leaves a linked admin identity's target accounts to privileged access. Its page
 * of identities carries the profile only, so it asks by id for what the profile does not show:
 * a parentIdentityId, or a person's entry that names the identity.
 */
describe('isLinkedAdminIdentityById (MongoDB)', () => {
  let identities: Model<IdentityDocument>;

  beforeAll(async () => {
    await connectTestDb();
    identities = (mongoose.models[Identity.name] ??
      mongoose.model(Identity.name, IdentitySchema)) as unknown as Model<IdentityDocument>;
  });

  afterEach(async () => {
    await clearTestDb();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  const create = (tenantId: string, doc: Record<string, unknown>) =>
    withTenantContext(tenantId, async () =>
      String((await identities.create({ tenantId, sources: [], ...doc }))._id),
    );
  const person = (name: string) => ({
    firstName: name,
    lastName: 'L',
    email: `${name}@a.example`,
  });

  it('answers by the parent link, the PAM profile or an entry, in the tenant only', async () => {
    const ada = await create(A, { profile: person('ada') });
    const byParent = await create(A, { profile: person('adm-parent'), parentIdentityId: ada });
    const byProfile = await create(A, {
      profile: {
        ...person('adm-profile'),
        employmentType: 'ADMIN_ACCOUNT',
        sourceSystem: 'euroid-pam',
      },
    });
    const byEntry = await create(A, { profile: person('adm-entry') });
    // An ADMIN_ACCOUNT of another source (a mirrored platform admin) is not one
    const platformAdmin = await create(A, {
      profile: { ...person('platform'), employmentType: 'ADMIN_ACCOUNT', sourceSystem: 'euroid' },
    });
    await create(A, {
      profile: person('bob'),
      linkedAdminAccounts: [{ identityId: byEntry, adminTier: 'TIER_1', status: 'PENDING' }],
    });
    // Another tenant's entry naming ada does not make her one here
    await create('tenant-b', {
      profile: person('cy'),
      linkedAdminAccounts: [{ identityId: ada, adminTier: 'TIER_0', status: 'PENDING' }],
    });

    await withTenantContext(A, async () => {
      const ask = (id: string) => isLinkedAdminIdentityById(identities, id, A);
      expect(await ask(byParent)).toBe(true);
      expect(await ask(byProfile)).toBe(true);
      expect(await ask(byEntry)).toBe(true);
      expect(await ask(ada)).toBe(false);
      expect(await ask(platformAdmin)).toBe(false);
      expect(await ask('not-an-object-id')).toBe(false);
    });
    // The parent-linked identity is not one of tenant-b's
    await withTenantContext('tenant-b', async () => {
      expect(await isLinkedAdminIdentityById(identities, byParent, 'tenant-b')).toBe(false);
    });
  });

  it("findLinkedAdminOwner answers the person by the parent link, else by the one entry that names it, and no owner for a deleted parent, two naming people or another tenant's entry", async () => {
    const ada = await create(A, { profile: person('ada') });
    const byParent = await create(A, { profile: person('adm-parent'), parentIdentityId: ada });
    const byEntry = await create(A, { profile: person('adm-entry') });
    await create(A, {
      profile: person('bob'),
      linkedAdminAccounts: [{ identityId: byEntry, adminTier: 'TIER_1', status: 'PENDING' }],
    });
    const gone = await create(A, { profile: person('gone'), deletedAt: new Date() });
    const orphan = await create(A, { profile: person('adm-orphan'), parentIdentityId: gone });
    const twice = await create(A, { profile: person('adm-twice') });
    for (const name of ['cy', 'dee']) {
      await create(A, {
        profile: person(name),
        linkedAdminAccounts: [{ identityId: twice, adminTier: 'TIER_1', status: 'PENDING' }],
      });
    }
    const foreignNamed = await create(A, { profile: person('adm-foreign') });
    await create('tenant-b', {
      profile: person('eve'),
      linkedAdminAccounts: [{ identityId: foreignNamed, adminTier: 'TIER_0', status: 'PENDING' }],
    });

    await withTenantContext(A, async () => {
      const ask = (id: string) => findLinkedAdminOwner(identities, id, A);
      expect(await ask(byParent)).toEqual({ linked: true, ownerId: ada });
      const bob = await identities.findOne({ 'profile.email': 'bob@a.example' }).lean();
      expect(await ask(byEntry)).toEqual({ linked: true, ownerId: String(bob?._id) });
      expect(await ask(orphan)).toEqual({ linked: true });
      expect(await ask(twice)).toEqual({ linked: true });
      expect(await ask(foreignNamed)).toEqual({ linked: false });
      expect(await ask(ada)).toEqual({ linked: false });
    });
  });

  it('linkedAdminParentId takes the one entry that names an admin account only, never an ordinary identity', async () => {
    const ada = await create(A, { profile: person('ada') });
    const admin = await create(A, {
      profile: {
        ...person('adm-ada'),
        employmentType: 'ADMIN_ACCOUNT',
        sourceSystem: 'euroid-pam',
      },
    });
    const ordinary = await create(A, {
      profile: { ...person('olli'), employmentType: 'FULL_TIME' },
    });
    await withTenantContext(A, () =>
      identities
        .updateOne(
          { _id: ada },
          {
            $set: {
              linkedAdminAccounts: [admin, ordinary].map((identityId) => ({
                identityId,
                adminTier: 'TIER_1',
                status: 'PENDING',
              })),
            },
          },
        )
        .exec(),
    );

    await withTenantContext(A, async () => {
      const load = (id: string) => identities.findById(id).lean().exec();
      expect(await linkedAdminParentId(identities, (await load(admin))!, A)).toBe(ada);
      expect(await linkedAdminParentId(identities, (await load(ordinary))!, A)).toBeUndefined();
      // Without its profile read, the entry is not taken either
      expect(await linkedAdminParentId(identities, { _id: admin }, A)).toBeUndefined();
    });
  });
});
