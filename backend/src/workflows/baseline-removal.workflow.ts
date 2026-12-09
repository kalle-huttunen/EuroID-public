/**
 * The removal a policy-admin approved for one identity after the check of its backfilled access
 * baseline (POST /api/v1/movers/baseline-verification/:identityId/decide). One removal per
 * identity at a time (workflow id t-<tenant>-baseline-removal-<identityId>, conflict policy FAIL).
 * The API claimed the identity's record (status removing) before it started this run; the run
 * reads nothing from the record, so only its input says what was approved.
 *
 * 1. Pipeline guard: only a DEPLOYED pipeline changes access; otherwise nothing is removed.
 * 2. A fresh check (checkBaseline). Only the approved findings that this check still returns are
 *    removed (removalsToApply), by the native id the target answered in this run: a decision on a
 *    stale list never removes what has become justified or what the person did not see.
 * 3. Per system with removals, removeHeldAccess on the connector's queue; each system is tried
 *    also after another failed.
 * 4. The outcome goes to the timeline and the audit log as a mover outcome with trigger
 *    baseline-verification and no applied attributes, so no access baseline attribute advances.
 * 5. settleBaselineDecision always runs, also after a failure or a cancel (non-cancellable), so
 *    the record never stays in removing after the run ended.
 *
 * Workflow code: must stay deterministic.
 */
import {
  CancellationScope,
  isCancellation,
  log,
  proxyActivities,
  workflowInfo,
} from '@temporalio/workflow';
import type { BaselineVerificationActivities } from '../activities/baseline-verification.activities';
import type { BaselineAccessActivities } from '../activities/baseline-access.activities';
import type { MoverActivities } from '../activities/mover.activities';
import type { PipelineActivities } from '../activities/pipeline.activities';
import type {
  BaselineCheckPlan,
  BaselineCheckResult,
  BaselineFinding,
  BaselineRemovalOutcome,
  BaselineUnchecked,
  FindingRef,
} from '../shared/types/baseline-check';
import type {
  MoverConnector,
  MoverOutcome,
  MoverStatus,
  MoverSystemResult,
} from '../shared/types/mover';
import { removalsToApply } from '../shared/utils/baseline-check';
import { QUEUE_NAMES } from '../infrastructure/temporal/task-queue.config';
import { CONNECTOR_RETRY, QUERY_RETRY } from '../infrastructure/config/retry-policies';
import { checkBaseline } from './baseline-check';
import { reasonOf } from './mover-access';
import { pipelineBlockReason } from './pipeline-guard';
import { workflowNow } from './workflow-time';

export interface BaselineRemovalInput {
  identityId: string;
  tenantId: string;
  /** The findings the policy-admin approved for removal. */
  remove: FindingRef[];
  /** Every other finding the person saw: kept. */
  keep: FindingRef[];
  /** The admin who decided. */
  decidedBy: string;
}

export const baselineRemovalWorkflowId = (tenantId: string, identityId: string): string =>
  `t-${tenantId}-baseline-removal-${identityId}`;

const { getPipelineStatus } = proxyActivities<PipelineActivities>({
  startToCloseTimeout: '10s',
  retry: QUERY_RETRY,
});
const { recordMoverOutcome } = proxyActivities<MoverActivities>({
  startToCloseTimeout: '10s',
});
const { settleBaselineDecision } = proxyActivities<BaselineVerificationActivities>({
  startToCloseTimeout: '30 seconds',
});

type Remover = Pick<BaselineAccessActivities, 'removeHeldAccess'>;
const connectorOptions = { startToCloseTimeout: '1m', retry: CONNECTOR_RETRY } as const;
const removers: Record<MoverConnector, Remover> = {
  entra: proxyActivities<Remover>({ taskQueue: QUEUE_NAMES['entra'], ...connectorOptions }),
  ad: proxyActivities<Remover>({ taskQueue: QUEUE_NAMES['ad'], ...connectorOptions }),
  okta: proxyActivities<Remover>({ taskQueue: QUEUE_NAMES['okta'], ...connectorOptions }),
  scim: proxyActivities<Remover>({ taskQueue: QUEUE_NAMES['scim'], ...connectorOptions }),
};

const CANCELLED = 'The removal was cancelled before it finished.';
const NOT_CHECKED = {
  gone: 'The identity no longer exists or its access baseline is no longer backfilled: nothing was removed.',
  skip: (reason: string) => `${reason} Nothing was removed.`,
};

const capitalized = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
const refOf = (f: BaselineFinding): FindingRef => ({
  system: f.system,
  type: f.type,
  nativeId: f.nativeId,
});
const labelOf = (f: BaselineFinding) => f.name ?? f.targetId;

/** Remove the approved findings a fresh check still returns, then settle the record. */
export async function baselineRemovalWorkflow(input: BaselineRemovalInput): Promise<string> {
  const { identityId, tenantId } = input;
  const correlationId = workflowInfo().workflowId;
  const outcome: BaselineRemovalOutcome = {
    plan: null,
    fresh: null,
    removed: [],
    keep: input.keep,
    failures: [],
    decidedBy: input.decidedBy,
  };
  const report = (status: MoverStatus, systems: MoverSystemResult[], reason?: string) =>
    recordMoverOutcome(
      {
        identityId,
        workflowId: correlationId,
        trigger: 'baseline-verification',
        status,
        changedFields: [],
        added: 0,
        removed: outcome.removed.length,
        systems,
        ...(reason !== undefined ? { reason } : {}),
        durationMs: workflowNow().getTime() - workflowInfo().startTime.getTime(),
      } satisfies MoverOutcome,
      undefined,
      tenantId,
      correlationId,
    );

  try {
    // 1. Pipeline guard
    const blocked = pipelineBlockReason(await getPipelineStatus(tenantId, correlationId));
    if (blocked) {
      const reason = capitalized(blocked);
      outcome.failures.push({ system: 'pipeline', reason });
      await report('skipped', [], reason);
      return reason;
    }

    // 2. A fresh check; only what it returns and was approved is removed
    const { plan, result } = await checkBaseline(identityId, tenantId);
    outcome.plan = plan;
    outcome.fresh = result;
    if (plan.outcome !== 'check') {
      const reason = plan.outcome === 'gone' ? NOT_CHECKED.gone : NOT_CHECKED.skip(plan.reason);
      await report('skipped', [], reason);
      return reason;
    }
    const fresh = result as BaselineCheckResult;
    const toApply = removalsToApply(input.remove, fresh.findings);

    // 3. Per system, on its connector's queue; every system is tried
    const systems: MoverSystemResult[] = [];
    for (const { system, findings } of bySystem(toApply)) {
      try {
        await removers[findings[0].connector].removeHeldAccess(
          {
            identityId,
            connector: findings[0].connector,
            operations: findings.map((f) => ({
              type: f.type,
              action: 'remove' as const,
              targetId: f.nativeId,
            })),
          },
          tenantId,
          correlationId,
        );
        outcome.removed.push(...findings.map(refOf));
        systems.push({ system, outcome: 'updated', added: [], removed: findings.map(labelOf) });
      } catch (err: unknown) {
        if (isCancellation(err)) throw err;
        const reason = reasonOf(err);
        log.error(`Baseline removal in ${system} failed: ${reason}`);
        outcome.failures.push({ system, reason });
        systems.push({
          system,
          outcome: 'failed',
          added: [],
          removed: findings.map(labelOf),
          reason,
        });
      }
    }
    // An approved finding not removed in a system the fresh check could not read
    const notApplied = input.remove.filter((a) => removalsToApply([a], toApply).length === 0);
    for (const { system, reason } of unreadApproved(notApplied, plan, fresh.unchecked)) {
      outcome.failures.push({ system, reason });
      systems.push({ system, outcome: 'failed', added: [], removed: [], reason });
    }

    // 4. The timeline and the audit log, as a mover outcome
    const status: MoverStatus =
      outcome.failures.length > 0 ? 'failed' : toApply.length > 0 ? 'completed' : 'no-change';
    const reason =
      status === 'failed'
        ? outcome.failures.map((f) => `${f.system}: ${f.reason}`).join('; ')
        : undefined;
    await report(status, systems, reason);
    return `Baseline removal for ${identityId}: ${status}, ${outcome.removed.length} removed.`;
  } catch (err: unknown) {
    if (isCancellation(err)) outcome.failures.push({ system: 'removal', reason: CANCELLED });
    throw err;
  } finally {
    // 5. Settle the record, also after a failure or a cancel
    await CancellationScope.nonCancellable(() =>
      settleBaselineDecision(identityId, outcome, tenantId, correlationId),
    );
  }
}

/** The findings grouped by canvas system, in the order the check found them. */
function bySystem(
  findings: BaselineFinding[],
): Array<{ system: string; findings: BaselineFinding[] }> {
  const groups: Array<{ system: string; findings: BaselineFinding[] }> = [];
  for (const finding of findings) {
    const group = groups.find((g) => g.system === finding.system);
    if (group) group.findings.push(finding);
    else groups.push({ system: finding.system, findings: [finding] });
  }
  return groups;
}

/**
 * Systems with an approved finding the run did not remove that the fresh check could not read
 * (a failed read, an unreadable candidate, or the plan itself): the removal there was not tried.
 */
function unreadApproved(
  notApplied: FindingRef[],
  plan: Extract<BaselineCheckPlan, { outcome: 'check' }>,
  unchecked: BaselineUnchecked[],
): BaselineUnchecked[] {
  const out: BaselineUnchecked[] = [];
  for (const entry of unchecked) {
    const planned = plan.systems.some((s) => s.system === entry.system);
    const unread = entry.system === 'policies' || planned;
    const wanted =
      entry.system === 'policies'
        ? notApplied.length > 0
        : notApplied.some((a) => a.system === entry.system);
    if (!unread || !wanted || out.some((o) => o.system === entry.system)) continue;
    out.push({
      system: entry.system,
      reason: `Not removed: the account could not be read before the removal (${entry.reason})`,
    });
  }
  return out;
}
