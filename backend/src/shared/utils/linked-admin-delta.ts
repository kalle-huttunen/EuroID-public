/**
 * The privileged side of a move, pure and dependency-free: the mover workflow imports it
 * (Temporal bundles it into the workflow sandbox), and the planner activity and the access
 * preview use the same functions.
 *
 * - linkedAdminDelta: what the policies granted a linked admin account for the previous profile
 *   and no longer grant (removals), and what the current profile newly justifies (never granted
 *   by a mover run), per admin tier. Every removal is one of the previous side's `add`
 *   operations, so nothing that no policy granted can be a removal.
 * - linkedAdminSteps: per active target system, the removal task of one tier's admin account or
 *   the result reported without a target call.
 * System names are compared with sameSystem: `entra` and `entra-id` are one system.
 */
import {
  computeEntitlementDelta,
  moverSystemPlan,
  operationsForSystem,
  type EntitlementOperation,
} from './entitlement-delta';
import { sameSystem } from './normalize-system-name';
import type {
  MoverAccessOperation,
  MoverConnector,
  MoverLinkedAdminPlan,
  MoverLinkedAdminTier,
  MoverPolicyOperation,
  MoverSystemResult,
} from '../types/mover';

/** A policy operation of `adminOperations`: its tier, when the PAM split gave one. */
export type AdminOp = EntitlementOperation & { adminTier?: string };

/** The tier of an admin operation without one, as onboarding counts it. */
const DEFAULT_ADMIN_TIER = 'TIER_1';

const NOT_REMOVED_BY_MOVER =
  'The mover removes groups, directory roles and licenses in Entra ID and groups in ' +
  'Active Directory, Okta and SCIM, nothing else.';
const NOT_ON_CANVAS =
  'This system is not an active target on the canvas, so EuroID cannot change the account there.';
const NOT_PROVISIONED = 'The admin account is not provisioned to this system.';
const noAdminAccount = (adminTier: string) => `The person has no live ${adminTier} admin account.`;

/** One active system's part of a tier's removal. */
export interface LinkedAdminStep {
  system: string;
  /** What the system's connector removes from the admin account, when there is something. */
  task?: { connector: MoverConnector; operations: MoverAccessOperation[] };
  /** Entitlement ids of the task's operations. */
  removed: string[];
  /** Results reported without a target call (no-account, not-supported). */
  reported: MoverSystemResult[];
}

export interface LinkedAdminTierDelta {
  adminTier: string;
  toRemove: MoverPolicyOperation[];
  notGranted: MoverPolicyOperation[];
  justified: number;
}

const tierOf = (op: AdminOp) => op.adminTier ?? DEFAULT_ADMIN_TIER;
const keyOf = (op: EntitlementOperation) => `${op.type}|${op.target}|${op.targetId}`;

/** What history keeps of a policy operation: no params (they are the policy's configuration). */
const entitlementOf = (op: EntitlementOperation): MoverPolicyOperation => ({
  type: op.type,
  action: op.action,
  target: op.target,
  targetId: op.targetId,
  ...(op.sourcePolicy ? { sourcePolicy: op.sourcePolicy } : {}),
});

/**
 * computeEntitlementDelta of the two sides' admin operations, split by tier: only tiers with a
 * removal or a newly justified entitlement, in name order. `justified` counts the distinct
 * entitlements the current side grants in the tier.
 */
export function linkedAdminDelta(previous: AdminOp[], current: AdminOp[]): LinkedAdminTierDelta[] {
  const delta = computeEntitlementDelta(previous, current);
  const tiers = [...new Set([...delta.toRemove, ...delta.toAdd].map(tierOf))].sort();
  return tiers.map((adminTier) => ({
    adminTier,
    toRemove: delta.toRemove.filter((op) => tierOf(op) === adminTier).map(entitlementOf),
    notGranted: delta.toAdd.filter((op) => tierOf(op) === adminTier).map(entitlementOf),
    justified: new Set(
      current.filter((op) => op.action === 'add' && tierOf(op) === adminTier).map(keyOf),
    ).size,
  }));
}

/** Whether the plan has a removal or a newly justified entitlement to put on record. */
export function hasLinkedAdminWork(plan: MoverLinkedAdminPlan): boolean {
  return plan.tiers.some((t) => t.toRemove.length > 0 || t.notGranted.length > 0);
}

/**
 * The privileged removals the plan names, per admin account (the run's `removed` count). A tier
 * without an admin identity has no account to remove anything from, so its removals do not count.
 */
export function plannedAdminRemovals(plan: MoverLinkedAdminPlan): number {
  return plan.tiers.reduce((sum, t) => sum + (t.adminIdentityId ? t.toRemove.length : 0), 0);
}

/**
 * One tier's removal in one active system: a task, or what is reported without a call. Without an
 * admin identity of the tier every removal there is a planned `no-account`, also one no connector
 * applies: no account exists that could still hold it (D8, timeline only, no audit entry).
 */
function stepFor(tier: MoverLinkedAdminTier, system: string): LinkedAdminStep {
  const plan = moverSystemPlan({ toAdd: [], toRemove: tier.toRemove }, system);
  if (!tier.adminIdentityId) {
    const removed = [...plan.applied.removed, ...plan.notApplied.removed];
    const reason = noAdminAccount(tier.adminTier);
    return {
      system,
      removed: [],
      reported:
        removed.length > 0 ? [{ system, outcome: 'no-account', added: [], removed, reason }] : [],
    };
  }
  const reported: MoverSystemResult[] = [];
  if (plan.notApplied.removed.length > 0) {
    reported.push({
      system,
      outcome: 'not-supported',
      added: [],
      removed: plan.notApplied.removed,
      reason: NOT_REMOVED_BY_MOVER,
    });
  }
  const removed = plan.applied.removed;
  if (plan.operations.length === 0 || plan.connector === null) {
    return { system, removed: [], reported };
  }
  const noAccount = (reason: string): LinkedAdminStep => ({
    system,
    removed: [],
    reported: [...reported, { system, outcome: 'no-account', added: [], removed, reason }],
  });
  if (!tier.provisionedSystems.some((p) => sameSystem(p, system))) {
    return noAccount(NOT_PROVISIONED);
  }
  return {
    system,
    task: { connector: plan.connector, operations: plan.operations },
    removed,
    reported,
  };
}

/**
 * The tier's removal per active target system: a task for each system its admin account is
 * provisioned to and whose connector removes the entitlement; otherwise a `no-account` or
 * `not-supported` result to report. Then a `not-supported` result for each system the admin
 * account is provisioned to that is no longer an active target, when the tier removes something
 * there. Systems with nothing to do are left out.
 */
export function linkedAdminSteps(
  tier: MoverLinkedAdminTier,
  activeSystems: string[],
): LinkedAdminStep[] {
  const steps = activeSystems
    .map((system) => stepFor(tier, system))
    .filter((step) => step.task !== undefined || step.reported.length > 0);
  const offCanvas = tier.provisionedSystems.filter(
    (p, i) =>
      !activeSystems.some((s) => sameSystem(s, p)) &&
      !tier.provisionedSystems.slice(0, i).some((q) => sameSystem(q, p)),
  );
  for (const system of offCanvas) {
    const removed = operationsForSystem(tier.toRemove, system).map((op) => op.targetId);
    if (removed.length === 0) continue;
    steps.push({
      system,
      removed: [],
      reported: [{ system, outcome: 'not-supported', added: [], removed, reason: NOT_ON_CANVAS }],
    });
  }
  return steps;
}
