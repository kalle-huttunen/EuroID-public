/**
 * What a linked admin account holds in a target, as LinkedAdminHeldAccessService reads it. Types
 * only. The kinds are those a review entitlement of the person's own account has
 * (REVIEW_ENTITLEMENT_TYPES); an access review stores them with the prefix `admin-`
 * (admin-review-types.ts).
 */

/** The kind of a held entitlement, as the target answers it. */
export type AdminHeldKind =
  | 'group'
  | 'directory-role'
  | 'administrative-unit'
  | 'app-group'
  | 'other-group'
  | 'indirect-group';

export interface AdminHeldEntitlement {
  kind: AdminHeldKind;
  /** The id the target answers: Entra ID object or role definition id, AD DN, Okta or SCIM id. */
  nativeId: string;
  name?: string;
}

/**
 * The read of one admin account in one target.
 * - `read`: the account was found and its direct memberships and assignments listed in full.
 * - `no-account`: the target positively answered that the account does not exist.
 * - `unreadable`: anything else. `transport` marks a read that got no answer (the timeout, or a
 *   failure whose status isRetryableStatus calls retryable); a caller does not ask that target
 *   again in the same run.
 */
export type AdminHeldRead =
  | { outcome: 'read'; accountId: string; held: AdminHeldEntitlement[] }
  | { outcome: 'no-account'; reason: string }
  | { outcome: 'unreadable'; reason: string; transport?: true };

/** The status of one row of a person's admin side, from the read of its system. */
export type AdminAccessStatus = 'held' | 'not-held' | 'unreadable' | 'no-account';

/**
 * One entitlement of one linked admin account: one the policies grant its tier, one the account
 * holds, or both.
 */
export interface AdminAccessRow {
  system: string;
  /** An AdminHeldKind, or `license` for a license a policy grants. */
  kind: string;
  name: string;
  nativeId?: string;
  /** The admin account in the target, for a held row. */
  accountId?: string;
  status: AdminAccessStatus;
  /** The person's policies that grant it to this tier; empty when none does. */
  grantedBy: string[];
  /** Whether an access review revoke can remove it through privileged access. */
  removable: boolean;
  reason?: string;
}

/** How one system of an admin account was read (`not-read`: no connector reads memberships). */
export interface AdminSystemRead {
  system: string;
  outcome: 'read' | 'no-account' | 'unreadable' | 'not-read';
  reason?: string;
}

export interface AdminAccountAccess {
  adminIdentityId: string;
  adminTier?: string;
  tierMissing?: string;
  systems: AdminSystemRead[];
  rows: AdminAccessRow[];
}

/** What the policies grant a person's linked admin accounts and what the accounts hold. */
export interface AdminAccessOverview {
  identityId: string;
  readAt: string;
  accounts: AdminAccountAccess[];
  /** Grants of a tier the person has no live admin account for. */
  withoutAccount: Array<{
    adminTier: string;
    granted: Array<{ system: string; kind: string; name: string; grantedBy: string[] }>;
  }>;
}
