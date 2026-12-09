/**
 * Admin tier role rules matching backend `privileged-access/admin-tier-roles.ts`.
 * Pure and dependency-free.
 */
export const ADMIN_TIERS = ['TIER_0', 'TIER_1', 'TIER_2'] as const;
export type AdminTier = (typeof ADMIN_TIERS)[number];

const ADMIN_TIER_ROLES: Readonly<Record<string, readonly string[]>> = {
  TIER_0: ['super-admin'],
  TIER_1: ['policy-admin', 'super-admin'],
  TIER_2: ['connector-admin', 'policy-admin', 'super-admin'],
};

const UNKNOWN_TIER_ROLES: readonly string[] = ['super-admin'];

export function adminTierRoles(tier: string | undefined): readonly string[] {
  return (tier ? ADMIN_TIER_ROLES[tier] : undefined) ?? UNKNOWN_TIER_ROLES;
}

export function mayCreateAdminTier(
  roles: readonly string[] | undefined,
  tier: string | undefined,
): boolean {
  const allowed = adminTierRoles(tier);
  return (roles ?? []).some((role) => allowed.includes(role));
}
