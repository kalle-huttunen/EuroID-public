/**
 * The overdue escalation of an access review item of a linked admin account (in-memory MongoDB,
 * the real AccessReviewActivities and console users). Such an item moves only to a target whose
 * console role may create its tier, who is no other person than a reviewer may be; otherwise it
 * stays with its reviewer. An item of the person's own access moves as before.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import mongoose, { Model } from 'mongoose';
import { closeTestDb, testDbUri } from '@testing/test-db';
import { tenantPlugin } from '@infrastructure/multi-tenancy/tenant.plugin';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import { DomainEventType } from '@infrastructure/events/event-types';
import {
  CampaignStatus,
  ReviewCampaign,
  ReviewCampaignDocument,
  ReviewCampaignSchema,
} from '../modules/access-review/schemas/review-campaign.schema';
import {
  ReviewItem,
  ReviewItemDocument,
  ReviewItemSchema,
} from '../modules/access-review/schemas/review-item.schema';
import {
  AdminUser,
  AdminUserDocument,
  AdminUserSchema,
} from '../modules/auth/schemas/admin-user.schema';
import { IdentityService } from '../modules/identity/identity.service';
import { EntraService } from '../modules/connectors/entra-connector/entra.service';
import { AccessReviewActivities } from './access-review.activities';

mongoose.plugin(tenantPlugin);

const A = 'tenant-a';
const REVIEWER = 'rita@a.example';
const PERSON = 'ada@a.example';

describe('Access review escalation of an admin-side item (MongoDB)', () => {
  let moduleRef: TestingModule;
  let activities: AccessReviewActivities;
  let campaignModel: Model<ReviewCampaignDocument>;
  let itemModel: Model<ReviewItemDocument>;
  let adminUsers: Model<AdminUserDocument>;
  const emit = jest.fn();

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(testDbUri()),
        MongooseModule.forFeature([
          { name: ReviewCampaign.name, schema: ReviewCampaignSchema },
          { name: ReviewItem.name, schema: ReviewItemSchema },
          { name: AdminUser.name, schema: AdminUserSchema },
        ]),
      ],
      providers: [
        AccessReviewActivities,
        { provide: EntraService, useValue: {} },
        { provide: IdentityService, useValue: { findByEmail: jest.fn(async () => null) } },
        { provide: DomainEventEmitterService, useValue: { emit } },
      ],
    }).compile();
    activities = moduleRef.get(AccessReviewActivities);
    campaignModel = moduleRef.get(getModelToken(ReviewCampaign.name));
    itemModel = moduleRef.get(getModelToken(ReviewItem.name));
    adminUsers = moduleRef.get(getModelToken(AdminUser.name));
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    emit.mockReset();
    for (const model of [campaignModel, itemModel, adminUsers] as Array<Model<unknown>>) {
      await model.deleteMany({}).setOptions({ skipTenantScope: true });
    }
    await adminUsers.create([
      { email: 'pat@a.example', name: 'Pat', role: 'policy-admin', tenantId: A, passwordHash: 'x' },
      { email: 'mia@a.example', name: 'Mia', role: 'operator', tenantId: A, passwordHash: 'x' },
      { email: PERSON, name: 'Ada', role: 'super-admin', tenantId: A, passwordHash: 'x' },
      {
        email: 'sue@b.example',
        name: 'Sue',
        role: 'super-admin',
        tenantId: 'tenant-b',
        passwordHash: 'x',
      },
    ]);
  });

  afterAll(async () => {
    await moduleRef.close();
    await closeTestDb();
  });

  /** A campaign that escalates to its creator after a day, and one overdue item. */
  async function overdue(createdBy: string, adminSide: boolean): Promise<void> {
    await withTenantContext(A, async () => {
      await campaignModel.create({
        tenantId: A,
        campaignId: 'camp-1',
        name: 'Q4 review',
        scope: { type: 'all' },
        status: CampaignStatus.ACTIVE,
        createdBy,
        deadline: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        escalation: { enabled: true, escalateAfterDays: 1, escalateTo: 'ADMIN' },
      });
      await itemModel.create({
        tenantId: A,
        itemId: 'item-1',
        campaignId: 'camp-1',
        identityId: 'id-ada',
        identityEmail: PERSON,
        identityName: 'Ada',
        reviewerId: REVIEWER,
        entitlements: [
          adminSide
            ? {
                system: 'entra-id',
                type: 'admin-group',
                name: 'Finance Admins',
                nativeId: 'g-1',
                adminIdentityId: '64b7f0c2a1b2c3d4e5f60002',
                adminTier: 'TIER_1',
              }
            : { system: 'entra-id', type: 'group', name: 'Finance', nativeId: 'g-2' },
        ],
        decision: 'pending',
      });
    });
    await itemModel.collection.updateMany(
      {},
      { $set: { createdAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) } },
    );
  }

  const escalate = () => activities.checkAndEscalateOverdue('camp-1', A, 'corr-1');
  const reviewerOf = async () =>
    (await itemModel.findOne({ itemId: 'item-1' }).setOptions({ skipTenantScope: true }).lean())
      ?.reviewerId;

  it('moves an overdue admin-side item to a target whose role may create the tier', async () => {
    await overdue('pat@a.example', true);

    expect(await escalate()).toBe(1);

    expect(await reviewerOf()).toBe('pat@a.example');
    expect(emit).toHaveBeenCalledWith(
      DomainEventType.ACCESS_REVIEW_ESCALATED,
      'item-1',
      expect.objectContaining({ itemId: 'item-1' }),
    );
  });

  it.each([
    ['whose role may not create the tier', 'mia@a.example'],
    ['who is the person', PERSON],
    ['who is no console user of the tenant', 'sue@b.example'],
  ])('leaves it with its reviewer when the target is one %s', async (_label, createdBy) => {
    await overdue(createdBy, true);

    expect(await escalate()).toBe(0);

    expect(await reviewerOf()).toBe(REVIEWER);
    expect(emit).not.toHaveBeenCalled();
  });

  it("moves an overdue item of the person's own access as before", async () => {
    await overdue('mia@a.example', false);

    expect(await escalate()).toBe(1);

    expect(await reviewerOf()).toBe('mia@a.example');
  });

  it('refuses self-review escalation and skips already decided items on non-admin items (P5-25)', async () => {
    await overdue(PERSON, false);
    expect(await escalate()).toBe(0);
    expect(await reviewerOf()).toBe(REVIEWER);
    expect(emit).not.toHaveBeenCalled();

    // Clear and seed fresh campaign for concurrent decision race
    await campaignModel.deleteMany({}).setOptions({ skipTenantScope: true });
    await itemModel.deleteMany({}).setOptions({ skipTenantScope: true });
    await overdue('mia@a.example', false);
    await itemModel
      .updateOne({ itemId: 'item-1' }, { $set: { decision: 'approved' } })
      .setOptions({ skipTenantScope: true })
      .exec();
    // Stale read still returns it as 'pending' once: updateOne must still require decision:'pending'
    jest.spyOn(itemModel, 'find').mockReturnValueOnce({
      exec: async () => [
        {
          itemId: 'item-1',
          campaignId: 'camp-1',
          identityId: 'id-ada',
          identityEmail: PERSON,
          reviewerId: REVIEWER,
          entitlements: [],
          decision: 'pending',
        },
      ],
    } as never);
    expect(await escalate()).toBe(0);
    expect(await reviewerOf()).toBe(REVIEWER);
    expect(emit).not.toHaveBeenCalled();
  });
});
