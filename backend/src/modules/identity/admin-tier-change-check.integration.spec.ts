/**
 * A linked admin identity is changed, and access is requested for it, only by someone whose roles
 * could create an admin account of its tier by hand (mayCreateAdminTier, admin-tier-roles.ts).
 * The tier is the identity's own adminTier, else the one its owner's linkedAdminAccounts entry
 * names; one whose tier cannot be told needs super-admin. Any other identity is unchanged.
 * In-memory MongoDB.
 */
import { ConflictException, ForbiddenException } from '@nestjs/common';
import mongoose, { Model } from 'mongoose';
import { tenantPlugin } from '@infrastructure/multi-tenancy/tenant.plugin';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { connectTestDb, clearTestDb, closeTestDb } from '@testing';
import type { AuditService } from '../audit/audit.service';
import { Identity, IdentitySchema, type IdentityDocument } from './schemas/identity.schema';
import {
  AdminTierChangeCheckService,
  type AdminTierRequester,
} from './admin-tier-change-check.service';

mongoose.plugin(tenantPlugin);

const A = 'tenant-a';
const OP = 'PATCH /api/v1/identity/:id';

const as = (...roles: string[]): AdminTierRequester => ({
  email: 'caller@a.example',
  sub: 'u-1',
  roles,
});

describe('AdminTierChangeCheckService (MongoDB)', () => {
  let identities: Model<IdentityDocument>;
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  let check: AdminTierChangeCheckService;

  beforeAll(async () => {
    await connectTestDb();
    identities = (mongoose.models[Identity.name] ??
      mongoose.model(Identity.name, IdentitySchema)) as unknown as Model<IdentityDocument>;
    check = new AdminTierChangeCheckService(identities, audit as unknown as AuditService);
  });

  afterEach(async () => {
    await clearTestDb();
    jest.clearAllMocks();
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
  const admin = (name: string, extra: Record<string, unknown> = {}) =>
    profile(name, { employmentType: 'ADMIN_ACCOUNT', sourceSystem: 'euroid-pam', ...extra });
  const entries = (personId: string, list: Array<{ identityId: string; adminTier?: string }>) =>
    withTenantContext(A, () =>
      identities.updateOne({ _id: personId }, { $set: { linkedAdminAccounts: list } }).exec(),
    );
  const run = (id: string, requester: AdminTierRequester, kind: 'change' | 'request' = 'change') =>
    withTenantContext(A, () => check.assertMayChange(id, requester, OP, kind));
  const refusal = async (
    id: string,
    requester: AdminTierRequester,
    kind: 'change' | 'request' = 'change',
  ) =>
    Promise.resolve(run(id, requester, kind)).then(
      () => undefined,
      (e: unknown) => e,
    );

  async function seed() {
    const ada = await create({ profile: profile('ada') });
    const adaT0 = await create({
      profile: admin('ada-t0'),
      parentIdentityId: ada,
      adminTier: 'TIER_0',
    });
    const adaT1 = await create({
      profile: admin('ada-t1'),
      parentIdentityId: ada,
      adminTier: 'TIER_1',
    });
    return { ada, adaT0, adaT1 };
  }

  it('leaves an ordinary identity to the route: an operator changes it as before', async () => {
    const { ada } = await seed();
    // An ADMIN_ACCOUNT of another source (a mirrored platform admin) that no entry names
    const platformAdmin = await create({
      profile: profile('root', { employmentType: 'ADMIN_ACCOUNT', sourceSystem: 'euroid' }),
    });

    await expect(run(ada, as('operator'))).resolves.toBeUndefined();
    await expect(run(platformAdmin, as('operator'))).resolves.toBeUndefined();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('refuses an operator on a TIER_0 admin identity: 403 naming the tier and the role, audited', async () => {
    const { adaT0 } = await seed();

    const error = await refusal(adaT0, as('operator', 'policy-admin'));

    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as Error).message).toBe(
      'Not changed: this identity is a TIER_0 admin account, and TIER_0 admin account creation ' +
        'requires the super-admin role. Only a user with that role may change it.',
    );
    expect(audit.log).toHaveBeenCalledTimes(1);
    const entry = audit.log.mock.calls[0][0];
    expect(entry).toEqual({
      action: 'ADMIN_ACCOUNT_CHANGE_REFUSED',
      severity: 'warning',
      actor: 'caller@a.example',
      resourceType: 'identity',
      resourceId: adaT0,
      resourceName: adaT0,
      description: expect.stringContaining(`admin identity ${adaT0}`),
      payload: {
        metadata: {
          identityId: adaT0,
          adminTier: 'TIER_0',
          requiredRoles: ['super-admin'],
          operation: OP,
        },
      },
      tenantId: A,
    });
    // No name or address of the admin identity or its owner
    expect(JSON.stringify(entry)).not.toMatch(/ada-t0|ada@|Test/);
  });

  it('lets a super-admin change any admin identity, and a policy-admin a TIER_1 one', async () => {
    const { adaT0, adaT1 } = await seed();

    await expect(run(adaT0, as('super-admin'))).resolves.toBeUndefined();
    await expect(run(adaT1, as('policy-admin'))).resolves.toBeUndefined();
    expect(await refusal(adaT1, as('operator'))).toBeInstanceOf(ForbiddenException);
    expect(await refusal(adaT1, as('connector-admin'))).toBeInstanceOf(ForbiddenException);
    expect(audit.log).toHaveBeenCalledTimes(2);
  });

  it('takes the tier from the entry that names an identity without a tier of its own', async () => {
    const { ada } = await seed();
    // Onboarding takes an identity an entry names as the person's admin account
    const entryOnly = await create({
      profile: profile('ada-t2', { employmentType: 'ADMIN_ACCOUNT' }),
    });
    await entries(ada, [{ identityId: entryOnly, adminTier: 'TIER_2' }]);

    await expect(run(entryOnly, as('connector-admin'))).resolves.toBeUndefined();
    const error = await refusal(entryOnly, as('operator'));
    expect((error as Error).message).toContain(
      'TIER_2 admin account creation requires the ' +
        'connector-admin, policy-admin or super-admin role',
    );
    expect(audit.log.mock.calls[0][0].payload.metadata.adminTier).toBe('TIER_2');
  });

  it("reads the tier from its owner's entry, never from another person's", async () => {
    const { ada } = await seed();
    const bob = await create({ profile: profile('bob') });
    const adaAdmin = await create({ profile: admin('ada-x'), parentIdentityId: ada });
    await entries(ada, [{ identityId: adaAdmin, adminTier: 'TIER_1' }]);
    await entries(bob, [{ identityId: adaAdmin, adminTier: 'TIER_2' }]);

    await expect(run(adaAdmin, as('policy-admin'))).resolves.toBeUndefined();
    expect(await refusal(adaAdmin, as('connector-admin'))).toBeInstanceOf(ForbiddenException);
  });

  it('asks super-admin for an admin identity whose tier cannot be told', async () => {
    const { ada } = await seed();
    const noTier = await create({ profile: admin('pam-x') });
    const entryNoTier = await create({
      profile: profile('ada-y', { employmentType: 'ADMIN_ACCOUNT' }),
    });
    await entries(ada, [{ identityId: entryNoTier }]);

    for (const id of [noTier, entryNoTier]) {
      const error = await refusal(id, as('policy-admin', 'connector-admin'));
      expect((error as Error).message).toBe(
        'Not changed: this identity is an admin account whose tier is not recorded, and only ' +
          'the super-admin role may change it.',
      );
      await expect(run(id, as('super-admin'))).resolves.toBeUndefined();
    }
    expect(audit.log.mock.calls.map((c) => c[0].payload.metadata)).toEqual([
      { identityId: noTier, requiredRoles: ['super-admin'], operation: OP },
      { identityId: entryNoTier, requiredRoles: ['super-admin'], operation: OP },
    ]);
  });

  it('words and audits a refused access request as such', async () => {
    const { adaT1 } = await seed();

    const error = await refusal(adaT1, as('operator'), 'request');

    expect((error as Error).message).toBe(
      'Access request not created: the identity is a TIER_1 admin account, and TIER_1 admin ' +
        'account creation requires the policy-admin or super-admin role. Only a user with that ' +
        'role may request access for it.',
    );
    expect(audit.log.mock.calls[0][0].action).toBe('ADMIN_ACCOUNT_REQUEST_REFUSED');
  });

  const DECIDE = 'POST /access-reviews/items/:itemId/decide';
  const decide = (
    id: string | undefined,
    tier: string | undefined,
    requester: AdminTierRequester,
    tenantId = A,
  ) =>
    Promise.resolve(
      withTenantContext(tenantId, () => check.assertMayDecideReview(id, tier, requester, DECIDE)),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );

  it('words a refused review decision as such and audits it as a refused change', async () => {
    const { adaT1 } = await seed();

    const error = await decide(adaT1, 'TIER_1', as('operator'));

    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as Error).message).toBe(
      'Not decided: this item reviews a TIER_1 admin account, and TIER_1 admin account creation ' +
        'requires the policy-admin or super-admin role. Only a user with that role may decide it.',
    );
    const entry = audit.log.mock.calls[0][0];
    expect(entry.action).toBe('ADMIN_ACCOUNT_CHANGE_REFUSED');
    expect(entry.description).toMatch(
      new RegExp(`^Review decision on admin identity ${adaT1} refused`),
    );
    expect(entry.payload.metadata).toEqual({
      identityId: adaT1,
      adminTier: 'TIER_1',
      requiredRoles: ['policy-admin', 'super-admin'],
      operation: DECIDE,
    });
    // A role of the tier decides it
    await expect(decide(adaT1, 'TIER_1', as('policy-admin'))).resolves.toBeUndefined();
  });

  it('a review decision on an identity of another tenant is the 409 of a gone admin account', async () => {
    const { adaT1 } = await seed();

    const error = await decide(adaT1, 'TIER_1', as('super-admin'), 'tenant-b');

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as Error).message).toBe(
      'Not decided: the admin account this item reviews no longer exists or is no longer a ' +
        'linked admin account. The item stays undecided.',
    );
  });

  it('leaves an id that is no ObjectId, or names no identity, to the route (400, 404)', async () => {
    await expect(run('not-an-id', as('viewer'))).resolves.toBeUndefined();
    await expect(run('64b7f0c2a1b2c3d4e5f60718', as('viewer'))).resolves.toBeUndefined();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('refuses non-ObjectId email and sources.externalId targeting a tenant admin identity (P4-01)', async () => {
    const { ada, adaT0, adaT1 } = await seed();
    const conflictAdmin = await create({
      profile: admin('conflict-t0', { email: 'OtherCase@a.example' }),
      parentIdentityId: ada,
      adminTier: 'TIER_0',
      metadata: {
        requiresReview: true,
        conflictDetails: { matchedBy: 'email', matchedValue: 'Conflict.Alias@a.example' },
      },
    });
    await withTenantContext(A, async () =>
      identities
        .updateOne(
          { _id: adaT1 },
          {
            $set: {
              sources: [{ sourceName: 'ad', externalId: 'ext-admin-t1', lastSync: new Date() }],
            },
          },
        )
        .exec(),
    );
    const untiered = await create({
      profile: admin('untiered-ext'),
      parentIdentityId: ada,
      sources: [{ sourceName: 'entra-id', externalId: 'ext-untiered', lastSync: new Date() }],
    });

    const byUpperEmail = await refusal('ADA-T0@A.EXAMPLE', as('operator'));
    expect(byUpperEmail).toBeInstanceOf(ForbiddenException);
    expect(audit.log).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'ADMIN_ACCOUNT_CHANGE_REFUSED',
        resourceId: adaT0,
        payload: { metadata: expect.objectContaining({ identityId: adaT0, adminTier: 'TIER_0' }) },
      }),
    );

    const byConflictEmail = await refusal('conflict.alias@a.example', as('operator'));
    expect(byConflictEmail).toBeInstanceOf(ForbiddenException);
    expect(audit.log).toHaveBeenLastCalledWith(
      expect.objectContaining({ resourceId: conflictAdmin }),
    );

    const bySourceId = await refusal('ext-admin-t1', as('operator'));
    expect(bySourceId).toBeInstanceOf(ForbiddenException);
    expect(audit.log).toHaveBeenLastCalledWith(
      expect.objectContaining({
        resourceId: adaT1,
        payload: { metadata: expect.objectContaining({ identityId: adaT1, adminTier: 'TIER_1' }) },
      }),
    );

    const byUntieredSource = await refusal('ext-untiered', as('policy-admin'));
    expect(byUntieredSource).toBeInstanceOf(ForbiddenException);
    expect(audit.log).toHaveBeenLastCalledWith(expect.objectContaining({ resourceId: untiered }));

    // Soft-deleted admin identity is not resolved
    const deletedAdmin = await create({
      profile: admin('deleted-admin'),
      parentIdentityId: ada,
      adminTier: 'TIER_0',
      deletedAt: new Date(),
      sources: [{ sourceName: 'ad', externalId: 'ext-deleted-admin', lastSync: new Date() }],
    });
    expect(deletedAdmin).toBeDefined();
    await expect(run('deleted-admin@a.example', as('operator'))).resolves.toBeUndefined();
    await expect(run('ext-deleted-admin', as('operator'))).resolves.toBeUndefined();

    // Cross-tenant isolation: tenant-b cannot match tenant-a admin by email or externalId
    await expect(
      withTenantContext('tenant-b', () =>
        check.assertMayChange('ada-t0@a.example', as('operator'), OP),
      ),
    ).resolves.toBeUndefined();
    await expect(
      withTenantContext('tenant-b', () =>
        check.assertMayChange('ext-admin-t1', as('operator'), OP),
      ),
    ).resolves.toBeUndefined();
  });

  // Review finding 5: a conflict's Merge merges the incoming identity away, so the route checks it
  it("names the incoming identity of an identity's open conflict, in the tenant only", async () => {
    const incoming = await create({ profile: admin('incoming') });
    const kept = await create({
      profile: profile('kept'),
      metadata: { requiresReview: true, conflictDetails: { incomingIdentityId: incoming } },
    });
    const plain = await create({ profile: profile('plain') });
    const held = await create({
      profile: profile('held'),
      metadata: { requiresReview: true, conflictDetails: { incomingSource: { sourceName: 'x' } } },
    });

    const of = (id: string, tenant = A) =>
      withTenantContext(tenant, () => check.conflictIncomingOf(id));
    expect(await of(kept)).toBe(incoming);
    expect(await of(plain)).toBeUndefined();
    expect(await of(held)).toBeUndefined();
    expect(await of(kept, 'tenant-b')).toBeUndefined();
    expect(await of('not-an-id')).toBeUndefined();
  });
});
