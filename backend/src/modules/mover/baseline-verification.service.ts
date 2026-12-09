/**
 * The API side of the backfilled access baseline check (BaselineVerificationController):
 * - overview: the store's overview plus whether the tenant's pass runs (null when Temporal cannot
 *   be asked, so an outage does not hide the findings);
 * - start: one pass per tenant (baselineVerificationWorkflow, conflict policy FAIL), audited as
 *   ACCESS_BASELINE_CHECK_STARTED;
 * - decide: a policy-admin's decision for one identity. The record is claimed first (one
 *   conditional update to `removing`), then baselineRemovalWorkflow starts with the decision in
 *   its input; a failed start gives the claim back. A claim whose removal no longer runs in
 *   Temporal (terminated by an operator) is taken over. mover.started and the audit entry
 *   ACCESS_BASELINE_DECIDED name the removed and kept entitlements.
 * The tenant is the request's; the actor the authenticated user.
 */
import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { WorkflowExecutionAlreadyStartedError, WorkflowIdConflictPolicy } from '@temporalio/common';
import { getCurrentTenantId } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { DEFAULT_PROVISIONING_QUEUE } from '@infrastructure/temporal/task-queue.config';
import { TemporalClientProvider } from '@infrastructure/temporal/temporal-client.provider';
import { getTenantWorkflow } from '@infrastructure/temporal/tenant-workflow';
import { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import { DomainEventType } from '@infrastructure/events/event-types';
import type { MoverStartedPayload } from '@infrastructure/events/event-payloads';
import { BASELINE_VERIFICATION_PAGE_SIZE } from '@infrastructure/config/defaults';
import type { BaselineVerificationStatus, FindingRef } from '@shared/types/baseline-check';
import {
  baselineVerificationWorkflow,
  baselineVerificationWorkflowId,
} from '../../workflows/baseline-verification.workflow';
import {
  baselineRemovalWorkflow,
  baselineRemovalWorkflowId,
} from '../../workflows/baseline-removal.workflow';
import { AuditService } from '../audit/audit.service';
import { IdentityService } from '../identity/identity.service';
import { BaselineVerificationStore } from './baseline-verification.store';
import type { BaselineOverview } from './baseline-verification-overview';

const BEING_APPLIED = 'A decision for this identity is being applied.';

@Injectable()
export class BaselineVerificationService {
  private readonly logger = new Logger(BaselineVerificationService.name);

  constructor(
    private readonly store: BaselineVerificationStore,
    private readonly identityService: IdentityService,
    private readonly audit: AuditService,
    private readonly temporal: TemporalClientProvider,
    private readonly eventEmitter: DomainEventEmitterService,
  ) {}

  /** The check's overview for the request tenant, and whether its pass runs now. */
  async overview(query: {
    status?: BaselineVerificationStatus;
    page?: number;
    limit?: number;
  }): Promise<BaselineOverview & { running: boolean | null }> {
    const tenantId = getCurrentTenantId();
    const [overview, running] = await Promise.all([
      this.store.overview(tenantId, query),
      this.passRunning(tenantId),
    ]);
    return { ...overview, running };
  }

  /** Start the tenant's pass. 409 while one runs, or when no baseline awaits verification. */
  async start(actor: string): Promise<{ workflowId: string }> {
    const tenantId = getCurrentTenantId();
    if ((await this.store.listBackfilled(tenantId, null, 1)).length === 0) {
      throw new ConflictException('No access baseline awaits verification.');
    }
    const workflowId = baselineVerificationWorkflowId(tenantId);
    try {
      await this.temporal.getClient().workflow.start(baselineVerificationWorkflow, {
        taskQueue: DEFAULT_PROVISIONING_QUEUE,
        workflowId,
        workflowIdConflictPolicy: WorkflowIdConflictPolicy.FAIL,
        args: [{ tenantId, pageSize: BASELINE_VERIFICATION_PAGE_SIZE }],
        searchAttributes: { TenantId: [tenantId] },
        memo: { triggeredBy: actor, targetDescription: 'Baseline check' },
      });
    } catch (error: unknown) {
      if (error instanceof WorkflowExecutionAlreadyStartedError) {
        throw new ConflictException('A check of the backfilled access baselines is running.');
      }
      throw error;
    }
    await this.audit.log({
      action: 'ACCESS_BASELINE_CHECK_STARTED',
      severity: 'info',
      actor,
      resourceType: 'workflow',
      resourceId: workflowId,
      resourceName: 'Baseline check',
      description:
        'Check of the backfilled access baselines started: the accounts are read, nothing is ' +
        'changed.',
      payload: { metadata: { workflowId, pageSize: BASELINE_VERIFICATION_PAGE_SIZE } },
      tenantId,
    });
    return { workflowId };
  }

  /**
   * Remove the given findings of the identity and keep the rest. `checkedAt` is the check time
   * of the list the admin decided on. 404 unless the identity has a backfilled baseline in the
   * tenant; 400 for a removal that is no stored finding; 409 while a removal for it runs, when
   * nothing awaits a decision, or when a later check replaced the findings.
   */
  async decide(
    identityId: string,
    body: { remove: FindingRef[]; checkedAt: Date; comment?: string },
    actor: string,
  ): Promise<{ workflowId: string }> {
    const { remove, checkedAt, comment } = body;
    const tenantId = getCurrentTenantId();
    const identity = await this.identityService.findIdentityById(identityId);
    if (!identity?.accessBaseline?.backfilledAt) {
      throw new NotFoundException(
        'No backfilled access baseline awaits a decision for this identity.',
      );
    }
    const workflowId = baselineRemovalWorkflowId(tenantId, identityId);
    const decision = {
      by: actor,
      at: new Date(),
      ...(comment ? { comment } : {}),
      remove,
      checkedAt,
    };

    let claimed: { remove: FindingRef[]; keep: FindingRef[] };
    try {
      claimed = await this.store.claimDecision(tenantId, identityId, decision);
    } catch (error: unknown) {
      if (!(error instanceof ConflictException)) throw error;
      const open = await this.store.openDecision(tenantId, identityId);
      if (!open) throw error;
      if (await this.isRunning(workflowId, tenantId)) throw new ConflictException(BEING_APPLIED);
      this.logger.warn(`Taking over the decision of ${identityId}: its removal no longer runs`);
      claimed = await this.store.claimDecision(tenantId, identityId, decision, open.at);
    }

    try {
      await this.temporal.getClient().workflow.start(baselineRemovalWorkflow, {
        taskQueue: DEFAULT_PROVISIONING_QUEUE,
        workflowId,
        workflowIdConflictPolicy: WorkflowIdConflictPolicy.FAIL,
        args: [{ identityId, tenantId, ...claimed, decidedBy: actor }],
        searchAttributes: { TenantId: [tenantId] },
        memo: {
          triggeredBy: actor,
          targetDescription: `Baseline removal: identity ${identityId}`,
        },
      });
    } catch (error: unknown) {
      await this.store.releaseDecision(tenantId, identityId, decision.at);
      if (error instanceof WorkflowExecutionAlreadyStartedError) {
        throw new ConflictException(BEING_APPLIED);
      }
      throw error;
    }

    this.eventEmitter.emit<MoverStartedPayload>(
      DomainEventType.MOVER_STARTED,
      identityId,
      { identityId, workflowId, trigger: 'baseline-verification', changedFields: [] },
      { tenantId, actor },
    );
    await this.audit.log({
      action: 'ACCESS_BASELINE_DECIDED',
      severity: 'info',
      actor,
      resourceType: 'identity',
      resourceId: identityId,
      resourceName: `Identity ${identityId}`,
      description:
        `Access baseline decision: ${claimed.remove.length} to remove, ` +
        `${claimed.keep.length} kept (removal ${workflowId}).`,
      payload: {
        metadata: {
          workflowId,
          removed: claimed.remove,
          kept: claimed.keep,
          ...(comment ? { comment } : {}),
        },
      },
      tenantId,
    });
    return { workflowId };
  }

  /** Whether the tenant's workflow with this id runs; false when Temporal does not know it. */
  private async isRunning(workflowId: string, tenantId: string): Promise<boolean> {
    try {
      const { description } = await getTenantWorkflow(
        this.temporal.getClient(),
        workflowId,
        tenantId,
      );
      return description.status.name === 'RUNNING';
    } catch (error: unknown) {
      if (error instanceof NotFoundException) return false;
      throw error;
    }
  }

  /** Whether the tenant's pass runs; null when Temporal cannot be asked. */
  private async passRunning(tenantId: string): Promise<boolean | null> {
    try {
      return await this.isRunning(baselineVerificationWorkflowId(tenantId), tenantId);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Whether the baseline check of ${tenantId} runs is unknown: ${message}`);
      return null;
    }
  }
}
