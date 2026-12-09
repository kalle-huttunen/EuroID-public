/**
 * What a person's linked admin accounts are granted and hold, as
 * GET /api/v1/identity/:id/access/admin-accounts answers it (backend
 * shared/types/linked-admin-access.ts, LinkedAdminAccessOverviewService). The read is made in the
 * target systems when an operator asks and kept by the API until `nextReadAt`.
 */

/** How one row's system answered: held, not held after a read, or why it is not known. */
export type LinkedAdminAccessStatus = 'held' | 'not-held' | 'unreadable' | 'no-account';

export interface ILinkedAdminAccessRow {
  system: string;
  /** group, directory-role, administrative-unit, app-group, other-group, indirect-group, license */
  kind: string;
  name: string;
  nativeId?: string;
  accountId?: string;
  status: LinkedAdminAccessStatus;
  /** The person's policies that grant it to the tier; empty when none does. */
  grantedBy: string[];
  /** Whether an access review revoke can remove it through privileged access. */
  removable: boolean;
  reason?: string;
}

export interface ILinkedAdminSystemRead {
  system: string;
  outcome: 'read' | 'no-account' | 'unreadable' | 'not-read';
  reason?: string;
}

export interface ILinkedAdminAccountAccess {
  adminIdentityId: string;
  adminTier?: string;
  tierMissing?: string;
  systems: ILinkedAdminSystemRead[];
  rows: ILinkedAdminAccessRow[];
}

export interface ILinkedAdminAccessOverview {
  identityId: string;
  readAt: string;
  /** Until then the API answers the same read. */
  nextReadAt: string;
  accounts: ILinkedAdminAccountAccess[];
  /** Grants of a tier the person has no admin account for. */
  withoutAccount: Array<{
    adminTier: string;
    granted: Array<{ system: string; kind: string; name: string; grantedBy: string[] }>;
  }>;
}
