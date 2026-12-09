/**
 * A campaign puts what a person's linked admin accounts hold up for review (in-memory MongoDB,
 * the real AccessReviewCampaignService, ReviewAdminAccessService and console users; the overview
 * of the admin side, the person's own memberships and Temporal are stubs).
 *
 * An admin-side item is an item of the person with an `admin-` type, the admin identity, its
 * tier and the admin account. It goes only to a reviewer whose console role may create the tier,
 * and access that could not be put up for review is named on the campaign.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import mongoose, { Model } from 'mongoose';
import { closeTestDb, testDbUri } from '@testing/test-db';
import { tenantPlugin } from '@infrastructure/multi-tenancy/tenant.plugin';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import { TemporalClientProvider } from '@infrastructure/temporal/temporal-client.provider';
import { accessReviewConfig } from '@infrastructure/config/access-review.config';
import type { AdminAccessOverview, AdminAccountAccess } from '@shared/types/linked-admin-access';
import {
  CampaignStatus,
  ReviewCampaign,
  ReviewCampaignDocument,
  ReviewCampaignSchema,
} from './schemas/review-campaign.schema';
import { ReviewItem, ReviewItemDocument, ReviewItemSchema } from './schemas/review-item.schema';
import { ScimToken, ScimTokenSchema } from '../scim-inbound/schemas/scim-token.schema';
import { AdminUser, AdminUserDocument, AdminUserSchema } from '../auth/schemas/admin-user.schema';
import { IdentityService } from '../identity/identity.service';
import { EntitlementCatalogService } from '../entitlement-catalog/entitlement-catalog.service';
import { LinkedAdminAccessOverviewService } from '../mover/linked-admin-access-overview.service';
import { ReviewTargetAccessService } from './review-target-access.service';
import { AccessReviewCampaignService } from './access-review-campaign.service';
import { ReviewAdminAccessService } from './review-admin-access.service';
import { ReviewAdminGatherService } from './review-admin-gather.service';
import { AccessReviewActivities } from '../../activities/access-review.activities';
import { EntraService } from '../connectors/entra-connector/entra.service';
import { PluginRegistryService } from '../connectors/plugin/plugin-registry.service';

mongoose.plugin(tenantPlugin);

const A = 'tenant-a';
const B = 'tenant-b';
const ADA_ID = '64b7f0c2a1b2c3d4e5f60001';
const ADM_ID = '64b7f0c2a1b2c3d4e5f60002';
/** A console user of each role in tenant A (activation checks the reviewer's role). */
const POLICY_ADMIN = 'pat@a.example';
const SUPER_ADMIN = 'sue@a.example';
const OPERATOR = 'mia@a.example';

const ada = (over: Record<string, unknown> = {}) => ({
  _id: ADA_ID,
  email: 'ada@a.example',
  firstName: 'Ada',
  managerEmail: POLICY_ADMIN,
  employmentType: 'FULL_TIME',
  provisioning: [{ targetSystem: 'entra-id', status: 'SYNCED' }],
  sources: [],
  ...over,
});

const heldRow = (system: string, name: string, nativeId: string, kind = 'group') => ({
  system,
  kind,
  name,
  nativeId,
  accountId: `acct-${system}`,
  status: 'held' as const,
  grantedBy: ['Finance access'],
  removable: true,
});

const account = (over: Partial<AdminAccountAccess> = {}): AdminAccountAccess => ({
  adminIdentityId: ADM_ID,
  adminTier: 'TIER_1',
  systems: [{ system: 'entra-id', outcome: 'read' }],
  rows: [
    heldRow('entra-id', 'Finance Admins', 'g-fin'),
    heldRow('entra-id', 'Helpdesk Administrator', 'role-1', 'directory-role'),
  ],
  ...over,
});

const overviewOf = (accounts: AdminAccountAccess[]): AdminAccessOverview => ({
  identityId: ADA_ID,
  readAt: '2026-12-02T10:00:00.000Z',
  accounts,
  withoutAccount: [],
});

describe('Access review: the admin side of a campaign (MongoDB)', () => {
  let moduleRef: TestingModule;
  let campaigns: AccessReviewCampaignService;
  let activities: AccessReviewActivities;
  let campaignModel: Model<ReviewCampaignDocument>;
  let itemModel: Model<ReviewItemDocument>;
  let adminUsers: Model<AdminUserDocument>;
  const start = jest.fn();
  const gather = jest.fn();
  const conf = {
    defaultReviewer: 'unassigned@review.pending',
    activationClaimMs: 3_600_000,
    unreviewedListMax: 500,
  };
  /** The identities findAll answers, per tenant. */
  let people: Record<string, Array<Record<string, unknown>>>;
  /** The owners findIdentityById answers. */
  let owners: Record<string, Record<string, unknown>>;
  /** The admin side per tenant and person. */
  let admin: Record<string, Record<string, AdminAccessOverview>>;
  const overview = {
    forPerson: jest.fn(async (id: string, tenantId: string) => admin[tenantId]?.[id] ?? null),
    peopleWithAdminAccounts: jest.fn(
      async (ids: string[], tenantId: string) => new Set(ids.filter((id) => admin[tenantId]?.[id])),
    ),
    ownerOf: jest.fn(async (id: string, _tenantId: string) =>
      id === ADM_ID ? { linked: true, ownerId: ADA_ID } : { linked: false },
    ),
  };
  let activeTenant = A;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(testDbUri()),
        MongooseModule.forFeature([
          { name: ReviewCampaign.name, schema: ReviewCampaignSchema },
          { name: ReviewItem.name, schema: ReviewItemSchema },
          { name: ScimToken.name, schema: ScimTokenSchema },
          { name: AdminUser.name, schema: AdminUserSchema },
        ]),
      ],
      providers: [
        AccessReviewCampaignService,
        ReviewAdminAccessService,
        ReviewAdminGatherService,
        AccessReviewActivities,
        { provide: EntraService, useValue: {} },
        { provide: LinkedAdminAccessOverviewService, useValue: overview },
        {
          provide: IdentityService,
          useValue: {
            findAll: jest.fn(async () => people[activeTenant] ?? []),
            findIdentitiesForOnboarding: jest.fn(async () =>
              (people[activeTenant] ?? []).map((p) => ({
                _id: p._id,
                profile: { ...p },
                provisioning: p.provisioning,
                sources: p.sources,
              })),
            ),
            findIdentityById: jest.fn(async (id: string) => owners[id] ?? null),
            findEmailsByEmployeeIds: jest.fn(async () => new Map()),
          },
        },
        {
          provide: EntitlementCatalogService,
          useValue: {
            getCatalogEntriesBatch: jest.fn(async () => new Map()),
            isPolicyManaged: jest.fn(async () => false),
            getOwner: jest.fn(async () => null),
            findBySystemAndNativeId: jest.fn(async () => ({ riskLevel: 'LOW' })),
          },
        },
        { provide: ReviewTargetAccessService, useValue: { loadTargets: async () => ({}), gather } },
        { provide: DomainEventEmitterService, useValue: { emit: jest.fn() } },
        {
          provide: TemporalClientProvider,
          useValue: { getClient: () => ({ workflow: { start } }) },
        },
        { provide: accessReviewConfig.KEY, useValue: conf },
        { provide: PluginRegistryService, useValue: {} },
      ],
    }).compile();
    campaigns = moduleRef.get(AccessReviewCampaignService);
    activities = moduleRef.get(AccessReviewActivities);
    campaignModel = moduleRef.get(getModelToken(ReviewCampaign.name));
    itemModel = moduleRef.get(getModelToken(ReviewItem.name));
    adminUsers = moduleRef.get(getModelToken(AdminUser.name));
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    start.mockResolvedValue(undefined);
    conf.unreviewedListMax = 500;
    activeTenant = A;
    people = { [A]: [ada()] };
    owners = {
      [ADA_ID]: {
        _id: ADA_ID,
        tenantId: A,
        profile: { email: 'ada@a.example', firstName: 'Ada', managerEmail: POLICY_ADMIN },
        provisioning: [],
        sources: [],
      },
    };
    admin = { [A]: { [ADA_ID]: overviewOf([account()]) } };
    overview.forPerson.mockImplementation(
      async (id: string, tenantId: string) => admin[tenantId]?.[id] ?? null,
    );
    gather.mockImplementation(async (holder: { email: string }) => [
      {
        system: 'entra-id',
        type: 'group',
        name: 'Finance Admins',
        nativeId: 'g-fin',
        accountId: `own-${holder.email}`,
      },
    ]);
    for (const model of [campaignModel, itemModel, adminUsers] as Array<Model<unknown>>) {
      await model.deleteMany({}).setOptions({ skipTenantScope: true });
    }
    await adminUsers.create([
      { email: POLICY_ADMIN, name: 'Pat', role: 'policy-admin', tenantId: A, passwordHash: 'x' },
      { email: SUPER_ADMIN, name: 'Sue', role: 'super-admin', tenantId: A, passwordHash: 'x' },
      { email: OPERATOR, name: 'Mia', role: 'operator', tenantId: A, passwordHash: 'x' },
    ]);
  });

  afterAll(async () => {
    await moduleRef.close();
    await closeTestDb();
  });

  const createCampaign = (over: Record<string, unknown> = {}, tenantId = A) =>
    withTenantContext(tenantId, () =>
      campaignModel.create({
        tenantId,
        campaignId: 'camp-1',
        name: 'Q4 review',
        scope: { type: 'all' },
        status: CampaignStatus.DRAFT,
        createdBy: 'admin@a.example',
        deadline: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        ...over,
      }),
    );
  const activate = async (campaignId = 'camp-1', tenantId = A) => {
    activeTenant = tenantId;
    const activated = await withTenantContext(tenantId, () => campaigns.activate(campaignId));
    expect(overview.forPerson).not.toHaveBeenCalled();
    await activities.gatherAdminReviewItems(campaignId, tenantId);
    return activated;
  };
  const itemsOf = (campaignId = 'camp-1') =>
    itemModel.find({ campaignId }).setOptions({ skipTenantScope: true }).lean();
  const campaignDoc = (campaignId = 'camp-1') =>
    campaignModel.findOne({ campaignId }).setOptions({ skipTenantScope: true }).lean();

  it('activate() does not call target overview synchronously; workflow gather clears pendingAdminGather and updates stats', async () => {
    await createCampaign();
    activeTenant = A;
    await withTenantContext(A, () => campaigns.activate('camp-1'));

    expect(overview.forPerson).not.toHaveBeenCalled();
    const beforeGather = await campaignDoc();
    expect(beforeGather?.pendingAdminGather).toEqual([{ identityId: ADA_ID }]);
    expect(beforeGather?.stats.totalItems).toBe(1);
    expect(beforeGather?.stats.pending).toBe(1);

    await activities.gatherAdminReviewItems('camp-1', A);

    const afterGather = await campaignDoc();
    expect(afterGather?.pendingAdminGather).toBeUndefined();
    expect(afterGather?.stats.totalItems).toBe(3);
    expect(afterGather?.stats.pending).toBe(3);
  });

  it('a campaign over people creates one item per entitlement a linked admin account holds, under the person', async () => {
    await createCampaign();

    await activate();

    const items = await itemsOf();
    const adminItems = items.filter((i) => i.entitlements[0].adminIdentityId);
    expect(adminItems).toHaveLength(2);
    for (const item of adminItems) {
      expect(item).toMatchObject({
        identityId: ADA_ID,
        identityEmail: 'ada@a.example',
        reviewerId: POLICY_ADMIN,
        isSelfReview: false,
      });
      expect(item.entitlements[0]).toMatchObject({
        adminIdentityId: ADM_ID,
        adminTier: 'TIER_1',
        accountId: 'acct-entra-id',
      });
      expect(item.entitlements[0].type).toMatch(/^admin-/);
    }
    expect(adminItems.map((i) => i.entitlements[0].type).sort()).toEqual([
      'admin-directory-role',
      'admin-group',
    ]);
    // The person's own membership is reviewed as before
    expect(items.filter((i) => !i.entitlements[0].adminIdentityId)).toHaveLength(1);
    expect(overview.forPerson).toHaveBeenCalledWith(ADA_ID, A, expect.anything());
  });

  it('a campaign of ADMIN_ACCOUNT alone reviews each linked admin identity under its owner', async () => {
    people = {
      [A]: [
        { _id: ADM_ID, email: 'adm-ada@a.example', employmentType: 'ADMIN_ACCOUNT', sources: [] },
      ],
    };
    await createCampaign({ targetEmploymentTypes: ['ADMIN_ACCOUNT'] });

    await activate();

    const items = await itemsOf();
    expect(items).toHaveLength(2);
    expect(items.every((i) => i.identityId === ADA_ID)).toBe(true);
    expect(items.every((i) => i.entitlements[0].adminIdentityId === ADM_ID)).toBe(true);
    // Only the selected admin identity is read, and not the owner's own account
    expect(overview.forPerson).toHaveBeenCalledWith(
      ADA_ID,
      A,
      expect.objectContaining({ only: [ADM_ID] }),
    );
    expect(gather).not.toHaveBeenCalled();
  });

  it('an unreadable system does not fail the activation: the campaign is ACTIVE and names it', async () => {
    admin[A][ADA_ID] = overviewOf([
      account({
        systems: [
          { system: 'entra-id', outcome: 'read' },
          {
            system: 'okta',
            outcome: 'unreadable',
            reason: 'Okta did not answer within 15 seconds.',
          },
        ],
      }),
    ]);
    await createCampaign();

    await activate();

    const doc = await campaignDoc();
    expect(doc?.status).toBe(CampaignStatus.ACTIVE);
    expect(doc?.unreviewedAccess).toEqual([
      {
        identityId: ADA_ID,
        adminIdentityId: ADM_ID,
        adminTier: 'TIER_1',
        system: 'okta',
        reason: 'Okta did not answer within 15 seconds.',
      },
    ]);
    expect(doc?.unreviewedAccessMore).toBeUndefined();
  });

  it('creates no item when no reviewer may decide the tier, the default reviewer included, and names the admin account, the system and the count', async () => {
    // TIER_0: only a super-admin may hold it; manager, owner, creator and default are none
    admin[A][ADA_ID] = overviewOf([account({ adminTier: 'TIER_0' })]);
    await createCampaign();

    await activate();

    const items = await itemsOf();
    expect(items.filter((i) => i.entitlements[0].adminIdentityId)).toHaveLength(0);
    expect((await campaignDoc())?.unreviewedAccess).toEqual([
      {
        identityId: ADA_ID,
        adminIdentityId: ADM_ID,
        adminTier: 'TIER_0',
        system: 'entra-id',
        reason:
          'No reviewer whose role may create TIER_0 could be assigned: 2 entitlements were not ' +
          'put up for review.',
      },
    ]);
  });

  it('keeps at most the configured number of unreviewed entries and counts the rest', async () => {
    conf.unreviewedListMax = 2;
    admin[A][ADA_ID] = overviewOf([
      account({
        systems: ['ad', 'okta', 'scim', 'github', 'servicenow'].map((system) => ({
          system,
          outcome: 'unreadable' as const,
          reason: `${system} was not read`,
        })),
        rows: [],
      }),
    ]);
    await createCampaign();

    await activate();

    const doc = await campaignDoc();
    expect(doc?.unreviewedAccess).toHaveLength(2);
    expect(doc?.unreviewedAccessMore).toBe(3);
  });

  it('stops gathering remaining people when the campaign is cancelled mid-gather', async () => {
    const BOB_ID = '64b7f0c2a1b2c3d4e5f60003';
    people = { [A]: [ada(), ada({ _id: BOB_ID, email: 'bob@a.example' })] };
    owners[BOB_ID] = {
      _id: BOB_ID,
      tenantId: A,
      profile: { email: 'bob@a.example', firstName: 'Bob', managerEmail: POLICY_ADMIN },
      provisioning: [],
      sources: [],
    };
    admin[A][BOB_ID] = overviewOf([account()]);
    overview.forPerson.mockImplementationOnce(async (id: string, tenantId: string) => {
      if (id === ADA_ID) {
        await campaignModel
          .updateOne({ campaignId: 'camp-1' }, { $set: { status: CampaignStatus.CANCELLED } })
          .setOptions({ skipTenantScope: true });
      }
      return admin[tenantId]?.[id] ?? null;
    });
    await createCampaign();

    await activate();

    expect(overview.forPerson).toHaveBeenCalledTimes(1);
    expect((await campaignDoc())?.status).toBe(CampaignStatus.CANCELLED);
    expect((await itemsOf()).filter((i) => i.entitlements[0].adminIdentityId)).toHaveLength(0);
  });

  it('a failed activation leaves no unreviewed list and no item', async () => {
    admin[A][ADA_ID] = overviewOf([
      account({
        systems: [{ system: 'okta', outcome: 'unreadable', reason: 'Okta was not read' }],
      }),
    ]);
    start.mockRejectedValueOnce(new Error('14 UNAVAILABLE'));
    await createCampaign();

    await expect(activate()).rejects.toThrow('14 UNAVAILABLE');

    const doc = await campaignDoc();
    expect(doc?.status).toBe(CampaignStatus.DRAFT);
    expect(doc?.unreviewedAccess).toBeUndefined();
    expect(doc?.unreviewedAccessMore).toBeUndefined();
    expect(await itemsOf()).toHaveLength(0);
  });

  it('offers no self-review of an admin-side item in a campaign that allows self-review', async () => {
    // No manager; the person is a super-admin console user herself
    people = { [A]: [ada({ managerEmail: undefined, email: 'ada@a.example' })] };
    owners[ADA_ID] = {
      _id: ADA_ID,
      tenantId: A,
      profile: { email: 'ada@a.example', firstName: 'Ada' },
      provisioning: [],
      sources: [],
    };
    await adminUsers.create({
      email: 'ada@a.example',
      name: 'Ada',
      role: 'super-admin',
      tenantId: A,
      passwordHash: 'x',
    });
    await createCampaign({
      allowSelfReview: true,
      selfReviewRiskLevels: ['LOW', 'MEDIUM', 'HIGH'],
      createdBy: SUPER_ADMIN,
    });

    await activate();

    const items = await itemsOf();
    const adminItems = items.filter((i) => i.entitlements[0].adminIdentityId);
    expect(adminItems).toHaveLength(2);
    for (const item of adminItems) {
      expect(item.isSelfReview).toBe(false);
      expect(item.reviewerId).toBe(SUPER_ADMIN);
    }
    // The person's own item may still be a self-review, as before
    const own = items.find((i) => !i.entitlements[0].adminIdentityId);
    expect(own?.isSelfReview).toBe(true);
  });

  it("carry-forward keeps the person's own item and the admin account's item of one group apart", async () => {
    const decided = new Date('2026-09-01T00:00:00.000Z');
    const prevItem = (itemId: string, decision: string, adminIdentityId?: string) => ({
      tenantId: A,
      itemId,
      campaignId: 'camp-0',
      identityId: ADA_ID,
      identityEmail: 'ada@a.example',
      identityName: 'Ada',
      reviewerId: POLICY_ADMIN,
      entitlements: [
        {
          system: 'entra-id',
          type: adminIdentityId ? 'admin-group' : 'group',
          name: 'Finance Admins',
          nativeId: 'g-fin',
          ...(adminIdentityId ? { adminIdentityId, adminTier: 'TIER_1' } : {}),
        },
      ],
      decision,
      decidedAt: decided,
    });
    await withTenantContext(A, () =>
      itemModel.create([prevItem('p-own', 'approved'), prevItem('p-adm', 'revoked', ADM_ID)]),
    );
    await createCampaign({
      recurrence: { enabled: true, frequency: 'QUARTERLY', previousCampaignId: 'camp-0' },
    });

    await activate();

    const items = await itemsOf();
    const ownGroup = items.find(
      (i) => i.entitlements[0].nativeId === 'g-fin' && !i.entitlements[0].adminIdentityId,
    );
    const adminGroup = items.find(
      (i) => i.entitlements[0].nativeId === 'g-fin' && i.entitlements[0].adminIdentityId,
    );
    expect(ownGroup?.previousDecision).toBe('APPROVED');
    expect(adminGroup?.previousDecision).toBe('REVOKED');
  });

  it('a campaign scoped to a system keeps admin-side items and unreviewed entries of that system only', async () => {
    admin[A][ADA_ID] = overviewOf([
      account({
        systems: [
          { system: 'entra-id', outcome: 'read' },
          { system: 'ad', outcome: 'read' },
          { system: 'okta', outcome: 'unreadable', reason: 'Okta was not read' },
        ],
        rows: [
          heldRow('entra-id', 'Finance Admins', 'g-fin'),
          heldRow('ad', 'Domain Admins', 'CN=DA'),
        ],
      }),
    ]);
    await createCampaign({ scope: { type: 'system', value: 'entra-id' } });

    await activate();

    const items = await itemsOf();
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.entitlements[0].system === 'entra-id')).toBe(true);
    expect(items.some((i) => i.entitlements[0].adminIdentityId)).toBe(true);
    expect((await campaignDoc())?.unreviewedAccess).toBeUndefined();
  });

  it('reviews nothing of another tenant', async () => {
    // The same person id and admin identity exist in tenant B only
    admin = { [B]: { [ADA_ID]: overviewOf([account()]) } };
    await createCampaign();

    await activate();

    const items = await itemsOf();
    expect(items.filter((i) => i.entitlements[0].adminIdentityId)).toHaveLength(0);
    expect((await campaignDoc())?.unreviewedAccess).toBeUndefined();
    for (const call of [
      ...overview.peopleWithAdminAccounts.mock.calls,
      ...overview.forPerson.mock.calls,
    ]) {
      expect(call[1]).toBe(A);
    }
  });

  it("a person's own target that fails is named on the campaign, which is ACTIVE with the other targets' items", async () => {
    admin = {};
    // The stand-in gathers as ReviewTargetAccessService does: AD fails, Entra ID answers
    gather.mockImplementation(
      async (_holder: unknown, _targets: unknown, onUnread?: (s: string, r: string) => void) => {
        onUnread?.('ad', 'AD: LDAP server unavailable');
        return [{ system: 'entra-id', type: 'group', name: 'Finance', nativeId: 'g-fin' }];
      },
    );
    await createCampaign();

    await activate();

    const doc = await campaignDoc();
    expect(doc?.status).toBe(CampaignStatus.ACTIVE);
    expect(doc?.unreviewedAccess).toEqual([
      { identityId: ADA_ID, system: 'ad', reason: 'AD: LDAP server unavailable' },
    ]);
    expect(doc?.unreviewedAccess?.[0].adminIdentityId).toBeUndefined();
    expect(await itemsOf()).toHaveLength(1);
  });
});
