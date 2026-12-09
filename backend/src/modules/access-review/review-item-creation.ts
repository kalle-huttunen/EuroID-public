/**
 * Shared helpers for turning gathered review entitlements into persisted ReviewItem documents
 * (used by AccessReviewCampaignService for own-side access at activation and by
 * ReviewAdminGatherService for linked-admin access inside accessReviewWorkflow).
 */
import { randomUUID } from 'crypto';
import type { Model } from 'mongoose';
import type { EntitlementCatalogService } from '../entitlement-catalog/entitlement-catalog.service';
import type { IdentityService } from '../identity/identity.service';
import type { ProjectedIdentity } from './review-campaign-identities';
import { carryForwardKey, type PreviousDecision } from './review-carry-forward';
import type { ReviewCampaignDocument } from './schemas/review-campaign.schema';
import type { ReviewEntitlement, ReviewItemDocument } from './schemas/review-item.schema';

export type CatalogCacheEntry = { owner?: string; riskLevel: string };

/** The managerId to look up by employee id: set, not an email, and no managerEmail. */
export function managerEmployeeId(identity: {
  managerEmail?: string;
  managerId?: string;
}): string | undefined {
  const id = identity.managerId?.trim();
  return !identity.managerEmail && id && !id.includes('@') ? id : undefined;
}

/**
 * The manager who reviews: a reviewer is matched by the email they sign in with (decide), so a
 * managerId that is an HR employee id is the email of the live identity with that employee id;
 * none found (or two), and the owner or default reviewer gets the item.
 */
export function managerOf(
  identity: { managerEmail?: string; managerId?: string },
  managersByEmployeeId?: Map<string, string>,
): string | undefined {
  const employeeId = managerEmployeeId(identity);
  return (
    identity.managerEmail ||
    (employeeId ? managersByEmployeeId?.get(employeeId) : identity.managerId) ||
    undefined
  );
}

/** The entitlement's owner in the catalog, from the batch's cache when it is there. */
export async function catalogOwnerOf(
  entitlementCatalog: EntitlementCatalogService,
  entitlement: { system: string; nativeId?: string },
  catalogCache?: Map<string, CatalogCacheEntry>,
): Promise<string | undefined> {
  if (!entitlement.nativeId) return undefined;
  const cached = catalogCache?.get(`${entitlement.system}:${entitlement.nativeId}`);
  return (
    cached?.owner ??
    (await entitlementCatalog.getOwner(entitlement.system, entitlement.nativeId)) ??
    undefined
  );
}

/** Batch catalog entries and manager emails by HR employee id for a set of entitlements/users. */
export async function loadBatchLookups(
  entitlementCatalog: EntitlementCatalogService,
  identityService: IdentityService,
  users: ProjectedIdentity[],
  entitlements: Array<{ entitlement: ReviewEntitlement }>,
): Promise<{
  catalogCache: Map<string, CatalogCacheEntry>;
  managersByEmployeeId: Map<string, string>;
}> {
  const catalogPairs = entitlements
    .filter((e) => e.entitlement.nativeId)
    .map((e) => ({ system: e.entitlement.system, nativeId: e.entitlement.nativeId! }));
  const catalogCache = (await entitlementCatalog.getCatalogEntriesBatch(catalogPairs)) as Map<
    string,
    CatalogCacheEntry
  >;
  const employeeIds = [
    ...new Set(users.map((u) => managerEmployeeId(u)).filter((id): id is string => !!id)),
  ];
  const managersByEmployeeId = employeeIds.length
    ? await identityService.findEmailsByEmployeeIds(employeeIds)
    : new Map<string, string>();
  return { catalogCache, managersByEmployeeId };
}

/** Creates one pending ReviewItem document with catalog risk level and carry-forward decision. */
export async function createReviewItem(params: {
  reviewItemModel: Model<ReviewItemDocument>;
  tenantId: string;
  campaign: ReviewCampaignDocument;
  user: ProjectedIdentity;
  entitlement: ReviewEntitlement;
  reviewer: { reviewerId: string; isSelfReview: boolean };
  catalogCache: Map<string, CatalogCacheEntry>;
  prevDecisionMap: Map<string, PreviousDecision>;
}): Promise<void> {
  const {
    reviewItemModel,
    tenantId,
    campaign,
    user,
    entitlement,
    reviewer,
    catalogCache,
    prevDecisionMap,
  } = params;
  const identityId = user._id?.toString() || user.email;
  const identityName = [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email;

  const entWithRisk = { ...entitlement };
  if (entitlement.nativeId) {
    const cached = catalogCache.get(`${entitlement.system}:${entitlement.nativeId}`);
    if (cached?.riskLevel) entWithRisk.riskLevel = cached.riskLevel;
  }

  const prev = prevDecisionMap.get(carryForwardKey(identityId, entitlement));
  const itemData: Record<string, unknown> = {
    tenantId,
    itemId: randomUUID(),
    campaignId: campaign.campaignId,
    identityId,
    identityEmail: user.email,
    identityName,
    reviewerId: reviewer.reviewerId,
    entitlements: [entWithRisk],
    decision: 'pending',
    isSelfReview: reviewer.isSelfReview,
  };
  if (prev && (prev.decision === 'approved' || prev.decision === 'revoked')) {
    itemData.previousDecision = prev.decision === 'approved' ? 'APPROVED' : 'REVOKED';
    itemData.previousDecisionDate = prev.decidedAt;
    itemData.previousCampaignId = campaign.recurrence!.previousCampaignId;
  }

  await reviewItemModel.create(itemData);
}
