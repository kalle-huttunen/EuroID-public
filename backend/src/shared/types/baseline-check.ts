/**
 * The check of a backfilled access baseline (migration 20261129000000-access-baseline-backfill):
 * which entitlements that an active policy can grant the account really holds while the current
 * profile's policies do not grant them. Types only: the check's workflows, its activities and
 * its store import them. History carries identity ids, system names, entitlement ids and names,
 * policy names and masked failure reasons, and no email or name of the identity.
 */
import type { MoverConnector } from './mover';
import type { RequestGrant } from '../utils/entitlement-delta';

/** An entitlement an active policy grants and the profile's policies do not, or one they grant. */
export interface BaselineCandidate {
  type: string;
  /** The id the policy names: a GUID, a display name, a DN or a target's group id. */
  targetId: string;
  sourcePolicy?: string;
}

/** What the check asks one target system. */
export interface BaselineSystemPlan {
  /** The system's name on the canvas. */
  system: string;
  connector: MoverConnector;
  candidates: BaselineCandidate[];
  /** What the profile's policies grant in this system, for the filter after the read. */
  justified: BaselineCandidate[];
}

/** A system, or one candidate of it, that the check could not read; the baseline stays unverified. */
export interface BaselineUnchecked {
  system: string;
  reason: string;
}

/**
 * - check: read the planned systems (`unchecked`: provisioned systems the check cannot read)
 * - skip: the identity is not checked (`reason`); its marker stays
 * - gone: the identity is gone or its baseline is no longer backfilled
 */
export type BaselineCheckPlan =
  | {
      outcome: 'check';
      systems: BaselineSystemPlan[];
      unchecked: BaselineUnchecked[];
      requestGrants: RequestGrant[];
    }
  | { outcome: 'skip'; reason: string }
  | { outcome: 'gone' };

/** One connector's read for one identity. Ids only: the activity reads the identity itself. */
export interface HeldAccessTask {
  identityId: string;
  connector: MoverConnector;
  candidates: BaselineCandidate[];
}

/**
 * The reader's answer, a subset of the task's candidates. `held`: the candidates the account
 * holds, with the target's own id (`nativeId`) and display name. `unreadable`: candidates whose
 * holding the target could not answer (a display name two groups share).
 */
export interface HeldAccessResult {
  held: Array<{ type: string; targetId: string; nativeId: string; name?: string; note?: string }>;
  unreadable: Array<{ targetId: string; reason: string }>;
}

/** An entitlement the account holds that the current profile's policies do not grant. */
export interface BaselineFinding {
  system: string;
  connector: MoverConnector;
  type: string;
  /** The id the granting policy names. */
  targetId: string;
  /** The id the target answered for it: what a removal changes. */
  nativeId: string;
  name?: string;
  sourcePolicy?: string;
  /** Why EuroID may be unable to remove it (an Okta group that is no OKTA_GROUP). */
  note?: string;
}

/** One finding as a decision names it. */
export interface FindingRef {
  system: string;
  type: string;
  nativeId: string;
}

export interface BaselineCheckResult {
  findings: BaselineFinding[];
  unchecked: BaselineUnchecked[];
}

/** What a removal workflow hands to the settle step. */
export interface BaselineRemovalOutcome {
  /** null when the pipeline guard stopped the removal before the check. */
  plan: BaselineCheckPlan | null;
  /** The fresh check; null when there was none (pipeline guard, a gone or skipped plan). */
  fresh: BaselineCheckResult | null;
  removed: FindingRef[];
  keep: FindingRef[];
  failures: BaselineUnchecked[];
  decidedBy: string;
}

/**
 * - pending-review: findings wait for a person
 * - incomplete: nothing open, but a system could not be read
 * - skipped: the identity is not checked (a service or admin account, an inactive identity, a
 *   tenant without an active policy)
 * - removing: a decision is being applied
 * - verified: nothing is held beyond the profile, or every finding was removed or kept
 */
export type BaselineVerificationStatus =
  | 'pending-review'
  | 'incomplete'
  | 'skipped'
  | 'removing'
  | 'verified';

/** How a baseline was verified: nothing was held, a decision removed something, or kept all. */
export type BaselineVerifiedAs = 'nothing-held' | 'removed' | 'kept';
