/**
 * The access a campaign's activation did not put up for review (pure): the entries of the
 * admin-side entitlements no qualified reviewer could be assigned to, counted per person, admin
 * identity and system, and the campaign fields the list is stored in (at most
 * ACCESS_REVIEW_UNREVIEWED_LIST_MAX entries, and how many more there were).
 */
import type { ReviewCampaign, UnreviewedAccess } from './schemas/review-campaign.schema';
import type { ReviewEntitlement } from './schemas/review-item.schema';

/** Admin-side entitlements no reviewer may decide, per person, admin identity and system. */
export class UndecidableAdminAccess {
  private readonly entries = new Map<string, { entry: UnreviewedAccess; count: number }>();

  add(identityId: string, entitlement: ReviewEntitlement): void {
    const key = `${identityId}|${entitlement.adminIdentityId}|${entitlement.system}`;
    const known = this.entries.get(key);
    if (known) {
      known.count++;
      return;
    }
    const entry: UnreviewedAccess = {
      identityId,
      adminIdentityId: entitlement.adminIdentityId,
      ...(entitlement.adminTier ? { adminTier: entitlement.adminTier } : {}),
      system: entitlement.system,
      reason: '',
    };
    this.entries.set(key, { entry, count: 1 });
  }

  /** One entry per person, admin identity and system, with the number of entitlements. */
  list(): UnreviewedAccess[] {
    return [...this.entries.values()].map(({ entry, count }) => ({
      ...entry,
      reason:
        `No reviewer whose role may create ${entry.adminTier ?? 'its tier'} could be ` +
        `assigned: ${count === 1 ? '1 entitlement was' : `${count} entitlements were`} not put ` +
        'up for review.',
    }));
  }
}

/** The campaign fields of the list; none when everything was put up for review. */
export function unreviewedFields(
  unreviewed: UnreviewedAccess[],
  max: number,
): Pick<ReviewCampaign, 'unreviewedAccess' | 'unreviewedAccessMore'> {
  if (unreviewed.length === 0) return {};
  const more = unreviewed.length - max;
  return {
    unreviewedAccess: unreviewed.slice(0, max),
    ...(more > 0 ? { unreviewedAccessMore: more } : {}),
  };
}
