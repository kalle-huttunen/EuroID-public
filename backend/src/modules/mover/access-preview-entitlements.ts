/**
 * The entitlements of the access preview (GET /identity/:id/access/preview,
 * AccessReevaluationService): one change to add or remove, and the privileged side of one tier as
 * the mover run would apply it.
 */
import {
  isAppliedByMover,
  operationsForSystem,
  type EntitlementOperation,
} from '@shared/utils/entitlement-delta';
import { linkedAdminSteps } from '@shared/utils/linked-admin-delta';
import type { MoverLinkedAdminTier } from '@shared/types/mover';

/** One entitlement the re-evaluation would add or remove. */
export interface AccessPreviewEntitlement {
  type: string;
  target: string;
  targetId: string;
  sourcePolicy?: string;
  /**
   * False for a change the mover does not apply: a system other than Entra ID, AD, Okta and
   * SCIM, or a kind of entitlement its connector does not change (MOVER_OPERATION_TYPES).
   */
  appliedByMover: boolean;
}

/**
 * A planned privileged removal the run would not send to a connector, per system, with the reason
 * the run reports it with (linkedAdminSteps): `no-account` (no admin identity of the tier, or the
 * admin account is not provisioned there) or `not-supported` (an entitlement no connector removes,
 * or a system no longer on the canvas, where the access may still be there).
 */
export interface AccessPreviewNotRemoved {
  system: string;
  outcome: 'no-account' | 'not-supported';
  reason: string;
  entitlements: AccessPreviewEntitlement[];
}

/**
 * The privileged side for one tier and admin account (LinkedAdminChangeService.plan, the run's
 * planner, and linkedAdminSteps over the active target systems, the run's own steps): what a
 * re-evaluation would remove from the linked admin account through a connector, what it would not
 * remove and why, what the profile newly justifies that it would not grant, and whether the tier
 * is left without policy access. `adminIdentityId` is absent when the person has no live admin
 * identity of the tier.
 */
export interface AccessPreviewPrivileged {
  adminTier: string;
  adminIdentityId?: string;
  toRemove: AccessPreviewEntitlement[];
  notRemoved: AccessPreviewNotRemoved[];
  notGranted: AccessPreviewEntitlement[];
  unjustified: boolean;
}

export function toPreviewEntitlement(
  op: Pick<EntitlementOperation, 'type' | 'target' | 'targetId' | 'sourcePolicy'>,
): AccessPreviewEntitlement {
  return {
    type: op.type,
    target: op.target,
    targetId: op.targetId,
    ...(op.sourcePolicy ? { sourcePolicy: op.sourcePolicy } : {}),
    appliedByMover: isAppliedByMover(op),
  };
}

/**
 * One tier's privileged side as the run would apply it (linkedAdminSteps over `systems`, the
 * canvas's active target systems): removals that reach a connector, and the rest per system as the
 * run reports them.
 */
export function privilegedPreview(
  tier: MoverLinkedAdminTier,
  systems: string[],
): AccessPreviewPrivileged {
  const steps = linkedAdminSteps(tier, systems);
  const toRemove = new Map<string, AccessPreviewEntitlement>();
  const notRemoved: AccessPreviewNotRemoved[] = [];
  for (const step of steps) {
    const inSystem = operationsForSystem(tier.toRemove, step.system);
    const sent = step.task?.operations ?? [];
    const isSent = (op: EntitlementOperation) =>
      sent.some((s) => s.type === op.type && s.targetId === op.targetId);
    for (const op of inSystem.filter(isSent)) {
      toRemove.set(`${op.type}|${op.target}|${op.targetId}`, toPreviewEntitlement(op));
    }
    for (const reported of step.reported) {
      notRemoved.push({
        system: reported.system,
        outcome: reported.outcome === 'no-account' ? 'no-account' : 'not-supported',
        reason: reported.reason ?? '',
        entitlements: inSystem
          .filter((op) => reported.removed.includes(op.targetId) && !isSent(op))
          .map(toPreviewEntitlement),
      });
    }
  }
  return {
    adminTier: tier.adminTier,
    ...(tier.adminIdentityId ? { adminIdentityId: tier.adminIdentityId } : {}),
    toRemove: [...toRemove.values()],
    notRemoved,
    notGranted: tier.notGranted.map(toPreviewEntitlement),
    unjustified: tier.justified === 0 && !!tier.adminIdentityId,
  };
}
