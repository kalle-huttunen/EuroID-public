/**
 * Deciding a review item (in-memory MongoDB, tenant plugin, the real AccessReviewItemService).
 *
 * Hunt 04 F14: decide read the item, checked it was pending, then saved it, so two decisions at
 * once both passed the check, the last write won and both emitted their event. The campaign
 * stats were a snapshot of every item written after each decision, so concurrent decisions could
 * leave them stale. Now the decision is a conditional update on a pending item (the second gets
 * 400), and the stats move by the one transition each decision made.
 */
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import mongoose, { Model } from 'mongoose';
import { closeTestDb, testDbUri } from '@testing/test-db';
import { tenantPlugin } from '@infrastructure/multi-tenancy/tenant.plugin';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import { TemporalClientProvider } from '@infrastructure/temporal/temporal-client.provider';
import {
  CampaignStatus,
  ReviewCampaign,
  ReviewCampaignDocument,
  ReviewCampaignSchema,
} from './schemas/review-campaign.schema';
import { ReviewItem, ReviewItemDocument, ReviewItemSchema } from './schemas/review-item.schema';
import { AccessReviewItemService } from './access-review-item.service';
import { Identity, IdentityDocument, IdentitySchema } from '../identity/schemas/identity.schema';
import { AdminTierChangeCheckService } from '../identity/admin-tier-change-check.service';
import type { AdminTierRequester } from '../identity/admin-tier-change-check.service';
import { AuditService } from '../audit/audit.service';

mongoose.plugin(tenantPlugin);

const A = 'tenant-a';
const REVIEWER = 'mia.manager@a.example';

describe('Access review: deciding an item (MongoDB)', () => {
  let moduleRef: TestingModule;
  let items: AccessReviewItemService;
  let campaignModel: Model<ReviewCampaignDocument>;
  let itemModel: Model<ReviewItemDocument>;
  const emit = jest.fn();
  const signal = jest.fn();
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  let identityModel: Model<IdentityDocument>;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(testDbUri()),
        MongooseModule.forFeature([
          { name: ReviewCampaign.name, schema: ReviewCampaignSchema },
          { name: ReviewItem.name, schema: ReviewItemSchema },
          { name: Identity.name, schema: IdentitySchema },
        ]),
      ],
      providers: [
        AccessReviewItemService,
        // The real tier check of an admin-side item, on the same database
        AdminTierChangeCheckService,
        { provide: AuditService, useValue: audit },
        { provide: DomainEventEmitterService, useValue: { emit } },
        {
          provide: TemporalClientProvider,
          useValue: { getClient: () => ({ workflow: { getHandle: () => ({ signal }) } }) },
        },
      ],
    }).compile();
    items = moduleRef.get(AccessReviewItemService);
    campaignModel = moduleRef.get(getModelToken(ReviewCampaign.name));
    itemModel = moduleRef.get(getModelToken(ReviewItem.name));
    identityModel = moduleRef.get(getModelToken(Identity.name));
  });

  beforeEach(async () => {
    emit.mockReset();
    signal.mockReset().mockResolvedValue(undefined);
    await campaignModel.deleteMany({}).setOptions({ skipTenantScope: true });
    await itemModel.deleteMany({}).setOptions({ skipTenantScope: true });
    await withTenantContext(A, async () => {
      await campaignModel.create({
        tenantId: A,
        campaignId: 'camp-1',
        name: 'Q4 review',
        scope: { type: 'all' },
        status: CampaignStatus.ACTIVE,
        createdBy: 'admin@a.example',
        deadline: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        workflowId: 'wf-1',
        stats: { totalItems: 3, approved: 0, revoked: 0, pending: 3, expired: 0 },
      });
      for (const itemId of ['item-1', 'item-2', 'item-3']) {
        await itemModel.create({
          tenantId: A,
          itemId,
          campaignId: 'camp-1',
          identityId: `id-${itemId}`,
          identityEmail: `${itemId}@a.example`,
          identityName: itemId,
          reviewerId: REVIEWER,
          entitlements: [{ system: 'entra-id', type: 'group', name: 'G' }],
          decision: 'pending',
        });
      }
    });
  });

  afterAll(async () => {
    await moduleRef.close();
    await closeTestDb();
  });

  const inA = <T>(fn: () => Promise<T>) => withTenantContext(A, fn) as Promise<T>;
  const stats = async () =>
    (
      await campaignModel
        .findOne({ campaignId: 'camp-1' })
        .setOptions({ skipTenantScope: true })
        .lean()
    )?.stats;

  it('two decisions on one item at once: one is recorded, the other gets 400', async () => {
    // Both decisions read the item as pending before either writes: each waits at the campaign
    // lookup (between the pending check and the write) until both got there
    let arrived = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => (release = resolve));
    const findCampaign = campaignModel.findOne.bind(campaignModel);
    const spy = jest.spyOn(campaignModel, 'findOne').mockImplementation(((
      ...args: Parameters<typeof campaignModel.findOne>
    ) => {
      const query = findCampaign(...args);
      return {
        exec: async () => {
          if (++arrived === 2) release();
          await bothRead;
          return query.exec();
        },
      };
    }) as never);

    const results = await Promise.allSettled([
      inA(() => items.decide('item-1', 'approved', REVIEWER)),
      inA(() => items.decide('item-1', 'revoked', REVIEWER, 'no longer needed')),
    ]);

    spy.mockRestore();

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason).toBeInstanceOf(BadRequestException);
    expect(emit).toHaveBeenCalledTimes(1);
    const item = await itemModel
      .findOne({ itemId: 'item-1' })
      .setOptions({ skipTenantScope: true });
    const won = (
      results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<ReviewItemDocument>
    ).value;
    expect(item?.decision).toBe(won.decision);
    expect(await stats()).toMatchObject({ totalItems: 3, pending: 2 });
  });

  it('decisions on different items at once all count in the stats', async () => {
    await Promise.all([
      inA(() => items.decide('item-1', 'approved', REVIEWER)),
      inA(() => items.decide('item-2', 'approved', REVIEWER)),
      inA(() => items.decide('item-3', 'revoked', REVIEWER, 'left the team')),
    ]);

    expect(await stats()).toMatchObject({
      totalItems: 3,
      approved: 2,
      revoked: 1,
      pending: 0,
      expired: 0,
    });
    expect(signal).toHaveBeenCalledTimes(3);
  });

  describe('an item of a linked admin account (admin-side)', () => {
    const as = (...roles: string[]): AdminTierRequester => ({ email: REVIEWER, sub: 'u-1', roles });
    let adminId: string;

    beforeEach(async () => {
      audit.log.mockClear();
      await identityModel.deleteMany({}).setOptions({ skipTenantScope: true });
      adminId = await inA(async () => {
        const person = await identityModel.create({
          tenantId: A,
          sources: [],
          profile: { firstName: 'Ada', lastName: 'L', email: 'ada@a.example' },
        });
        const admin = await identityModel.create({
          tenantId: A,
          sources: [],
          parentIdentityId: String(person._id),
          adminTier: 'TIER_1',
          profile: {
            firstName: 'Ada',
            lastName: 'L',
            email: 'adm-ada@a.example',
            employmentType: 'ADMIN_ACCOUNT',
            sourceSystem: 'euroid-pam',
          },
        });
        return String(admin._id);
      });
    });

    const adminItem = (
      itemId: string,
      over: Record<string, unknown> = {},
      ent: Record<string, unknown> = {},
    ) =>
      inA(() =>
        itemModel.create({
          tenantId: A,
          itemId,
          campaignId: 'camp-1',
          identityId: 'id-ada',
          identityEmail: 'ada@a.example',
          identityName: 'Ada',
          reviewerId: REVIEWER,
          entitlements: [
            {
              system: 'entra-id',
              type: 'admin-group',
              name: 'Finance Admins',
              nativeId: 'g-1',
              accountId: 'obj-adm',
              adminIdentityId: adminId,
              adminTier: 'TIER_1',
              ...ent,
            },
          ],
          decision: 'pending',
          ...over,
        }),
      );
    const decision = (
      itemId: string,
      requester: AdminTierRequester,
      verdict: 'approved' | 'revoked' = 'approved',
    ) =>
      inA(() =>
        items.decide(
          itemId,
          verdict,
          REVIEWER,
          verdict === 'revoked' ? 'Not needed' : undefined,
          requester,
        ),
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
    const decisionOf = async (itemId: string) =>
      (await itemModel.findOne({ itemId }).setOptions({ skipTenantScope: true }).lean())?.decision;

    it('an admin-side item is refused for its reviewer without a role of the stored tier: 403 naming the tier and the role, the item stays pending, the refusal is audited', async () => {
      await adminItem('adm-1');

      for (const verdict of ['approved', 'revoked'] as const) {
        const error = await decision('adm-1', as('operator'), verdict);
        expect(error).toBeInstanceOf(ForbiddenException);
        expect((error as Error).message).toContain('TIER_1 admin account');
        expect((error as Error).message).toContain('policy-admin or super-admin');
      }
      expect(await decisionOf('adm-1')).toBe('pending');
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'ADMIN_ACCOUNT_CHANGE_REFUSED', resourceId: adminId }),
      );
      expect(emit).not.toHaveBeenCalled();
    });

    it('the stored tier is checked although the admin identity is gone: an operator gets 403, never a decision', async () => {
      await adminItem('adm-1', {}, { adminIdentityId: '64b7f0c2a1b2c3d4e5f60999' });

      const error = await decision('adm-1', as('operator'));

      expect(error).toBeInstanceOf(ForbiddenException);
      expect(await decisionOf('adm-1')).toBe('pending');
    });

    it('a gone or unlinked admin identity is refused for a super-admin too (409), and the item stays pending', async () => {
      const ordinary = await inA(async () =>
        String(
          (
            await identityModel.create({
              tenantId: A,
              sources: [],
              profile: { firstName: 'Bob', lastName: 'B', email: 'bob@a.example' },
            })
          )._id,
        ),
      );
      await adminItem('gone', {}, { adminIdentityId: '64b7f0c2a1b2c3d4e5f60999' });
      await adminItem('unlinked', {}, { adminIdentityId: ordinary });
      await identityModel
        .updateOne({ _id: adminId }, { $set: { deletedAt: new Date() } })
        .setOptions({ skipTenantScope: true });
      await adminItem('deleted');

      for (const itemId of ['gone', 'unlinked', 'deleted']) {
        const error = await decision(itemId, as('super-admin'));
        expect(error).toBeInstanceOf(ConflictException);
        expect(await decisionOf(itemId)).toBe('pending');
      }
    });

    it('the stricter tier wins: a TIER_1 item whose admin identity is TIER_0 now needs super-admin', async () => {
      await identityModel
        .updateOne({ _id: adminId }, { $set: { adminTier: 'TIER_0' } })
        .setOptions({ skipTenantScope: true });
      await adminItem('adm-1');

      const error = await decision('adm-1', as('policy-admin'));
      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as Error).message).toContain('TIER_0 admin account');
      expect(await decisionOf('adm-1')).toBe('pending');

      await expect(decision('adm-1', as('super-admin'))).resolves.toBeUndefined();
      expect(await decisionOf('adm-1')).toBe('approved');
    });

    it('a reviewer whose role may create both tiers approves it, and revokes it with a justification', async () => {
      await adminItem('adm-1');
      await adminItem('adm-2');

      await expect(decision('adm-1', as('policy-admin'))).resolves.toBeUndefined();
      await expect(decision('adm-2', as('policy-admin'), 'revoked')).resolves.toBeUndefined();

      expect(await decisionOf('adm-1')).toBe('approved');
      expect(await decisionOf('adm-2')).toBe('revoked');
    });

    it("an item of the person's own access is decided as before, whatever the reviewer's role", async () => {
      const error = await decision('item-1', as('viewer'));

      expect(error).toBeUndefined();
      expect(await decisionOf('item-1')).toBe('approved');
      expect(audit.log).not.toHaveBeenCalled();
    });

    it('the person cannot decide an item of their own admin account, also when the item is stored as a self-review', async () => {
      await adminItem('own', { identityEmail: REVIEWER, isSelfReview: true });

      const error = await decision('own', as('super-admin'));

      expect(error).toBeInstanceOf(ForbiddenException);
      expect(await decisionOf('own')).toBe('pending');
    });
  });
});
