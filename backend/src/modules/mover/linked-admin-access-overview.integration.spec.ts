/**
 * LinkedAdminAccessOverviewService on in-memory MongoDB with the real policy engine (PAM split,
 * access review exclusions), the read of each target mocked: per live linked admin account of a
 * person, what the policies grant its tier and what the account holds, each row with the status
 * of its system's read. The catalog redirects the admin entitlements of the test policies to a
 * tier, as EntitlementCatalogService does for entitlements marked requiresAdminAccount.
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
import type { AdminHeldRead } from '@shared/types/linked-admin-access';
import type { MoverConnector } from '@shared/types/mover';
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
import { IdentityService } from '../identity/identity.service';
import { NOT_DELETED } from '../identity/identity.constants';
import { PolicyEngineService } from '../policy/policy-engine.service';
import { PamFilterService } from '../policy/pam-filter.service';
import { PolicyService } from '../policy/policy.service';
import { SodService } from '../policy/sod.service';
import { ReviewExclusionService } from '../policy/review-exclusion.service';
import { ReviewExclusion, ReviewExclusionSchema } from '../policy/schemas/review-exclusion.schema';
import { EntitlementCatalogService } from '../entitlement-catalog/entitlement-catalog.service';
import {
  EntitlementCatalog,
  EntitlementCatalogSchema,
} from '../entitlement-catalog/schemas/entitlement-catalog.schema';
import { LinkedAdminAccessOverviewService } from './linked-admin-access-overview.service';
import { LinkedAdminHeldAccessService } from './linked-admin-held-access.service';

mongoose.plugin(tenantPlugin);

const OTHER_TENANT = 'tenant-other';
const GLOBAL_ADMIN = '62e90394-69f5-4237-9190-012177145e10';
const HELPDESK = '729827e3-9c14-49f7-bb1b-9608f156bbb8';
const FIN_ADMINS = '11111111-1111-1111-1111-111111111111';
const HAND_MADE = '33333333-3333-3333-3333-333333333333';

/** The catalog's admin redirect: entitlement id -> tier. */
const ADMIN_TIERS: Record<string, string> = {
  'Finance Admins': 'TIER_1',
  'Payables Admins': 'TIER_1',
  ENTERPRISEPREMIUM: 'TIER_1',
  [GLOBAL_ADMIN]: 'TIER_0',
  'Helpdesk Administrator': 'TIER_0',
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
    {
      id: 'f4',
      type: 'assign_license',
      target: 'entra-id',
      params: { licenseSku: 'ENTERPRISEPREMIUM' },
    },
  ]),
  departmentPolicy('Engineering', [
    {
      id: 'e1',
      type: 'assign_role',
      target: 'entra-id',
      params: { roleName: 'Global Administrator', roleTemplateId: GLOBAL_ADMIN },
    },
  ]),
  // A role named by its name alone: the target answers it by role definition id
  departmentPolicy('Ops', [
    {
      id: 'o1',
      type: 'assign_role',
      target: 'entra-id',
      params: { roleName: 'Helpdesk Administrator' },
    },
  ]),
];

const held = (
  outcomeHeld: Array<{ kind: string; nativeId: string; name?: string }>,
  accountId = 'acct',
) => ({ outcome: 'read', accountId, held: outcomeHeld }) as AdminHeldRead;

describe('LinkedAdminAccessOverviewService (MongoDB, real policy engine)', () => {
  let moduleRef: TestingModule;
  let identities: Model<IdentityDocument>;
  let catalog: Model<unknown>;
  let exclusions: ReviewExclusionService;
  let overview: LinkedAdminAccessOverviewService;
  /** The read answers per `<connector>:<admin identity id>`, else per connector, else nothing held. */
  let answers: Record<string, AdminHeldRead>;
  const read = jest.fn(
    async (connector: MoverConnector, admin: IdentityDocument, _tenantId: string) =>
      answers[`${connector}:${String(admin._id)}`] ?? answers[connector] ?? held([]),
  );

  const asTenant = <T>(fn: () => Promise<T>, tenantId = TEST_TENANT_ID) =>
    withTenantContext(tenantId, fn);

  beforeAll(async () => {
    await connectTestDb();
    identities = (mongoose.models[Identity.name] ??
      mongoose.model(Identity.name, IdentitySchema)) as unknown as Model<IdentityDocument>;
    catalog = (mongoose.models[EntitlementCatalog.name] ??
      mongoose.model(EntitlementCatalog.name, EntitlementCatalogSchema)) as Model<unknown>;
    const exclusionModel =
      mongoose.models[ReviewExclusion.name] ??
      mongoose.model(ReviewExclusion.name, ReviewExclusionSchema);
    await exclusionModel.init();
    moduleRef = await Test.createTestingModule({
      providers: [
        PolicyEngineService,
        PamFilterService,
        ReviewExclusionService,
        IdentityQueryService,
        LinkedAdminAccessOverviewService,
        { provide: LinkedAdminHeldAccessService, useValue: { read } },
        {
          // The identity reads the overview makes, on the same database
          provide: IdentityService,
          useValue: {
            findIdentityById: (id: string) =>
              identities.findOne({ _id: id, ...NOT_DELETED }).exec(),
            buildProfileWithContractsForPolicy: async (doc: IdentityDocument) => ({
              ...doc.toObject().profile,
            }),
          },
        },
        { provide: POLICY_DECISION_PORT, useExisting: PolicyEngineService },
        { provide: getModelToken(Identity.name), useValue: identities },
        { provide: getModelToken(EntitlementCatalog.name), useValue: catalog },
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
    overview = moduleRef.get(LinkedAdminAccessOverviewService);
  }, 60_000);

  beforeEach(() => {
    answers = {};
    read.mockClear();
  });

  afterEach(async () => {
    await clearTestDb();
  });

  afterAll(async () => {
    await moduleRef?.close();
    await closeTestDb();
  });

  let seq = 0;

  async function person(department: string, tenantId = TEST_TENANT_ID): Promise<string> {
    const doc = await asTenant(
      () =>
        identities.create({
          tenantId,
          profile: {
            firstName: 'Ada',
            lastName: 'Lovelace',
            email: `ada${++seq}@acme.test`,
            status: 'ACTIVE',
            departmentName: department,
          },
        }),
      tenantId,
    );
    return String(doc._id);
  }

  async function adminOf(
    parentIdentityId: string | undefined,
    adminTier: string,
    systems: string[],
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
          ...(parentIdentityId ? { parentIdentityId } : {}),
          adminTier,
          provisioning: systems.map((targetSystem) => ({ targetSystem, status: 'SYNCED' })),
        }),
      tenantId,
    );
    return String(doc._id);
  }

  const forPerson = (
    id: string,
    options?: Parameters<LinkedAdminAccessOverviewService['forPerson']>[2],
    tenantId = TEST_TENANT_ID,
  ) => asTenant(() => overview.forPerson(id, tenantId, options), tenantId);

  it('a privileged entitlement a policy grants and the account holds is one row: held, with the policy', async () => {
    const ada = await person('Finance');
    const adminId = await adminOf(ada, 'TIER_1', ['entra-id']);
    answers.entra = held(
      [{ kind: 'group', nativeId: FIN_ADMINS, name: 'Finance Admins' }],
      'obj-1',
    );

    const result = await forPerson(ada);

    expect(result?.accounts).toHaveLength(1);
    const account = result!.accounts[0];
    expect(account).toMatchObject({ adminIdentityId: adminId, adminTier: 'TIER_1' });
    expect(account.systems).toEqual([{ system: 'entra-id', outcome: 'read' }]);
    const rows = account.rows.filter((r) => r.name === 'Finance Admins');
    expect(rows).toEqual([
      {
        system: 'entra-id',
        kind: 'group',
        name: 'Finance Admins',
        nativeId: FIN_ADMINS,
        accountId: 'obj-1',
        status: 'held',
        grantedBy: ['Finance access'],
        removable: true,
      },
    ]);
    // The person's own group is no admin grant
    expect(account.rows.map((r) => r.name)).not.toContain('Finance-group');
  });

  it('a grant the account lacks is not-held, and held access no policy grants has an empty grantedBy', async () => {
    const ada = await person('Finance');
    await adminOf(ada, 'TIER_1', ['entra-id']);
    answers.entra = held([{ kind: 'group', nativeId: HAND_MADE, name: 'Hand Made Admins' }]);

    const { rows } = (await forPerson(ada))!.accounts[0];

    expect(rows).toContainEqual(
      expect.objectContaining({
        name: 'Finance Admins',
        status: 'not-held',
        grantedBy: ['Finance access'],
      }),
    );
    expect(rows).toContainEqual(
      expect.objectContaining({
        name: 'Hand Made Admins',
        status: 'held',
        grantedBy: [],
        removable: true,
      }),
    );
    // A license is never read
    expect(rows).toContainEqual(
      expect.objectContaining({ name: 'ENTERPRISEPREMIUM', kind: 'license', status: 'unreadable' }),
    );
  });

  it('a system that could not be read marks its grants unreadable and lists nothing as not held', async () => {
    const ada = await person('Finance');
    await adminOf(ada, 'TIER_1', ['entra-id', 'ad']);
    answers.entra = { outcome: 'unreadable', reason: 'Entra ID could not be read: 403' };
    answers.ad = held([]);

    const account = (await forPerson(ada))!.accounts[0];

    expect(account.systems).toContainEqual({
      system: 'entra-id',
      outcome: 'unreadable',
      reason: 'Entra ID could not be read: 403',
    });
    const entraRows = account.rows.filter((r) => r.system === 'entra-id');
    expect(entraRows.map((r) => r.status)).not.toContain('not-held');
    expect(entraRows).toContainEqual(
      expect.objectContaining({
        name: 'Finance Admins',
        status: 'unreadable',
        reason: 'Entra ID could not be read: 403',
      }),
    );
    // The AD read was made and found nothing: its grant is not held
    expect(account.rows).toContainEqual(
      expect.objectContaining({ system: 'ad', name: 'Payables Admins', status: 'not-held' }),
    );
  });

  it('a stale provisioning entry: the target says the account is gone, the rows say no-account and the system carries the reason', async () => {
    const ada = await person('Finance');
    await adminOf(ada, 'TIER_1', ['ad']);
    answers.ad = {
      outcome: 'no-account',
      reason: 'Active Directory answers that no account exists',
    };

    const account = (await forPerson(ada))!.accounts[0];

    expect(account.systems).toEqual([
      {
        system: 'ad',
        outcome: 'no-account',
        reason: 'Active Directory answers that no account exists',
      },
    ]);
    expect(account.rows.filter((r) => r.system === 'ad')).toEqual([
      expect.objectContaining({ name: 'Payables Admins', status: 'no-account' }),
    ]);
    // Entra ID is no provisioned system of this account: its grants have no account there
    expect(account.rows).toContainEqual(
      expect.objectContaining({ system: 'entra-id', name: 'Finance Admins', status: 'no-account' }),
    );
  });

  it('a system no connector reads memberships in is not-read', async () => {
    const ada = await person('Finance');
    await adminOf(ada, 'TIER_1', ['github', 'entra-id']);

    const account = (await forPerson(ada))!.accounts[0];

    expect(account.systems).toContainEqual({
      system: 'github',
      outcome: 'not-read',
      reason: 'EuroID reads no memberships in github: review the admin account there by hand.',
    });
    expect(read.mock.calls.map(([connector]) => connector)).toEqual(['entra']);
  });

  it('a system that gave no answer is not called for the next admin account, in the same call and with a map the caller passes', async () => {
    const ada = await person('Finance');
    const first = await adminOf(ada, 'TIER_1', ['entra-id']);
    const second = await adminOf(ada, 'TIER_0', ['entra-id']);
    answers[`entra:${first}`] = {
      outcome: 'unreadable',
      reason: 'Entra ID did not answer within 15 seconds.',
      transport: true,
    };

    const failedSystems = new Map<string, string>();
    const result = await forPerson(ada, { failedSystems });

    expect(read).toHaveBeenCalledTimes(1);
    const later = result!.accounts.find((a) => a.adminIdentityId === second)!;
    expect(later.systems).toEqual([
      {
        system: 'entra-id',
        outcome: 'unreadable',
        reason:
          'Not read: entra-id did not answer earlier in this run (Entra ID did not answer within 15 seconds.).',
      },
    ]);
    expect(failedSystems.get('entra')).toBe('Entra ID did not answer within 15 seconds.');

    // The next person of the same run: the caller's map keeps Entra ID from being asked
    const bob = await person('Finance');
    await adminOf(bob, 'TIER_1', ['entra-id']);
    read.mockClear();
    await forPerson(bob, { failedSystems });
    expect(read).not.toHaveBeenCalled();
  });

  it('a role the policy names by name and the target answers by id is one row, named from the catalog', async () => {
    const ada = await person('Ops');
    await adminOf(ada, 'TIER_0', ['entra-id']);
    await asTenant(() =>
      catalog.create({
        tenantId: TEST_TENANT_ID,
        system: 'entra-id',
        nativeId: HELPDESK,
        name: 'Helpdesk Administrator',
        type: 'DirectoryRole',
      }),
    );
    answers.entra = held([{ kind: 'directory-role', nativeId: HELPDESK }]);

    const { rows } = (await forPerson(ada))!.accounts[0];

    expect(rows).toEqual([
      expect.objectContaining({
        kind: 'directory-role',
        name: 'Helpdesk Administrator',
        nativeId: HELPDESK,
        status: 'held',
        grantedBy: ['Ops access'],
        removable: true,
      }),
    ]);
  });

  it('an entitlement an access review exclusion of the person suppresses, and the account still holds, is held with no policy', async () => {
    const ada = await person('Finance');
    await adminOf(ada, 'TIER_1', ['entra-id']);
    await asTenant(() =>
      exclusions.record(
        {
          identityId: ada,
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
    answers.entra = held([{ kind: 'group', nativeId: FIN_ADMINS, name: 'Finance Admins' }]);

    const { rows } = (await forPerson(ada))!.accounts[0];

    expect(rows.filter((r) => r.name === 'Finance Admins')).toEqual([
      expect.objectContaining({ status: 'held', grantedBy: [] }),
    ]);
  });

  it('grants of a tier the person has no admin account for are answered under withoutAccount', async () => {
    const ada = await person('Engineering');
    await adminOf(ada, 'TIER_1', ['entra-id']);

    const result = await forPerson(ada);

    expect(result!.withoutAccount).toEqual([
      {
        adminTier: 'TIER_0',
        granted: [
          {
            system: 'entra-id',
            kind: 'directory-role',
            name: GLOBAL_ADMIN,
            grantedBy: ['Engineering access'],
          },
        ],
      },
    ]);
  });

  it("takes the person's live linked admin identities as onboarding and offboarding see them, and none of another person or tenant", async () => {
    const ada = await person('Ops');
    const own = await adminOf(ada, 'TIER_0', ['entra-id']);
    // Without a parent link, named by the person's entry
    const byEntry = await adminOf(undefined, 'TIER_1', ['entra-id']);
    await asTenant(async () => {
      await identities
        .updateOne(
          { _id: ada },
          {
            $set: {
              linkedAdminAccounts: [
                { identityId: byEntry, adminTier: 'TIER_1', status: 'PENDING' },
              ],
            },
          },
        )
        .exec();
    });
    const bob = await person('Ops');
    await adminOf(bob, 'TIER_0', ['entra-id']);
    // Another tenant's admin identity whose parent link carries the person's id
    await adminOf(ada, 'TIER_0', ['entra-id'], OTHER_TENANT);
    // Another tenant's catalog names the role otherwise
    await asTenant(
      () =>
        catalog.create({
          tenantId: OTHER_TENANT,
          system: 'entra-id',
          nativeId: HELPDESK,
          name: 'Wrong tenant name',
          type: 'DirectoryRole',
        }),
      OTHER_TENANT,
    );
    answers.entra = held([{ kind: 'directory-role', nativeId: HELPDESK }]);

    const result = await forPerson(ada);

    expect(result!.accounts.map((a) => a.adminIdentityId).sort()).toEqual([own, byEntry].sort());
    const names = result!.accounts.flatMap((a) => a.rows.map((r) => r.name));
    expect(names).not.toContain('Wrong tenant name');
    for (const [, admin] of read.mock.calls) {
      expect([own, byEntry]).toContain(String(admin._id));
    }
  });

  it('answers null for an identity not in the tenant and no account for an identity that is itself an admin account', async () => {
    const ada = await person('Finance');
    const adminId = await adminOf(ada, 'TIER_1', ['entra-id']);

    expect(await forPerson(ada, undefined, OTHER_TENANT)).toBeNull();
    expect(await forPerson('not-an-id')).toBeNull();
    const asAdmin = await forPerson(adminId);
    expect(asAdmin).toMatchObject({ identityId: adminId, accounts: [], withoutAccount: [] });
    expect(read).not.toHaveBeenCalled();
  });

  it('peopleWithAdminAccounts names exactly the people who own a live linked admin identity', async () => {
    const ada = await person('Finance');
    const bob = await person('Finance');
    const cy = await person('Finance');
    await adminOf(ada, 'TIER_1', ['entra-id']);
    const gone = await adminOf(cy, 'TIER_1', ['entra-id']);
    await asTenant(async () => {
      await identities.updateOne({ _id: gone }, { $set: { deletedAt: new Date() } }).exec();
    });

    const result = await asTenant(() =>
      overview.peopleWithAdminAccounts([ada, bob, cy], TEST_TENANT_ID),
    );

    expect([...result]).toEqual([ada]);
  });

  it('includes untiered admin owners in peopleWithAdminAccounts and surfaces missing tier in forPerson', async () => {
    const ada = await person('Finance');
    const untiered = await asTenant(async () =>
      String(
        (
          await identities.create({
            tenantId: TEST_TENANT_ID,
            parentIdentityId: ada,
            profile: {
              email: 'adm-untiered@acme.test',
              firstName: 'Ada',
              lastName: 'Admin',
              employmentType: 'ADMIN_ACCOUNT',
              status: 'PENDING',
            },
            provisioning: [{ targetSystem: 'entra-id', status: 'SYNCED' }],
            sources: [{ sourceName: 'entra-id', externalId: 'obj-u', sourceRole: 'target' }],
          })
        )._id,
      ),
    );
    answers.entra = held([{ kind: 'group', nativeId: FIN_ADMINS, name: 'Finance Admins' }]);

    const owners = await asTenant(() => overview.peopleWithAdminAccounts([ada], TEST_TENANT_ID));
    expect([...owners]).toEqual([ada]);

    const result = await forPerson(ada);
    expect(result?.accounts).toHaveLength(1);
    expect(result?.accounts[0]).toMatchObject({
      adminIdentityId: untiered,
      tierMissing: expect.stringMatching(/adminTier.*super-admin/i),
    });
    expect(result?.accounts[0].adminTier).toBeUndefined();
    expect(result?.accounts[0].rows).toEqual([
      expect.objectContaining({ nativeId: FIN_ADMINS, status: 'held', grantedBy: [] }),
    ]);
  });
});
