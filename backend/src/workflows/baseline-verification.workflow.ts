/**
 * The check of backfilled access baselines for one tenant (migration
 * 20261129000000-access-baseline-backfill marked them with accessBaseline.backfilledAt). A
 * policy-admin starts it (POST /api/v1/movers/baseline-verification/run); one pass per tenant at
 * a time (workflow id t-<tenant>-baseline-verification, conflict policy FAIL).
 *
 * It visits every live identity that still carries the marker, a page at a time in id order, one
 * identity after the other: the check (checkBaseline: the plan, then one read per planned system
 * on its connector's queue), then the record (recordBaselineCheck, which verifies the baseline
 * when nothing is held and nothing unread). After each page it continues as new with the last
 * id, so no history grows past one page. It changes no target: it schedules no removal.
 *
 * Workflow code: must stay deterministic.
 */
import { continueAsNew, log, proxyActivities, workflowInfo } from '@temporalio/workflow';
import type { BaselineVerificationActivities } from '../activities/baseline-verification.activities';
import { QUERY_RETRY } from '../infrastructure/config/retry-policies';
import { checkBaseline } from './baseline-check';

export interface BaselineVerificationInput {
  tenantId: string;
  /** Identities per page (BASELINE_VERIFICATION_PAGE_SIZE, read where the pass starts). */
  pageSize: number;
  /** The last identity id of the previous page. */
  after?: string;
  /** What the pass recorded so far, per answer of recordBaselineCheck. */
  counts?: Record<string, number>;
}

export const baselineVerificationWorkflowId = (tenantId: string): string =>
  `t-${tenantId}-baseline-verification`;

const { listBackfilledBaselines } = proxyActivities<BaselineVerificationActivities>({
  startToCloseTimeout: '30 seconds',
  retry: QUERY_RETRY,
});
const { recordBaselineCheck } = proxyActivities<BaselineVerificationActivities>({
  startToCloseTimeout: '30 seconds',
});

/** Check one page of the tenant's backfilled baselines; the counts per status once none is left. */
export async function baselineVerificationWorkflow(
  input: BaselineVerificationInput,
): Promise<Record<string, number>> {
  const { tenantId, pageSize } = input;
  const correlationId = workflowInfo().workflowId;
  const counts = { ...(input.counts ?? {}) };

  const ids = await listBackfilledBaselines(tenantId, input.after ?? null, pageSize, correlationId);
  if (ids.length === 0) {
    const summary = Object.entries(counts)
      .map(([status, n]) => `${n} ${status}`)
      .join(', ');
    log.info(`Baseline check of tenant ${tenantId} done: ${summary || 'nothing to check'}`);
    return counts;
  }
  for (const identityId of ids) {
    const { plan, result } = await checkBaseline(identityId, tenantId);
    const status = await recordBaselineCheck(identityId, plan, result, tenantId, correlationId);
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return continueAsNew<typeof baselineVerificationWorkflow>({
    tenantId,
    pageSize,
    after: ids[ids.length - 1],
    counts,
  });
}
