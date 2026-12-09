/**
 * Scheduled Reconciliation Workflow
 *
 * What a tenant's reconciliation schedule (t-<tenantId>-reconciliation-daily) starts every day. It
 * never runs the reconciliation itself: one activity checks the tenant's status and stored
 * setting, builds the report-only config and starts dailyReconciliationWorkflow under its fixed id
 * t-<tenantId>-daily-recon (ReconciliationService.startDailyReconciliation), so a scheduled and a
 * manual run of one tenant never overlap. A tick for a tenant that is not active, a setting that
 * is off or an open run starts nothing (audited). A start that fails after its retries is
 * audited by a second activity, and the workflow then fails with that failure, so the audit trail
 * says the scheduled run did not happen and Temporal still shows the failed tick. See
 * modules/reconciliation/docs/ARCHITECTURE.md, Scheduled Runs.
 */

import { proxyActivities, log } from '@temporalio/workflow';
import { ActivityFailure, ApplicationFailure } from '@temporalio/common';
import { QUERY_RETRY, SCHEDULED_SYNC_RETRY } from '../infrastructure/config/retry-policies';

export interface ScheduledReconciliationInput {
  tenantId: string;
}

export type ScheduledReconciliationResult =
  | { outcome: 'started'; workflowId: string }
  | { outcome: 'skipped'; reason: 'tenant-inactive' | 'schedule-disabled' | 'open-run' };

/** Why the start failed: the activity's own error type and message, never the wrapper's. */
export interface ScheduledReconciliationFailure {
  type: string;
  message: string;
}

const scheduledReconciliationActivities = proxyActivities<{
  startScheduledReconciliation: (tenantId: string) => Promise<ScheduledReconciliationResult>;
}>({
  startToCloseTimeout: '2 minutes',
  retry: SCHEDULED_SYNC_RETRY,
});

const auditActivities = proxyActivities<{
  recordScheduledRunFailure: (
    tenantId: string,
    failure: ScheduledReconciliationFailure,
  ) => Promise<void>;
}>({
  startToCloseTimeout: '1 minute',
  retry: QUERY_RETRY,
});

function failureOf(err: unknown): ScheduledReconciliationFailure {
  const cause = err instanceof ActivityFailure && err.cause ? err.cause : err;
  if (cause instanceof ApplicationFailure) {
    return { type: cause.type ?? cause.name, message: cause.message };
  }
  if (cause instanceof Error) return { type: cause.name, message: cause.message };
  return { type: 'Error', message: String(cause) };
}

/** Start the tenant's daily reconciliation run, or skip it, as the start guard decides. */
export async function scheduledReconciliationWorkflow(
  input: ScheduledReconciliationInput,
): Promise<ScheduledReconciliationResult> {
  log.info('[ScheduledReconciliation] Starting', { tenantId: input.tenantId });

  let result: ScheduledReconciliationResult;
  try {
    result = await scheduledReconciliationActivities.startScheduledReconciliation(input.tenantId);
  } catch (err: unknown) {
    const failure = failureOf(err);
    try {
      await auditActivities.recordScheduledRunFailure(input.tenantId, failure);
    } catch (auditErr: unknown) {
      // The start failure stays the workflow's failure; this one is only logged
      log.error('[ScheduledReconciliation] Failed start not audited', {
        tenantId: input.tenantId,
        error: failureOf(auditErr).message,
      });
    }
    throw err;
  }

  log.info('[ScheduledReconciliation] Complete', { tenantId: input.tenantId, ...result });
  return result;
}
