/**
 * ReviewAdminAccessService against a mocked overview: what a person's linked admin accounts hold
 * becomes review entitlements of the person, what could not be read becomes an unreviewed entry,
 * a selected linked admin identity is reviewed under its owner, and an admin-side item goes only
 * to a reviewer whose role may create its tier.
 */
import type { Model } from 'mongoose';
import type { AdminAccessOverview } from '@shared/types/linked-admin-access';
import type { AdminUserDocument } from '../auth/schemas/admin-user.schema';
import type { IdentityService } from '../identity/identity.service';
import type { LinkedAdminAccessOverviewService } from '../mover/linked-admin-access-overview.service';
import type { ProjectedIdentity } from './review-campaign-identities';
import { newAdminReviewRun, ReviewAdminAccessService } from './review-admin-access.service';

const T = 'tenant-a';
const ADA: ProjectedIdentity = { _id: 'ada', email: 'ada@a.example', employmentType: 'FULL_TIME' };

const overviewOf = (over: Partial<AdminAccessOverview> = {}): AdminAccessOverview => ({
  identityId: 'ada',
  readAt: '2026-12-02T10:00:00.000Z',
  withoutAccount: [],
  accounts: [
    {
      adminIdentityId: 'adm-1',
      adminTier: 'TIER_1',
      systems: [
        { system: 'entra-id', outcome: 'read' },
        { system: 'okta', outcome: 'unreadable', reason: 'Okta did not answer within 15 seconds.' },
      ],
      rows: [
        {
          system: 'entra-id',
          kind: 'group',
          name: 'Finance Admins',
          nativeId: 'g-1',
          accountId: 'obj-adm',
          status: 'held',
          grantedBy: ['Finance access'],
          removable: true,
        },
        {
          system: 'entra-id',
          kind: 'directory-role',
          name: 'Helpdesk Administrator',
          nativeId: 'role-1',
          accountId: 'obj-adm',
          status: 'held',
          grantedBy: [],
          removable: true,
        },
        {
          system: 'entra-id',
          kind: 'group',
          name: 'Payables Admins',
          status: 'not-held',
          grantedBy: ['Finance access'],
          removable: false,
        },
        {
          system: 'okta',
          kind: 'group',
          name: 'Okta Admins',
          status: 'unreadable',
          grantedBy: ['Finance access'],
          removable: false,
        },
      ],
    },
  ],
  ...over,
});

/** Console users by address: their role and tenant. */
const CONSOLE: Record<string, { role: string; tenantId: string }> = {
  'mia@a.example': { role: 'operator', tenantId: T },
  'pat@a.example': { role: 'policy-admin', tenantId: T },
  'sue@a.example': { role: 'super-admin', tenantId: T },
};

function setup() {
  const overview = {
    forPerson: jest.fn(async () => overviewOf() as AdminAccessOverview | null),
    peopleWithAdminAccounts: jest.fn(async () => new Set<string>()),
    ownerOf: jest.fn(
      async (_id: string, _t: string) =>
        ({ linked: false }) as { linked: boolean; ownerId?: string },
    ),
  };
  const owners: Record<string, Record<string, unknown>> = {
    ada: {
      _id: 'ada',
      tenantId: T,
      profile: { email: 'ada@a.example', firstName: 'Ada', employmentType: 'FULL_TIME' },
      provisioning: [],
      sources: [],
    },
  };
  const identityService = {
    findIdentityById: jest.fn(async (id: string) => owners[id] ?? null),
  };
  const findOne = jest.fn((filter: { email: string; tenantId: string; isActive: boolean }) => {
    const user = CONSOLE[filter.email];
    const found = user && user.tenantId === filter.tenantId ? { role: user.role } : null;
    return { select: () => ({ lean: () => ({ exec: async () => found }) }) };
  });
  const service = new ReviewAdminAccessService(
    overview as unknown as LinkedAdminAccessOverviewService,
    identityService as unknown as IdentityService,
    { findOne } as unknown as Model<AdminUserDocument>,
  );
  return { service, overview, identityService, findOne };
}

describe('ReviewAdminAccessService', () => {
  it('turns each held row into an entitlement of the person with an admin type, the admin identity, its tier and its account', async () => {
    const { service } = setup();
    const { entitlements } = await service.gather(ADA, T, newAdminReviewRun());
    expect(entitlements).toEqual([
      {
        system: 'entra-id',
        type: 'admin-group',
        name: 'Finance Admins',
        nativeId: 'g-1',
        accountId: 'obj-adm',
        adminIdentityId: 'adm-1',
        adminTier: 'TIER_1',
        policyManaged: true,
      },
      {
        system: 'entra-id',
        type: 'admin-directory-role',
        name: 'Helpdesk Administrator',
        nativeId: 'role-1',
        accountId: 'obj-adm',
        adminIdentityId: 'adm-1',
        adminTier: 'TIER_1',
        policyManaged: false,
      },
    ]);
  });

  it('lists a system that was not read as unreviewed with its reason and creates no entitlement for it', async () => {
    const { service } = setup();
    const { entitlements, unreviewed } = await service.gather(ADA, T, newAdminReviewRun());
    expect(unreviewed).toEqual([
      {
        identityId: 'ada',
        adminIdentityId: 'adm-1',
        adminTier: 'TIER_1',
        system: 'okta',
        reason: 'Okta did not answer within 15 seconds.',
      },
    ]);
    expect(entitlements.map((e) => e.system)).not.toContain('okta');
  });

  it('creates no account item for an admin identity', async () => {
    const { service, overview } = setup();
    overview.forPerson.mockResolvedValue(
      overviewOf({
        accounts: [
          {
            adminIdentityId: 'adm-1',
            adminTier: 'TIER_1',
            systems: [
              {
                system: 'github',
                outcome: 'not-read',
                reason: 'EuroID reads no memberships in github',
              },
            ],
            rows: [],
          },
        ],
      }),
    );
    const { entitlements, unreviewed } = await service.gather(ADA, T, newAdminReviewRun());
    expect(entitlements).toEqual([]);
    expect(entitlements.some((e) => e.type === 'account')).toBe(false);
    expect(unreviewed).toEqual([
      expect.objectContaining({ adminIdentityId: 'adm-1', system: 'github' }),
    ]);
  });

  it('replaces a selected linked admin identity by its owner, once, and drops it when the owner is selected too', async () => {
    const { service, overview, identityService } = setup();
    overview.ownerOf.mockImplementation(async (id: string) =>
      id.startsWith('adm') ? { linked: true, ownerId: 'ada' } : { linked: false },
    );
    const admins: ProjectedIdentity[] = ['adm-1', 'adm-2'].map((id) => ({
      _id: id,
      email: `${id}@a.example`,
      employmentType: 'ADMIN_ACCOUNT',
    }));

    const alone = await service.subjects(admins, T);
    expect(alone.unreviewed).toEqual([]);
    expect(alone.subjects).toHaveLength(1);
    expect(alone.subjects[0]).toMatchObject({
      ownAccess: false,
      adminIdentityIds: ['adm-1', 'adm-2'],
      user: { _id: 'ada', email: 'ada@a.example' },
    });
    expect(identityService.findIdentityById).toHaveBeenCalledTimes(1);

    const withOwner = await service.subjects([ADA, ...admins], T);
    expect(withOwner.subjects).toEqual([{ user: ADA, ownAccess: true }]);
  });

  it('lists a linked admin identity without a live owner as unreviewed', async () => {
    const { service, overview } = setup();
    overview.ownerOf.mockResolvedValue({ linked: true });
    const result = await service.subjects(
      [{ _id: 'adm-9', email: 'adm9@a.example', employmentType: 'ADMIN_ACCOUNT' }],
      T,
    );
    expect(result.subjects).toEqual([]);
    expect(result.unreviewed).toEqual([
      {
        identityId: 'adm-9',
        adminIdentityId: 'adm-9',
        reason: 'Its owner is deleted or gone: offboard the admin identity.',
      },
    ]);
  });

  it('leaves a platform admin as it is', async () => {
    const { service, overview } = setup();
    const platform: ProjectedIdentity = {
      _id: 'pa-1',
      email: 'root@a.example',
      employmentType: 'ADMIN_ACCOUNT',
      sources: [{ sourceName: 'local-auth', externalId: 'u-1' }] as ProjectedIdentity['sources'],
    };
    const unlinked: ProjectedIdentity = {
      _id: 'x-1',
      email: 'x@a.example',
      employmentType: 'ADMIN_ACCOUNT',
    };
    const result = await service.subjects([platform, unlinked], T);
    expect(result.subjects).toEqual([
      { user: platform, ownAccess: true },
      { user: unlinked, ownAccess: true },
    ]);
    expect(overview.ownerOf).toHaveBeenCalledTimes(1);
    expect(overview.ownerOf).toHaveBeenCalledWith('x-1', T);
  });

  it('an overview that throws becomes one unreviewed entry for the person, and the next person is still gathered', async () => {
    const { service, overview } = setup();
    overview.forPerson.mockRejectedValueOnce(new Error('Mongo blew up for adm-ada@a.example'));
    const run = newAdminReviewRun();
    const first = await service.gather(ADA, T, run);
    expect(first.entitlements).toEqual([]);
    expect(first.unreviewed).toHaveLength(1);
    expect(first.unreviewed[0].identityId).toBe('ada');
    expect(first.unreviewed[0].adminIdentityId).toBeUndefined();
    expect(first.unreviewed[0].reason).not.toContain('adm-ada@a.example');
    const next = await service.gather({ ...ADA, _id: 'bob', email: 'bob@a.example' }, T, run);
    expect(next.entitlements).toHaveLength(2);
  });

  it('passes one map of failed systems through an activation, so a system that gave no answer is not read for the next person', async () => {
    const { service, overview } = setup();
    const run = newAdminReviewRun();
    await service.gather(ADA, T, run);
    await service.gather({ ...ADA, _id: 'bob' }, T, run, ['adm-7']);
    expect(overview.forPerson).toHaveBeenNthCalledWith(1, 'ada', T, {
      failedSystems: run.failedSystems,
    });
    expect(overview.forPerson).toHaveBeenNthCalledWith(2, 'bob', T, {
      only: ['adm-7'],
      failedSystems: run.failedSystems,
    });
  });

  it('gives the item to the first of manager, owner, creator and default reviewer who qualifies, and answers null when none does', async () => {
    const { service, findOne } = setup();
    const run = newAdminReviewRun();
    const ask = async (candidates: Array<string | undefined>, tier: string) =>
      (await service.reviewerFor(candidates, tier, 'ada@a.example', T, run))?.reviewerId ?? null;

    // The manager is an operator: the owner (policy-admin) gets a TIER_1 item
    expect(await ask(['mia@a.example', 'pat@a.example', 'sue@a.example'], 'TIER_1')).toBe(
      'pat@a.example',
    );
    // TIER_0: only the super-admin creator
    expect(await ask(['mia@a.example', 'pat@a.example', 'sue@a.example'], 'TIER_0')).toBe(
      'sue@a.example',
    );
    // The person never reviews their own admin account
    expect(
      await ask(['ada@a.example', undefined, 'unassigned@review.pending'], 'TIER_1'),
    ).toBeNull();
    // Lookups are remembered within the run
    const calls = findOne.mock.calls.length;
    await ask(['mia@a.example', 'pat@a.example'], 'TIER_1');
    expect(findOne.mock.calls.length).toBe(calls);
  });

  it('gathers untiered admin accounts and restricts reviewerFor to super-admin', async () => {
    const { service, overview } = setup();
    overview.forPerson.mockResolvedValueOnce(
      overviewOf({
        accounts: [
          {
            adminIdentityId: 'adm-untiered',
            systems: [{ system: 'entra-id', outcome: 'read' }],
            rows: [
              {
                system: 'entra-id',
                kind: 'directory-role',
                name: 'Helpdesk Administrator',
                nativeId: 'role-1',
                accountId: 'obj-adm',
                status: 'held',
                grantedBy: [],
                removable: true,
              },
            ],
          },
        ],
      }),
    );

    const { entitlements } = await service.gather(ADA, T, newAdminReviewRun());
    expect(entitlements).toEqual([
      expect.objectContaining({
        adminIdentityId: 'adm-untiered',
        type: 'admin-directory-role',
      }),
    ]);
    expect(entitlements[0].adminTier).toBeUndefined();

    const run = newAdminReviewRun();
    expect(
      await service.reviewerFor(
        ['mia@a.example', 'pat@a.example'],
        undefined,
        'ada@a.example',
        T,
        run,
      ),
    ).toBeNull();
    expect(
      (
        await service.reviewerFor(
          ['pat@a.example', 'sue@a.example'],
          undefined,
          'ada@a.example',
          T,
          run,
        )
      )?.reviewerId,
    ).toBe('sue@a.example');
  });
});
