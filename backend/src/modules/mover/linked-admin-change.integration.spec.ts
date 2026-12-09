/**
 * LinkedAdminChangeService.plan on in-memory MongoDB with the real policy engine (PAM split,
 * access review exclusions): what a move removes from a person's linked admin accounts and what
 * the new profile justifies that a mover run does not grant. The catalog redirects the admin
 * groups and the admin role of the test policies to a tier, as EntitlementCatalogService does
 * for entitlements marked requiresAdminAccount.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import mongoose, { Model } from 'mongoose';
import { tenantPlugin } from '@infrastructure/multi-tenancy/tenant.plugin';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { LoggerFactoryService } from '@infrastructure/observability/contextual-logger.service';
import { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import { authConfig } from '@infrastructure/config/auth.config';
import { IDENTITY_QUERY_PORT } from '@shared/interfaces/identity-query.port';
import { POLICY_DECISION_PORT } from '@shared/interfaces/policy-decision.port';
import { ROLE_BUNDLE_RESOLVER_PORT } from '@shared/interfaces/role-bundle-resolver.port';
import type { StandardUserDto } from '@shared/dtos/standard-user.dto';
import type { MoverLinkedAdminTier } from '@shared/types/mover';
import {
  clearTestDb,
  closeTestDb,
  connectTestDb,
  createMockEventEmitter,
  createMockLoggerFactory,
  TEST_TENANT_ID,
} from '@testing';
import { createMockPolicy } from '@testing/mock-factories';
import { Identity, IdentityDocument, IdentitySchema } from '../identity/schemas/identity.schema';
import { IdentityQueryService } from '../identity/identity-query.service';
import { PolicyEngineService } from '../policy/policy-engine.service';
import { PamFilterService } from '../policy/pam-filter.service';
import { PolicyService } from '../policy/policy.service';
import { SodService } from '../policy/sod.service';
import { ReviewExclusionService } from '../policy/review-exclusion.service';
import { ReviewExclusion, ReviewExclusionSchema } from '../policy/schemas/review-exclusion.schema';
import { EntitlementCatalogService } from '../entitlement-catalog/entitlement-catalog.service';
import {
  AccessRequest,
  AccessRequestSchema,
  type AccessRequestDocument,
} from '../access-requests/schemas/access-request.schema';
import {
  EntitlementCatalog,
  EntitlementCatalogSchema,
} from '../entitlement-catalog/schemas/entitlement-catalog.schema';
import { LinkedAdminChangeService } from './linked-admin-change.service';

mongoose.plugin(tenantPlugin);

const GLOBAL_ADMIN = '62e90394-69f5-4237-9190-012177145e10';

/** The catalog's admin redirect: entitlement id -> tier. */
const ADMIN_TIERS: Record<string, string> = {
  'Finance Admins': 'TIER_1',
  'Payables Admins': 'TIER_1',
  'Legal Admins': 'TIER_1',
  [GLOBAL_ADMIN]: 'TIER_0',
};

const departmentPolicy = (department: string, actions: Array<Record<string, unknown>>) =>
  createMockPolicy({
    name: `${department} access`,
    conditionGroups: [
      {
        id: 'g1',
        join: 'AND',
        conditions: [{ id: 'c1', field: 'department', operator: 'equals', value: department }],
      },
    ],
    actions: actions as never,
  });
const group = (id: string, target: string, groupName: string) => ({
  id,
  type: 'assign_group',
  target,
  params: { groupName },
});

const POLICIES = [
  departmentPolicy('Finance', [
    group('f1', 'entra-id', 'Finance-group'),
    group('f2', 'entra-id', 'Finance Admins'),
    group('f3', 'ad', 'Payables Admins'),
  ]),
  departmentPolicy('Engineering', [
    group('e1', 'entra-id', 'Engineering-group'),
    {
      id: 'e2',
      type: 'assign_role',
      target: 'entra-id',
      params: { roleName: 'Global Administrator', roleTemplateId: GLOBAL_ADMIN },
    },
  ]),
  departmentPolicy('Legal', [group('l1', 'ad', 'Legal Admins')]),
  departmentPolicy('Sales', [group('s1', 'entra-id', 'Sales-group')]),
  // The same admin access as Finance, another own group
  departmentPolicy('Treasury', [
    group('t1', 'entra-id', 'Treasury-group'),
    group('t2', 'entra-id', 'Finance Admins'),
    group('t3', 'ad', 'Payables Admins'),
  ]),
];

const removal = (target: string, targetId: string, sourcePolicy: string, type = 'group') => ({
  type,
  action: 'remove',
  target,
  targetId,
  sourcePolicy,
});
const addition = (target: string, targetId: string, sourcePolicy: string, type = 'group') => ({
  type,
  action: 'add',
  target,
  targetId,
  sourcePolicy,
});

describe('LinkedAdminChangeService.plan (MongoDB, real policy engine)', () => {
  let moduleRef: TestingModule;
  let identities: Model<IdentityDocument>;
  let requests: Model<AccessRequestDocument>;
  let exclusions: ReviewExclusionService;
  let engine: PolicyEngineService;
  let planner: LinkedAdminChangeService;

  const asTenant = <T>(fn: () => Promise<T>, tenantId = TEST_TENANT_ID) =>
    withTenantContext(tenantId, fn);

  beforeAll(async () => {
    await connectTestDb();
    identities = mongoose.model(
      Identity.name,
      IdentitySchema,
    ) as unknown as Model<IdentityDocument>;
    requests = mongoose.model(
      AccessRequest.name,
      AccessRequestSchema,
    ) as unknown as Model<AccessRequestDocument>;
    const exclusionModel = mongoose.model(ReviewExclusion.name, ReviewExclusionSchema);
    await exclusionModel.init();
    moduleRef = await Test.createTestingModule({
      providers: [
        PolicyEngineService,
        PamFilterService,
        ReviewExclusionService,
        IdentityQueryService,
        LinkedAdminChangeService,
        { provide: POLICY_DECISION_PORT, useExisting: PolicyEngineService },
        { provide: getModelToken(Identity.name), useValue: identities },
        { provide: getModelToken(AccessRequest.name), useValue: requests },
        {
          provide: getModelToken(EntitlementCatalog.name),
          useValue: mongoose.model(EntitlementCatalog.name, EntitlementCatalogSchema),
        },
        { provide: getModelToken(ReviewExclusion.name), useValue: exclusionModel },
        { provide: IDENTITY_QUERY_PORT, useExisting: IdentityQueryService },
        { provide: PolicyService, useValue: { findActive: async () => POLICIES } },
        { provide: SodService, useValue: { validate: async () => [] } },
        {
          provide: ROLE_BUNDLE_RESOLVER_PORT,
          useValue: { resolveWithInheritance: async () => [] },
        },
        {
          provide: EntitlementCatalogService,
          useValue: {
            findForAdminRedirect: async (_tenantId: string, _system: string, id: string) =>
              ADMIN_TIERS[id] ? { requiresAdminAccount: true, adminTier: ADMIN_TIERS[id] } : null,
          },
        },
        { provide: authConfig.KEY, useValue: { DEFAULT_TENANT_ID: TEST_TENANT_ID } },
        { provide: LoggerFactoryService, useValue: createMockLoggerFactory().factory },
        { provide: DomainEventEmitterService, useValue: createMockEventEmitter() },
      ],
    }).compile();
    exclusions = moduleRef.get(ReviewExclusionService);
    engine = moduleRef.get(PolicyEngineService);
    planner = moduleRef.get(LinkedAdminChangeService);
  }, 60_000);

  afterEach(async () => {
    await clearTestDb();
  });

  afterAll(async () => {
    await moduleRef?.close();
    await closeTestDb();
  });

  let seq = 0;

  /** The person, in `department` now. */
  async function person(department: string): Promise<IdentityDocument> {
    return asTenant(() =>
      identities.create({
        tenantId: TEST_TENANT_ID,
        profile: {
          firstName: 'Ada',
          lastName: 'Lovelace',
          email: `ada${++seq}@acme.test`,
          status: 'ACTIVE',
          departmentName: department,
        },
        provisioning: [{ targetSystem: 'entra-id', status: 'SYNCED' }],
      }),
    );
  }

  /** A linked admin identity of the person, provisioned to `systems`. */
  async function adminOf(
    parentIdentityId: string,
    adminTier: string,
    systems: string[],
    extra: Record<string, unknown> = {},
    tenantId = TEST_TENANT_ID,
  ): Promise<string> {
    const doc = await asTenant(
      () =>
        identities.create({
          tenantId,
          profile: {
            firstName: 'Ada',
            lastName: 'Lovelace',
            email: `adm-ada${++seq}@acme.test`,
            status: 'PENDING',
            employmentType: 'ADMIN_ACCOUNT',
            sourceSystem: 'euroid-pam',
          },
          parentIdentityId,
          adminTier,
          provisioning: systems.map((targetSystem) => ({ targetSystem, status: 'SYNCED' })),
          ...extra,
        }),
      tenantId,
    );
    return String(doc._id);
  }

  /** The policy profile as the mover builds it: the identity's profile, no identity id. */
  const profileOf = (identity: IdentityDocument, department: string) =>
    ({
      ...identity.toObject().profile,
      departmentName: department,
    }) as unknown as StandardUserDto;

  const plan = (identity: IdentityDocument, from: string, to: string, baselineAt?: Date) =>
    asTenant(() =>
      planner.plan({
        identity,
        now: profileOf(identity, to),
        before: profileOf(identity, from),
        ...(baselineAt ? { baselineAt } : {}),
        tenantId: TEST_TENANT_ID,
      }),
    );

  it("a move out of the department whose policy grants an admin group plans its removal from that tier's admin account, and nothing else", async () => {
    const ada = await person('Sales');
    const adminId = await adminOf(String(ada._id), 'TIER_1', ['entra-id', 'ad']);

    const result = await plan(ada, 'Finance', 'Sales');

    expect(result.tiers).toEqual([
      {
        adminTier: 'TIER_1',
        adminIdentityId: adminId,
        provisionedSystems: ['entra-id', 'ad'],
        toRemove: [
          removal('entra-id', 'Finance Admins', 'Finance access'),
          removal('ad', 'Payables Admins', 'Finance access'),
        ],
        notGranted: [],
        justified: 0,
      },
    ]);
  });

  it("plans no removal of anything the previous profile's policies did not grant", async () => {
    const ada = await person('Engineering');
    await adminOf(String(ada._id), 'TIER_1', ['entra-id', 'ad']);
    await adminOf(String(ada._id), 'TIER_0', ['entra-id']);

    const result = await plan(ada, 'Finance', 'Engineering');

    const previous = await asTenant(() =>
      engine.evaluateIntentWithoutSod(profileOf(ada, 'Finance'), TEST_TENANT_ID),
    );
    const current = await asTenant(() =>
      engine.evaluateIntentWithoutSod(profileOf(ada, 'Engineering'), TEST_TENANT_ID),
    );
    const key = (o: { type: string; target: string; targetId: string }) =>
      `${o.type}|${o.target}|${o.targetId}`;
    const expected = previous.adminOperations
      .filter((p) => !current.adminOperations.some((c) => key(c) === key(p)))
      .map(key)
      .sort();
    expect(
      result.tiers
        .flatMap((t) => t.toRemove)
        .map(key)
        .sort(),
    ).toEqual(expected);
    // Legal Admins exists as a policy grant, but neither side's: never a removal
    expect(result.tiers.flatMap((t) => t.toRemove).map((o) => o.targetId)).not.toContain(
      'Legal Admins',
    );
    // The person's own account's entitlements are not the planner's
    expect(result.tiers.flatMap((t) => t.toRemove).map((o) => o.targetId)).not.toContain(
      'Finance-group',
    );
  });

  it('lists what the new profile justifies as not granted, without an admin identity when the person has none of that tier', async () => {
    const ada = await person('Engineering');

    const result = await plan(ada, 'Sales', 'Engineering');

    expect(result.tiers).toEqual([
      {
        adminTier: 'TIER_0',
        provisionedSystems: [],
        toRemove: [],
        notGranted: [addition('entra-id', GLOBAL_ADMIN, 'Engineering access', 'role')],
        justified: 1,
      },
    ]);
  });

  it("a tier change plans the removal on the old tier's account and lists the new tier as not granted", async () => {
    const ada = await person('Engineering');
    const tier1 = await adminOf(String(ada._id), 'TIER_1', ['entra-id', 'ad']);

    const result = await plan(ada, 'Finance', 'Engineering');

    const byTier = (t: string) => result.tiers.find((x) => x.adminTier === t);
    expect(result.tiers.map((t) => t.adminTier)).toEqual(['TIER_0', 'TIER_1']);
    expect(byTier('TIER_0')).toMatchObject({
      toRemove: [],
      notGranted: [addition('entra-id', GLOBAL_ADMIN, 'Engineering access', 'role')],
    });
    expect(byTier('TIER_0')?.adminIdentityId).toBeUndefined();
    expect(byTier('TIER_1')).toMatchObject({
      adminIdentityId: tier1,
      toRemove: [
        removal('entra-id', 'Finance Admins', 'Finance access'),
        removal('ad', 'Payables Admins', 'Finance access'),
      ],
      notGranted: [],
    });
  });

  it('says a tier is no longer justified when the current profile grants none of it', async () => {
    const ada = await person('Legal');
    await adminOf(String(ada._id), 'TIER_1', ['ad']);

    const toLegal = await plan(ada, 'Finance', 'Legal');
    // Legal still justifies one TIER_1 group
    expect(toLegal.tiers.map((t: MoverLinkedAdminTier) => [t.adminTier, t.justified])).toEqual([
      ['TIER_1', 1],
    ]);

    const toSales = await plan(ada, 'Finance', 'Sales');
    expect(toSales.tiers.map((t) => [t.adminTier, t.justified])).toEqual([['TIER_1', 0]]);
  });

  it('leaves out a removal that an active access request of the admin identity grants', async () => {
    const ada = await person('Sales');
    const adminId = await adminOf(String(ada._id), 'TIER_1', ['entra-id', 'ad']);
    await asTenant(() =>
      requests.collection.insertOne({
        requestId: 'req-1',
        tenantId: TEST_TENANT_ID,
        requesterId: String(ada._id),
        requesterEmail: 'ada@acme.test',
        targetIdentityId: adminId,
        status: 'ACTIVE',
        entitlements: [
          {
            catalogEntryId: 'cat-1',
            system: 'ad',
            entitlementName: 'Payables Admins',
            entitlementType: 'Group',
            nativeId: 'Payables Admins',
            justification: 'Quarter close',
          },
        ],
      }),
    );

    const result = await plan(ada, 'Finance', 'Sales');

    expect(result.tiers.flatMap((t) => t.toRemove)).toEqual([
      removal('entra-id', 'Finance Admins', 'Finance access'),
    ]);
  });

  it('leaves out on both sides what an access review exclusion of the person suppresses', async () => {
    const ada = await person('Sales');
    await adminOf(String(ada._id), 'TIER_1', ['entra-id', 'ad']);
    await asTenant(() =>
      exclusions.record(
        {
          identityId: String(ada._id),
          targetSystem: 'entra-id',
          scope: 'entitlement',
          entitlementType: 'group',
          entitlementName: 'Finance Admins',
          entitlementId: 'Finance Admins',
          campaignId: 'camp-1',
          campaignName: 'Q4 review',
          itemId: 'item-1',
          decision: 'revoked',
          reviewer: 'manager@acme.test',
          justification: 'Not needed',
          grantingPolicies: [],
        },
        TEST_TENANT_ID,
      ),
    );

    const out = await plan(ada, 'Finance', 'Sales');
    expect(out.tiers.flatMap((t) => t.toRemove).map((o) => o.targetId)).toEqual([
      'Payables Admins',
    ]);

    const back = await plan(ada, 'Sales', 'Finance');
    expect(back.tiers.flatMap((t) => t.notGranted).map((o) => o.targetId)).toEqual([
      'Payables Admins',
    ]);
  });

  it('lists as not granted what an exclusion lifted since the baseline gives back, and plans no removal of it', async () => {
    const ada = await person('Finance');
    await adminOf(String(ada._id), 'TIER_1', ['entra-id', 'ad']);
    await asTenant(() =>
      exclusions.record(
        {
          identityId: String(ada._id),
          targetSystem: 'entra-id',
          scope: 'entitlement',
          entitlementType: 'group',
          entitlementName: 'Finance Admins',
          entitlementId: 'Finance Admins',
          campaignId: 'camp-1',
          campaignName: 'Q4 review',
          itemId: 'item-1',
          decision: 'revoked',
          reviewer: 'manager@acme.test',
          justification: 'Not needed',
          grantingPolicies: [],
        },
        TEST_TENANT_ID,
      ),
    );
    const baselineAt = new Date(Date.now() - 60_000);
    const { exclusions: active } = await asTenant(() => exclusions.listActive(String(ada._id)));
    await asTenant(() => exclusions.lift(String(ada._id), active[0]._id, 'policy.admin@acme.test'));

    // A re-evaluation: no attribute changed since the baseline, which predates the lift
    const result = await plan(ada, 'Finance', 'Finance', baselineAt);

    expect(result.tiers.flatMap((t) => t.toRemove)).toEqual([]);
    expect(result.tiers.flatMap((t) => t.notGranted)).toEqual([
      addition('entra-id', 'Finance Admins', 'Finance access'),
    ]);
  });

  it('takes only live identities whose parentIdentityId is the person, in this tenant', async () => {
    const ada = await person('Sales');
    const other = await person('Sales');
    const live = await adminOf(String(ada._id), 'TIER_1', ['entra-id']);
    await adminOf(String(ada._id), 'TIER_1', ['ad'], { deletedAt: new Date() });
    await adminOf(String(other._id), 'TIER_1', ['ad']);
    await adminOf(String(ada._id), 'TIER_1', ['ad'], {}, 'other-tenant');

    const result = await plan(ada, 'Finance', 'Sales');

    expect(result.tiers.map((t) => [t.adminIdentityId, t.provisionedSystems])).toEqual([
      [live, ['entra-id']],
    ]);
  });

  // The person's entry names another person's admin identity (a broken link): its parentIdentityId
  // decides, so the move plans nothing on it and the person counts as having none of the tier
  it("plans nothing on another person's admin identity that an entry of the person names", async () => {
    const ada = await person('Sales');
    const other = await person('Sales');
    const others = await adminOf(String(other._id), 'TIER_1', ['ad']);
    await asTenant(() =>
      identities
        .updateOne(
          { _id: ada._id },
          {
            $push: {
              linkedAdminAccounts: { identityId: others, adminTier: 'TIER_1', status: 'PENDING' },
            },
          },
        )
        .exec(),
    );

    const result = await plan(ada, 'Finance', 'Sales');

    expect(result.tiers.map((t) => [t.adminTier, t.adminIdentityId])).toEqual([
      ['TIER_1', undefined],
    ]);
  });

  // Onboarding grants to an admin identity the person's entry names, offboarding takes it: the
  // planner reads the same accounts (linked-admin-identities.ts), so a move removes from it too
  it("sees an admin identity only the person's linkedAdminAccounts entry names, with the entry's tier", async () => {
    const ada = await person('Sales');
    const entryOnly = await asTenant(() =>
      identities.create({
        tenantId: TEST_TENANT_ID,
        profile: {
          firstName: 'Ada',
          lastName: 'Lovelace',
          email: `adm-ada${++seq}@acme.test`,
          status: 'PENDING',
          employmentType: 'ADMIN_ACCOUNT',
        },
        provisioning: [{ targetSystem: 'ad', status: 'SYNCED' }],
      }),
    );
    await asTenant(() =>
      identities
        .updateOne(
          { _id: ada._id },
          {
            $push: {
              linkedAdminAccounts: {
                identityId: String(entryOnly._id),
                adminTier: 'TIER_1',
                status: 'PENDING',
              },
            },
          },
        )
        .exec(),
    );

    const result = await plan(ada, 'Finance', 'Sales');

    expect(result.tiers).toEqual([
      {
        adminTier: 'TIER_1',
        adminIdentityId: String(entryOnly._id),
        provisionedSystems: ['ad'],
        toRemove: [
          removal('entra-id', 'Finance Admins', 'Finance access'),
          removal('ad', 'Payables Admins', 'Finance access'),
        ],
        notGranted: [],
        justified: 0,
      },
    ]);
  });

  it('answers no tier when both sides give the same admin operations, and for an identity that is itself an admin account', async () => {
    const ada = await person('Finance');
    const adminId = await adminOf(String(ada._id), 'TIER_1', ['entra-id', 'ad']);

    // The person's own groups differ, the admin side does not
    expect(await plan(ada, 'Finance', 'Treasury')).toEqual({ tiers: [] });

    const admin = await asTenant(() => identities.findById(adminId).exec());
    expect(await plan(admin!, 'Finance', 'Sales')).toEqual({ tiers: [] });
  });
});
