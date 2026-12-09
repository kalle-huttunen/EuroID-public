/**
 * Default-queue activities of the backfilled access baseline check (workflows
 * baseline-verification.workflow.ts and baseline-removal.workflow.ts): list the identities that
 * still carry the marker, plan one check, record what it found, and settle what a removal did.
 * Each runs in the tenant it is given; the plan reads, the store writes
 * (modules/mover/baseline-check.service.ts, baseline-verification.store.ts). The reads of the
 * targets and the removals run on the connector queues (baseline-access.activities.ts).
 */
import { Injectable } from '@nestjs/common';
import { Context } from '@temporalio/activity';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { validateActivityContext } from '@shared/utils/activity-context';
import type {
  BaselineCheckPlan,
  BaselineCheckResult,
  BaselineRemovalOutcome,
  BaselineVerificationStatus,
} from '@shared/types/baseline-check';
import { BaselineCheckService } from '../modules/mover/baseline-check.service';
import { BaselineVerificationStore } from '../modules/mover/baseline-verification.store';

/** The run id of the workflow that scheduled this activity; the correlation id outside one. */
function workflowRunId(correlationId?: string): string {
  try {
    return Context.current().info.workflowExecution.runId;
  } catch {
    return correlationId ?? '';
  }
}

@Injectable()
export class BaselineVerificationActivities {
  constructor(
    private readonly checks: BaselineCheckService,
    private readonly store: BaselineVerificationStore,
  ) {}

  /** Live identities of the tenant with a backfilled baseline, by id after `after`: ids only. */
  async listBackfilledBaselines(
    tenantId: string,
    after: string | null,
    limit: number,
    correlationId?: string,
  ): Promise<string[]> {
    validateActivityContext({ tenantId, correlationId });
    return withTenantContext(tenantId, () => this.store.listBackfilled(tenantId, after, limit), {
      correlationId,
    });
  }

  /** What the check of this identity asks the targets (BaselineCheckService.plan). */
  async planBaselineCheck(
    identityId: string,
    tenantId: string,
    correlationId?: string,
  ): Promise<BaselineCheckPlan> {
    validateActivityContext({ tenantId, correlationId });
    return withTenantContext(tenantId, () => this.checks.plan(identityId, tenantId), {
      correlationId,
    });
  }

  /**
   * Record what one check found (BaselineVerificationStore.recordCheck), under the run id of the
   * pass. `result` is null exactly for a skip or gone plan.
   */
  async recordBaselineCheck(
    identityId: string,
    plan: BaselineCheckPlan,
    result: BaselineCheckResult | null,
    tenantId: string,
    correlationId?: string,
  ): Promise<BaselineVerificationStatus | 'gone'> {
    validateActivityContext({ tenantId, correlationId });
    const runId = workflowRunId(correlationId);
    return withTenantContext(
      tenantId,
      () => this.store.recordCheck(tenantId, identityId, plan, result, runId),
      { correlationId },
    );
  }

  /**
   * Settle what a removal did on the record it claimed (BaselineVerificationStore.settle). The
   * correlation id is the removal workflow's id: the record names that removal.
   */
  async settleBaselineDecision(
    identityId: string,
    outcome: BaselineRemovalOutcome,
    tenantId: string,
    correlationId?: string,
  ): Promise<BaselineVerificationStatus | 'gone'> {
    validateActivityContext({ tenantId, correlationId });
    return withTenantContext(
      tenantId,
      () => this.store.settle(tenantId, identityId, outcome, correlationId ?? ''),
      { correlationId },
    );
  }
}
