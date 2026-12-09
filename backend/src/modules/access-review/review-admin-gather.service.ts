/**
 * Gathers linked-admin review items inside accessReviewWorkflow (FOLLOWUPS.md:7), keeping
 * synchronous campaign activation fast while still heartbeating through large campaigns.
 */
import { Inject, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import {
  accessReviewConfig,
  type AccessReviewConfig,
} from '@infrastructure/config/access-review.config';
import { heartbeat, heartbeatEvery } from '../../activities/activity-heartbeat';
import { EntitlementCatalogService } from '../entitlement-catalog/entitlement-catalog.service';
import { IdentityService } from '../identity/identity.service';
import { newAdminReviewRun, ReviewAdminAccessService } from './review-admin-access.service';
import { projectIdentity } from './review-campaign-identities';
import { inCampaignScope } from './review-campaign-scope';
import { previousDecisions } from './review-carry-forward';
import {
  catalogOwnerOf,
  createReviewItem,
  loadBatchLookups,
  managerOf,
} from './review-item-creation';
import { UndecidableAdminAccess } from './review-unreviewed';
import {
  CampaignStatus,
  ReviewCampaign,
  type ReviewCampaignDocument,
  type UnreviewedAccess,
} from './schemas/review-campaign.schema';
import {
  ReviewItem,
  type ReviewEntitlement,
  type ReviewItemDocument,
} from './schemas/review-item.schema';

const ADMIN_GATHER_HEARTBEAT_MS = 30_000;

@Injectable()
export class ReviewAdminGatherService {
  constructor(
    @InjectModel(ReviewCampaign.name)
    private readonly campaignModel: Model<ReviewCampaignDocument>,
    @InjectModel(ReviewItem.name)
    private readonly reviewItemModel: Model<ReviewItemDocument>,
    private readonly identityService: IdentityService,
    private readonly entitlementCatalog: EntitlementCatalogService,
    private readonly adminAccess: ReviewAdminAccessService,
    @Inject(accessReviewConfig.KEY) private readonly reviewConf: AccessReviewConfig,
  ) {}

  /**
   * Gathers admin-side review items for every person listed in `campaign.pendingAdminGather`,
   * atomically updating stats, unreviewed entries, and `pendingAdminGather` per person.
   */
  async gatherCampaignAdminItems(campaignId: string, tenantId: string): Promise<number> {
    const campaign = await this.campaignModel.findOne({ campaignId, tenantId }).exec();
    if (!campaign || campaign.status === CampaignStatus.CANCELLED) return 0;
    const targets = campaign.pendingAdminGather ?? [];
    if (targets.length === 0) return 0;

    const prevDecisionMap = await previousDecisions(this.reviewItemModel, campaign);
    const run = newAdminReviewRun();
    const inScope = (u: UnreviewedAccess) =>
      !u.system || inCampaignScope(u as never, campaign.scope);
    const stopHeartbeats = heartbeatEvery(ADMIN_GATHER_HEARTBEAT_MS);
    let totalCreated = 0;

    try {
      for (const target of targets) {
        const current = await this.campaignModel
          .findOne({ campaignId, tenantId })
          .select('status pendingAdminGather unreviewedAccess unreviewedAccessMore')
          .lean()
          .exec();
        if (!current || current.status === CampaignStatus.CANCELLED) break;
        if (!current.pendingAdminGather?.some((t) => t.identityId === target.identityId)) continue;

        heartbeat();
        const owner = await this.identityService.findIdentityById(target.identityId);
        if (!owner || owner.tenantId !== tenantId) {
          await this.campaignModel
            .updateOne(
              { campaignId, tenantId },
              { $pull: { pendingAdminGather: { identityId: target.identityId } } },
            )
            .exec();
          continue;
        }

        const user = projectIdentity(owner);
        const identityId = String(user._id ?? target.identityId);
        // Remove partial uncounted admin items from an earlier crashed attempt before reinserting
        await this.reviewItemModel
          .deleteMany({
            tenantId,
            campaignId,
            identityId,
            'entitlements.adminIdentityId': { $exists: true },
          })
          .exec();

        const admin = await this.adminAccess.gather(user, tenantId, run, target.adminIdentityIds);
        const scopedEntitlements = admin.entitlements.filter((e) =>
          inCampaignScope(e, campaign.scope),
        );
        const personUnreviewed: UnreviewedAccess[] = [...admin.unreviewed.filter(inScope)];
        const createdForPerson = await this.createPersonAdminItems(
          tenantId,
          campaign,
          user,
          scopedEntitlements,
          prevDecisionMap,
          run,
          personUnreviewed,
        );

        const settled = await this.recordPersonResult(
          campaignId,
          tenantId,
          identityId,
          createdForPerson,
          personUnreviewed,
        );
        if (!settled) {
          await this.reviewItemModel
            .deleteMany({
              tenantId,
              campaignId,
              identityId,
              'entitlements.adminIdentityId': { $exists: true },
            })
            .exec();
          break;
        }
        totalCreated += createdForPerson;
      }
    } finally {
      stopHeartbeats();
    }

    await this.campaignModel
      .updateOne(
        { campaignId, tenantId, pendingAdminGather: { $size: 0 } },
        { $unset: { pendingAdminGather: '' } },
      )
      .exec();

    return totalCreated;
  }

  private async createPersonAdminItems(
    tenantId: string,
    campaign: ReviewCampaignDocument,
    user: ReturnType<typeof projectIdentity>,
    entitlements: ReviewEntitlement[],
    prevDecisionMap: Awaited<ReturnType<typeof previousDecisions>>,
    run: ReturnType<typeof newAdminReviewRun>,
    unreviewedOut: UnreviewedAccess[],
  ): Promise<number> {
    if (entitlements.length === 0) return 0;
    const { catalogCache, managersByEmployeeId } = await loadBatchLookups(
      this.entitlementCatalog,
      this.identityService,
      [user],
      entitlements.map((entitlement) => ({ entitlement })),
    );
    const undecidable = new UndecidableAdminAccess();
    const identityId = user._id?.toString() || user.email;
    let created = 0;

    for (const entitlement of entitlements) {
      const reviewer = await this.adminAccess.reviewerFor(
        [
          managerOf(user, managersByEmployeeId),
          await catalogOwnerOf(this.entitlementCatalog, entitlement, catalogCache),
          campaign.createdBy,
          this.reviewConf.defaultReviewer,
        ],
        entitlement.adminTier,
        user.email,
        tenantId,
        run,
      );
      if (!reviewer) {
        undecidable.add(identityId, entitlement);
        continue;
      }
      await createReviewItem({
        reviewItemModel: this.reviewItemModel,
        tenantId,
        campaign,
        user,
        entitlement,
        reviewer,
        catalogCache,
        prevDecisionMap,
      });
      created++;
    }
    unreviewedOut.push(...undecidable.list());
    return created;
  }

  private async recordPersonResult(
    campaignId: string,
    tenantId: string,
    identityId: string,
    createdCount: number,
    newUnreviewed: UnreviewedAccess[],
  ): Promise<boolean> {
    const latest = await this.campaignModel
      .findOne({ campaignId, tenantId })
      .select('status unreviewedAccess')
      .lean()
      .exec();
    if (!latest || latest.status === CampaignStatus.CANCELLED) return false;

    const existingLen = latest.unreviewedAccess?.length ?? 0;
    const room = Math.max(0, this.reviewConf.unreviewedListMax - existingLen);
    const toPush = newUnreviewed.slice(0, room);
    const overflow = newUnreviewed.length - toPush.length;

    const inc: Record<string, number> = {};
    if (createdCount > 0) {
      inc['stats.totalItems'] = createdCount;
      inc['stats.pending'] = createdCount;
    }
    if (overflow > 0) {
      inc.unreviewedAccessMore = overflow;
    }

    const update: Record<string, unknown> = {
      $pull: { pendingAdminGather: { identityId } },
      ...(Object.keys(inc).length > 0 ? { $inc: inc } : {}),
      ...(toPush.length > 0 ? { $push: { unreviewedAccess: { $each: toPush } } } : {}),
    };

    const res = await this.campaignModel
      .updateOne(
        {
          campaignId,
          tenantId,
          status: { $ne: CampaignStatus.CANCELLED },
          'pendingAdminGather.identityId': identityId,
        },
        update,
      )
      .exec();
    return res.matchedCount > 0;
  }
}
