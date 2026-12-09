/**
 * The linked admin step of a mover run (runMoverById, behind patch mover:linked-admin-access):
 * before the person's own systems are changed, the privileged entitlements the policies granted
 * the person's linked admin accounts for the previous profile and no longer grant are removed.
 * 1. planLinkedAdminChange (default queue) plans it: per admin tier and admin identity, what to
 *    remove and what the current profile newly justifies.
 * 2. Per tier and active target system, removeLinkedAdminAccess on the connector's own queue
 *    removes the task's entitlements from the admin account (removals only; the activity refuses
 *    an add). Every account and system is tried, also after another failed. A planned removal
 *    without an admin account there, or one no connector applies, is reported without a call.
 * 3. recordLinkedAdminOutcome (default queue) puts the results on the timelines and in the audit
 *    log, also what the profile newly justifies: a mover run grants no privileged access and
 *    creates no admin account.
 * A failed removal makes the run fail (LinkedAdminAccessNotRemoved) after the person's own
 * systems were changed, so the access baseline stays and the next run tries again. An account the
 * target says it does not have (`accountGone`) is no failure: nothing is left to remove there.
 * The record is written in a non-cancellable scope: a run cancelled during the removals records
 * what it removed and the removal it was cancelled in (`failed`, it may or may not have been made)
 * before the cancellation goes on, as baselineRemovalWorkflow settles its record.
 *
 * Workflow code: bundled into moverWorkflow, so it must stay deterministic.
 */
import {
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  isCancellation,
  proxyActivities,
  workflowInfo,
} from '@temporalio/workflow';
import type { MoverLinkedAdminActivities } from '../activities/mover-linked-admin.activities';
import type { MoverLinkedAdminAccessActivities } from '../activities/mover-linked-admin-access.activities';
import type {
  MoverConnector,
  MoverLinkedAdminPlan,
  MoverLinkedAdminResult,
  MoverLinkedAdminSystemResult,
  MoverTrigger,
} from '../shared/types/mover';
import { linkedAdminSteps } from '../shared/utils/linked-admin-delta';
import { QUEUE_NAMES } from '../infrastructure/temporal/task-queue.config';
import { CONNECTOR_RETRY, HEARTBEAT_BATCH_RETRY } from '../infrastructure/config/retry-policies';

/**
 * Remove from the person's linked admin accounts what the new profile no longer justifies.
 * Histories from before this patch changed nothing on an admin account in a move.
 */
export const LINKED_ADMIN_PATCH = 'mover:linked-admin-access';

/** Failure type of a run in which a privileged removal failed. */
export const LINKED_ADMIN_NOT_REMOVED = 'LinkedAdminAccessNotRemoved';

/**
 * Bounded attempts, with a window of minutes: 5 attempts, 30 s, 1, 2 and 4 minutes apart (7.5
 * minutes from the first failure to the last attempt). Without a limit a planner that always
 * fails would hold every mover run open; QUERY_RETRY's one second is too short for a rolling
 * deploy, where an old-build worker fails this activity as unregistered (retryable). The policy
 * asks for no heartbeat and this activity sends none. The planner runs before any target change,
 * so a run that fails here has changed nothing.
 */
const { planLinkedAdminChange } = proxyActivities<MoverLinkedAdminActivities>({
  startToCloseTimeout: '30 seconds',
  retry: HEARTBEAT_BATCH_RETRY,
});
/** Retried until it answers: the person's own systems wait until the results are on record. */
const { recordLinkedAdminOutcome } = proxyActivities<MoverLinkedAdminActivities>({
  startToCloseTimeout: '10 seconds',
});

type Remover = Pick<MoverLinkedAdminAccessActivities, 'removeLinkedAdminAccess'>;
const connectorOptions = { startToCloseTimeout: '1m', retry: CONNECTOR_RETRY } as const;
const removers: Record<MoverConnector, Remover> = {
  entra: proxyActivities<Remover>({ taskQueue: QUEUE_NAMES['entra'], ...connectorOptions }),
  ad: proxyActivities<Remover>({ taskQueue: QUEUE_NAMES['ad'], ...connectorOptions }),
  okta: proxyActivities<Remover>({ taskQueue: QUEUE_NAMES['okta'], ...connectorOptions }),
  scim: proxyActivities<Remover>({ taskQueue: QUEUE_NAMES['scim'], ...connectorOptions }),
};

/** The reason recorded for the removal a cancellation of the run interrupted. */
const CANCELLED_DURING_REMOVAL =
  'The mover run was cancelled while this removal ran: it may or may not have been made in the ' +
  'target.';

/** The activity's own message (ActivityFailure only says which activity failed). */
function reasonOf(err: unknown): string {
  if (err instanceof ActivityFailure && err.cause) return err.cause.message;
  return err instanceof Error ? err.message : String(err);
}

/** The privileged side of the move for the identity (planLinkedAdminChange). */
export function planLinkedAdmins(
  identityId: string,
  previousAttributes: Record<string, unknown>,
  tenantId: string,
  correlationId: string,
): Promise<MoverLinkedAdminPlan> {
  return planLinkedAdminChange(identityId, previousAttributes, tenantId, correlationId);
}

/**
 * Remove the plan's entitlements from each admin account in each active system and record the
 * results. Answers the run's failure when a removal failed, else undefined.
 */
export async function applyLinkedAdminPlan(
  plan: MoverLinkedAdminPlan,
  systems: string[],
  run: { identityId: string; tenantId: string; trigger: MoverTrigger },
): Promise<ApplicationFailure | undefined> {
  const { workflowId, runId } = workflowInfo();
  const results: MoverLinkedAdminResult[] = [];
  const failed: string[] = [];
  let cancelled: unknown;
  for (const tier of plan.tiers) {
    const account = `${tier.adminTier} admin account (identity ${tier.adminIdentityId})`;
    const done: MoverLinkedAdminSystemResult[] = [];
    for (const step of linkedAdminSteps(tier, systems)) {
      if (step.task && tier.adminIdentityId) {
        const { connector, operations } = step.task;
        const base = { system: step.system, added: [], removed: step.removed };
        try {
          const answer = await removers[connector].removeLinkedAdminAccess(
            {
              identityId: run.identityId,
              adminIdentityId: tier.adminIdentityId,
              connector,
              operations,
            },
            run.tenantId,
            workflowId,
          );
          done.push(
            answer.accountGone
              ? { ...base, outcome: 'no-account', reason: answer.accountGone, accountGone: true }
              : { ...base, outcome: 'updated' },
          );
        } catch (err: unknown) {
          if (isCancellation(err)) {
            // Recorded below, then thrown on: nothing more is attempted
            done.push({ ...base, outcome: 'failed', reason: CANCELLED_DURING_REMOVAL });
            cancelled = err;
            break;
          }
          const reason = reasonOf(err);
          done.push({ ...base, outcome: 'failed', reason });
          failed.push(`${account} in ${step.system}: ${reason}`);
        }
      }
      done.push(...step.reported);
    }
    results.push({
      adminTier: tier.adminTier,
      ...(tier.adminIdentityId ? { adminIdentityId: tier.adminIdentityId } : {}),
      systems: done,
      notGranted: tier.notGranted,
      unjustified: tier.justified === 0 && !!tier.adminIdentityId,
    });
    if (cancelled !== undefined) break;
  }
  // Also after a cancellation: what was removed or attempted goes on record first
  await CancellationScope.nonCancellable(() =>
    recordLinkedAdminOutcome(
      run.identityId,
      results,
      { workflowId, runId, trigger: run.trigger },
      run.tenantId,
      workflowId,
    ),
  );
  if (cancelled !== undefined) throw cancelled;
  if (failed.length === 0) return undefined;
  return ApplicationFailure.nonRetryable(
    `Privileged access not removed: ${failed.join('; ')}`,
    LINKED_ADMIN_NOT_REMOVED,
  );
}

/**
 * The failure of a run whose privileged removal and own change in `system` both failed. Its first
 * sentence names both: the timeline keeps the first 500 characters of a reason.
 */
export function bothFailed(
  adminFailure: ApplicationFailure,
  system: string,
  reason: string,
): ApplicationFailure {
  return ApplicationFailure.nonRetryable(
    `Privileged access not removed, and the change in ${system} on the person's own account ` +
      `failed. ${adminFailure.message}. Own account: ${reason}`,
    LINKED_ADMIN_NOT_REMOVED,
  );
}
