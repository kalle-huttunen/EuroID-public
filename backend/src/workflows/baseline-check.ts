/**
 * The check of one backfilled access baseline, shared by baselineVerificationWorkflow (the pass)
 * and baselineRemovalWorkflow (the fresh check before a removal). Read only: it plans the check
 * (planBaselineCheck) and asks each planned system on its connector's own queue which candidates
 * the account holds (readHeldAccess). It changes nothing in any target and writes nothing.
 *
 * - A finding is built only from a held entry that names one of the system's candidates, so a
 *   reader can never add an entitlement the plan did not ask about.
 * - A read that fails, or a candidate the target could not answer for, is recorded as unchecked
 *   (masked reason): a target that cannot be read is never taken as holding nothing.
 * - Findings an active access request grants, or that a justified operation names by native id
 *   or display name, are dropped (withoutGrantedFindings, withoutJustifiedFindings).
 * - A plan that fails after its retries is a check of nothing with one unchecked entry
 *   ("policies"), so the baseline stays unverified.
 *
 * Workflow code: bundled into both workflows, so it must stay deterministic.
 */
import { isCancellation, proxyActivities, workflowInfo } from '@temporalio/workflow';
import type { BaselineVerificationActivities } from '../activities/baseline-verification.activities';
import type { BaselineAccessActivities } from '../activities/baseline-access.activities';
import type {
  BaselineCheckPlan,
  BaselineCheckResult,
  BaselineFinding,
  BaselineUnchecked,
} from '../shared/types/baseline-check';
import type { MoverConnector } from '../shared/types/mover';
import { withoutGrantedFindings, withoutJustifiedFindings } from '../shared/utils/baseline-check';
import { QUEUE_NAMES } from '../infrastructure/temporal/task-queue.config';
import { CONNECTOR_RETRY, QUERY_RETRY } from '../infrastructure/config/retry-policies';
import { reasonOf } from './mover-access';

const { planBaselineCheck } = proxyActivities<BaselineVerificationActivities>({
  startToCloseTimeout: '30 seconds',
  retry: QUERY_RETRY,
});

type Reader = Pick<BaselineAccessActivities, 'readHeldAccess'>;
/**
 * One read of a large Entra ID account pages through its memberships, roles and licenses and
 * resolves each display-named candidate: the time reconciliation gives its read of one
 * identity's accounts (detectUserDrift, 5 minutes). CONNECTOR_RETRY as on every connector queue
 * (a 429 is retried after its retry-after).
 */
const connectorOptions = { startToCloseTimeout: '5 minutes', retry: CONNECTOR_RETRY } as const;
const readers: Record<MoverConnector, Reader> = {
  entra: proxyActivities<Reader>({ taskQueue: QUEUE_NAMES['entra'], ...connectorOptions }),
  ad: proxyActivities<Reader>({ taskQueue: QUEUE_NAMES['ad'], ...connectorOptions }),
  okta: proxyActivities<Reader>({ taskQueue: QUEUE_NAMES['okta'], ...connectorOptions }),
  scim: proxyActivities<Reader>({ taskQueue: QUEUE_NAMES['scim'], ...connectorOptions }),
};

/** The plan of one identity's check, and what the targets answered (null unless a check plan). */
export async function checkBaseline(
  identityId: string,
  tenantId: string,
): Promise<{ plan: BaselineCheckPlan; result: BaselineCheckResult | null }> {
  const correlationId = workflowInfo().workflowId;
  let plan: BaselineCheckPlan;
  try {
    plan = await planBaselineCheck(identityId, tenantId, correlationId);
  } catch (err: unknown) {
    if (isCancellation(err)) throw err;
    const unchecked = [{ system: 'policies', reason: reasonOf(err) }];
    return {
      plan: { outcome: 'check', systems: [], unchecked, requestGrants: [] },
      result: { findings: [], unchecked },
    };
  }
  if (plan.outcome !== 'check') return { plan, result: null };

  const findings: BaselineFinding[] = [];
  const unchecked: BaselineUnchecked[] = [...plan.unchecked];
  for (const { system, connector, candidates } of plan.systems) {
    try {
      const answer = await readers[connector].readHeldAccess(
        { identityId, connector, candidates },
        tenantId,
        correlationId,
      );
      for (const entry of answer.held) {
        const candidate = candidates.find(
          (c) => c.type === entry.type && c.targetId === entry.targetId,
        );
        if (!candidate) continue;
        findings.push({
          system,
          connector,
          type: entry.type,
          targetId: entry.targetId,
          nativeId: entry.nativeId,
          ...(entry.name !== undefined ? { name: entry.name } : {}),
          ...(candidate.sourcePolicy !== undefined ? { sourcePolicy: candidate.sourcePolicy } : {}),
          ...(entry.note !== undefined ? { note: entry.note } : {}),
        });
      }
      for (const { targetId, reason } of answer.unreadable) {
        unchecked.push({ system, reason: `${targetId}: ${reason}` });
      }
    } catch (err: unknown) {
      if (isCancellation(err)) throw err;
      unchecked.push({ system, reason: reasonOf(err) });
    }
  }
  const kept = withoutJustifiedFindings(
    withoutGrantedFindings(findings, plan.requestGrants),
    plan.systems,
  );
  return { plan, result: { findings: kept, unchecked } };
}
