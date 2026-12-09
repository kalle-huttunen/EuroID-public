/**
 * The check of access baselines a migration backfilled (backend: modules/mover,
 * BaselineVerificationController, GET /movers/baseline-verification, POST .../run,
 * POST .../:identityId/decide; policy-admin). The check reads which entitlements an active
 * policy grants to somebody and this person's profile does not, held by the account; a
 * policy-admin decides per identity which of them to remove.
 */

export type BaselineVerificationStatus =
  | 'pending-review'
  | 'incomplete'
  | 'skipped'
  | 'removing'
  | 'verified';

/** One entitlement the account holds that the current profile's policies do not grant. */
export interface IBaselineFinding {
  /** The target system's name on the canvas. */
  system: string;
  connector: 'entra' | 'ad' | 'okta' | 'scim';
  type: 'group' | 'role' | 'license' | string;
  /** The id the granting policy names. */
  targetId: string;
  /** The id the target answered: what a removal names. */
  nativeId: string;
  name?: string;
  /** The active policy that grants it to somebody. */
  sourcePolicy?: string;
  /** Why EuroID may be unable to remove it. */
  note?: string;
}

/** A finding as a decision names it. */
export interface IBaselineFindingRef {
  system: string;
  type: string;
  nativeId: string;
}

/** A system, or one entitlement of it, the check could not read. */
export interface IBaselineUnchecked {
  system: string;
  reason: string;
}

export interface IBaselineVerificationItem {
  identityId: string;
  displayName: string;
  email?: string;
  status: BaselineVerificationStatus;
  /** Why it was not checked, or why the last removal left findings open. */
  reason?: string;
  findings: IBaselineFinding[];
  unchecked: IBaselineUnchecked[];
  /** Findings a person kept: they no longer block verification. */
  kept: IBaselineFindingRef[];
  checkedAt: string;
  lastRemoval?: {
    at: string;
    workflowId: string;
    removed: IBaselineFindingRef[];
    failures: IBaselineUnchecked[];
  };
}

/** GET /movers/baseline-verification */
export interface IBaselineVerificationOverview {
  /** Live identities whose backfilled baseline has not been verified. */
  unverified: number;
  /** Records per status. */
  counts: Partial<Record<BaselineVerificationStatus, number>>;
  /** Whether the check runs now; null when the server cannot tell. */
  running: boolean | null;
  items: IBaselineVerificationItem[];
  total: number;
}
