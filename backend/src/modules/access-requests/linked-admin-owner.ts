import type { IIdentityQueryPort } from '@shared/interfaces/identity-query.port';

export interface LinkedAdminOwnerInfo {
  ownerId: string;
  ownerEmail?: string;
}

function readEmail(identity: Record<string, unknown> | null | undefined): string | undefined {
  if (!identity) return undefined;
  const profile = (identity.profile ?? identity) as Record<string, unknown>;
  if (typeof profile?.email === 'string') return profile.email;
  return typeof identity.email === 'string' ? identity.email : undefined;
}

/**
 * Resolves the human owner of `targetIdentityId` whenever `targetIdentityId` refers to a linked
 * admin identity (via `parentIdentityId` or a parent's `linkedAdminAccounts[]`), else undefined.
 */
export async function resolveLinkedAdminOwner(
  identityQuery: IIdentityQueryPort,
  targetIdentityId?: string | null,
  loadedTarget?: Record<string, unknown> | null,
): Promise<LinkedAdminOwnerInfo | undefined> {
  if (!targetIdentityId) return undefined;
  const target = loadedTarget ?? (await identityQuery.findById(targetIdentityId));
  if (!target) return undefined;

  const directParentId = target.parentIdentityId ? String(target.parentIdentityId) : undefined;
  if (directParentId && directParentId !== targetIdentityId) {
    const owner = await identityQuery.findById(directParentId);
    return { ownerId: directParentId, ownerEmail: readEmail(owner) };
  }

  const profile = (target.profile ?? target) as Record<string, unknown>;
  if (
    profile.employmentType === 'ADMIN_ACCOUNT' &&
    typeof identityQuery.findAllPaginated === 'function'
  ) {
    const [owners] = await identityQuery.findAllPaginated(0, 5, {
      trustedFilter: true,
      filter: { 'linkedAdminAccounts.identityId': targetIdentityId },
    });
    const candidates = owners.filter((o) => String(o._id) !== targetIdentityId);
    if (candidates.length === 1) {
      return { ownerId: String(candidates[0]._id), ownerEmail: readEmail(candidates[0]) };
    }
  }
  return undefined;
}
