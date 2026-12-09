/**
 * What a recurring campaign carries forward from the previous one: the previous decision on the
 * same access of the same identity. The key names the identity, the system and the entitlement,
 * and for an entitlement of a linked admin account also that admin identity, so the person's own
 * item and the admin account's item of one group stay apart.
 */
import type { Model } from 'mongoose';
import type { ReviewCampaignDocument } from './schemas/review-campaign.schema';
import type { ReviewEntitlement, ReviewItemDocument } from './schemas/review-item.schema';

export type PreviousDecision = { decision: 'approved' | 'revoked'; decidedAt: Date };

/** The carry-forward key of an entitlement of an identity. */
export function carryForwardKey(
  identityId: string,
  entitlement: Pick<ReviewEntitlement, 'system' | 'nativeId' | 'name' | 'adminIdentityId'>,
): string {
  const key = `${identityId}:${entitlement.system}:${entitlement.nativeId || entitlement.name}`;
  return entitlement.adminIdentityId ? `${key}@${entitlement.adminIdentityId}` : key;
}

/** The previous campaign's decisions by carry-forward key; empty for a first campaign. */
export async function previousDecisions(
  itemModel: Model<ReviewItemDocument>,
  campaign: ReviewCampaignDocument,
): Promise<Map<string, PreviousDecision>> {
  const prevCampaignId = campaign.recurrence?.previousCampaignId;
  if (!prevCampaignId) return new Map();

  const prevItems = await itemModel.find({ campaignId: prevCampaignId }).lean().exec();

  const map = new Map<string, PreviousDecision>();
  for (const item of prevItems) {
    if (item.decision !== 'approved' && item.decision !== 'revoked') continue;
    const ent = item.entitlements?.[0];
    if (!ent || !item.decidedAt) continue;
    map.set(carryForwardKey(item.identityId, ent), {
      decision: item.decision,
      decidedAt: item.decidedAt,
    });
  }
  return map;
}
