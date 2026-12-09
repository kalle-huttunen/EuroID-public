/**
 * Who may create a linked admin account of a tier by hand, and so who may start an onboarding run
 * that would create or grant to one: one rule for both, so they cannot drift.
 * - POST /privileged-access/:parentId/admin-accounts (PrivilegedAccessController) refuses a tier
 *   the caller's roles do not list.
 * - Onboarding (OnboardingTierCheckService) refuses a run a person starts when the person's
 *   current evaluation holds admin operations of such a tier.
 *
 * The roles are matched as the token carries them; super-admin is listed for every tier. A tier
 * no entry names (the manual route accepts none) needs super-admin.
 *
 * Pure and dependency-free.
 */
const ADMIN_TIER_ROLES: Readonly<Record<string, readonly string[]>> = {
  TIER_0: ['super-admin'],
  TIER_1: ['policy-admin', 'super-admin'],
  TIER_2: ['connector-admin', 'policy-admin', 'super-admin'],
};

const UNKNOWN_TIER_ROLES: readonly string[] = ['super-admin'];

/** The roles that may create an admin account of `tier` by hand. */
export function adminTierRoles(tier: string): readonly string[] {
  return ADMIN_TIER_ROLES[tier] ?? UNKNOWN_TIER_ROLES;
}

/** Whether roles that hold `roles` may create an admin account of `tier` by hand. */
export function mayCreateAdminTier(roles: readonly string[] | undefined, tier: string): boolean {
  const allowed = adminTierRoles(tier);
  return (roles ?? []).some((role) => allowed.includes(role));
}

/** "TIER_1 admin account creation requires the policy-admin or super-admin role." */
export function adminTierRefusal(tier: string): string {
  const roles = [...adminTierRoles(tier)];
  const last = roles.pop();
  const named = roles.length > 0 ? `${roles.join(', ')} or ${last}` : last;
  return `${tier} admin account creation requires the ${named} role.`;
}
