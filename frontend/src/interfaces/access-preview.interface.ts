/**
 * Access preview and re-evaluation of one identity (backend: modules/mover,
 * GET /identity/:id/access/preview, POST /identity/:id/access/re-evaluate).
 * The preview compares the current profile with the access baseline: the profile values the
 * identity's access was last applied with.
 */
import type { BaselineVerificationStatus } from './baseline-verification.interface';

/** One entitlement a re-evaluation would add or remove. */
export interface IAccessPreviewEntitlement {
  type: string;
  target: string;
  targetId: string;
  sourcePolicy?: string;
  /**
   * False for a change the mover does not apply: a system other than Entra ID, AD, Okta and SCIM,
   * or a kind of entitlement its connector does not change.
   */
  appliedByMover: boolean;
}

/**
 * A planned privileged removal the run would not send to a connector, per system, with the reason
 * the run reports it with: `no-account` (no admin account of the tier, or not provisioned there)
 * or `not-supported` (no connector removes it, or the system is no longer on the canvas).
 */
export interface IAccessPreviewNotRemoved {
  system: string;
  outcome: 'no-account' | 'not-supported';
  reason: string;
  entitlements: IAccessPreviewEntitlement[];
}

/**
 * The linked admin accounts' side of a re-evaluation, per tier and admin account, as the run
 * would apply it: what it would remove through a connector, what it would not remove and why,
 * what the profile newly justifies that it would not grant (a mover run grants no privileged
 * access), and whether the tier is left without policy access. `adminIdentityId` is absent when
 * the person has no admin account of the tier.
 */
export interface IAccessPreviewPrivileged {
  adminTier: string;
  adminIdentityId?: string;
  toRemove: IAccessPreviewEntitlement[];
  /** Absent from an older API. */
  notRemoved?: IAccessPreviewNotRemoved[];
  notGranted: IAccessPreviewEntitlement[];
  unjustified: boolean;
}

export interface IAccessPreview {
  identityId: string;
  /** When the baseline was last recorded (ISO); null when the identity has none. */
  baselineRecordedAt: string | null;
  /**
   * When a migration recorded the baseline from the profile of that day, without access being
   * applied, while it awaits the check (ISO); null otherwise.
   */
  baselineBackfilledAt?: string | null;
  /** How far the check of a backfilled baseline is; absent when it was never checked. */
  baselineVerification?: {
    status: BaselineVerificationStatus;
    /** Entitlements awaiting a decision. */
    findings: number;
    checkedAt: string;
  };
  /** Attributes that changed since access was last applied: baseline value, current value. */
  changes: Array<{ field: string; before: unknown; after: unknown }>;
  toAdd: IAccessPreviewEntitlement[];
  toRemove: IAccessPreviewEntitlement[];
  /** Target systems where the identity has an account (SYNCED once, also while in ERROR). */
  provisionedTargets: string[];
  canReevaluate: boolean;
  /** Why it cannot be re-evaluated, when canReevaluate is false. */
  blockedReason?: string;
  /** The linked admin accounts' side; empty without a baseline, absent from an older API. */
  privileged?: IAccessPreviewPrivileged[];
}

/** 202 answer of POST /identity/:id/access/re-evaluate. */
export interface IAccessReevaluation {
  workflowId: string;
  changedFields: string[];
}
