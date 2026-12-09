import { isValidObjectId, type Model } from 'mongoose';
import { UserStatus } from '@shared/dtos/standard-user.dto';
import type { IdentityDocument, LinkedAdminAccount } from '../identity/schemas/identity.schema';
import { NOT_DELETED } from '../identity/identity.constants';
import { ownsLinkedAdmin } from '../identity/linked-admin-identities';

/** Profile statuses that forbid any PAM account activation or active session. */
export const BLOCKED_PAM_STATUSES: ReadonlySet<string> = new Set([
  UserStatus.SUSPENDED,
  UserStatus.TERMINATED,
  UserStatus.DELETED,
]);

/** Shape required to evaluate whether an identity is blocked from PAM activation/session. */
export interface PamEligibilitySubject {
  deletedAt?: Date | null;
  controls?: { isLoginDisabled?: boolean } | null;
  profile?: { status?: string | null } | null;
}

/** Owned linked admin summary discovered from parentIdentityId and linkedAdminAccounts[]. */
export interface OwnedLinkedAdminRef {
  _id: unknown;
  adminTier?: string;
  parentIdentityId?: string | null;
}

/** True when an identity is deleted, login-disabled (kill switch), suspended, or terminated. */
export function isIdentityBlockedFromPam(identity?: PamEligibilitySubject | null): boolean {
  if (!identity || identity.deletedAt) return true;
  if (identity.controls?.isLoginDisabled === true) return true;
  const status = identity.profile?.status;
  return typeof status === 'string' && BLOCKED_PAM_STATUSES.has(status);
}

/**
 * Discovers all linked admin identities belonging to `ownerIdentityId` from both
 * `parentIdentityId` references and the owner's `linkedAdminAccounts[]` entries, skipping any
 * entry that points back to the owner or to an admin owned by another parent.
 */
export async function discoverOwnedLinkedAdmins(
  identityModel: Model<IdentityDocument>,
  ownerIdentityId: string,
  tenantId: string,
  options?: { includeDeleted?: boolean; linkedAccountsHint?: LinkedAdminAccount[] },
): Promise<OwnedLinkedAdminRef[]> {
  const deletedFilter = options?.includeDeleted ? {} : NOT_DELETED;
  let linkedEntries = options?.linkedAccountsHint;
  if (!linkedEntries) {
    const ownerDoc = await identityModel
      .findOne({ _id: ownerIdentityId, tenantId })
      .select('linkedAdminAccounts')
      .lean()
      .exec();
    linkedEntries = ownerDoc?.linkedAdminAccounts as LinkedAdminAccount[] | undefined;
  }

  const hintIds = (linkedEntries ?? [])
    .map((la) => la.identityId)
    .filter((id) => id !== ownerIdentityId && isValidObjectId(id));

  const queryFilter =
    hintIds.length > 0
      ? {
          tenantId,
          ...deletedFilter,
          $or: [{ parentIdentityId: ownerIdentityId }, { _id: { $in: hintIds } }],
        }
      : { tenantId, ...deletedFilter, parentIdentityId: ownerIdentityId };

  const candidates = (await identityModel
    .find(queryFilter)
    .select('_id adminTier parentIdentityId')
    .lean()
    .exec()) as unknown as OwnedLinkedAdminRef[];

  const unique = new Map<string, OwnedLinkedAdminRef>();
  for (const doc of candidates) {
    const id = String(doc._id);
    if (id === ownerIdentityId) continue;
    if (!ownsLinkedAdmin(doc, ownerIdentityId, linkedEntries)) continue;
    unique.set(id, doc);
  }
  return Array.from(unique.values());
}
