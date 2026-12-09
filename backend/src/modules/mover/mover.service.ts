import { Injectable, NotFoundException } from '@nestjs/common';
import {
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdConflictPolicy,
  WorkflowNotFoundError,
} from '@temporalio/common';
import { moverWorkflow, MoverWorkflowInput } from '../../workflows/mover.workflow';
import { reevaluateMoverSignal } from '../../workflows/mover-reevaluation';
import { DEFAULT_PROVISIONING_QUEUE } from '@infrastructure/temporal/task-queue.config';
import { AuditService } from '../audit/audit.service';
import { LoggerFactoryService } from '@infrastructure/observability/contextual-logger.service';
import { getRequestContext } from '@infrastructure/middleware/get-request-context';
import { TemporalClientProvider } from '@infrastructure/temporal/temporal-client.provider';
import { getTenantWorkflow } from '@infrastructure/temporal/tenant-workflow';
import { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import { DomainEventType } from '@infrastructure/events/event-types';
import type { MoverStartedPayload } from '@infrastructure/events/event-payloads';
import { toAccessBaseline } from '@shared/utils/access-baseline';

/** What starts a mover run: the identity by id, never by email (patch mover:identity-by-id). */
export type MoverStartInput = Omit<MoverWorkflowInput, 'email'>;

/** Longest start error kept in the not-started audit entry and log (as HR mover batch items). */
const MAX_ERROR_LENGTH = 300;

/** A run started for the change, or the open run the change was queued on. */
export interface MoverStart {
  workflowId: string;
  queued: boolean;
}

/**
 * Orchestrates mover workflows for role/department changes (PATCH or HR sync) and access
 * re-evaluation.
 * Uses shared Temporal client from TemporalClientProvider.
 *
 * One run per identity at a time: the workflow id is `t-<tenant>-mover-<identityId>` and a start
 * while one runs fails (WorkflowExecutionAlreadyStartedError). The id, memo, log and audit entry
 * name the identity by id, never by email. The workflow input carries no email either, and of
 * `previousAttributes` only what the access baseline keeps (shared/utils/access-baseline.ts: no
 * names, contact data or identifiers), so no such value enters workflow history. The start is
 * published as mover.started (identity timeline: what changed and who started it).
 */
@Injectable()
export class MoverService {
  private readonly logger = this.loggerFactory.create(MoverService.name);

  constructor(
    private readonly auditService: AuditService,
    private readonly loggerFactory: LoggerFactoryService,
    private readonly temporalClientProvider: TemporalClientProvider,
    private readonly eventEmitter: DomainEventEmitterService,
  ) {}

  /**
   * @param options.requestedBy who started it (the operator for a re-evaluation, system:hr-sync or
   *   the approving admin for an HR sync); defaults to MoverService for runs started by an
   *   attribute change
   */
  async triggerMover(input: MoverStartInput, options?: { requestedBy?: string }): Promise<string> {
    const client = this.temporalClientProvider.getClient();
    const ctx = getRequestContext();
    const tenantId = input.tenantId || ctx?.tenantId || 'default';
    const trigger = input.trigger ?? 'attribute-change';
    const actor = options?.requestedBy ?? 'MoverService';

    const workflowId = `t-${tenantId}-mover-${input.identityId}`;
    const args: MoverWorkflowInput = {
      identityId: input.identityId,
      tenantId,
      changedFields: input.changedFields,
      previousAttributes: toAccessBaseline(input.previousAttributes),
      trigger,
      ...(input.syncToEntra ? { syncToEntra: true } : {}),
    };

    await client.workflow.start(moverWorkflow, {
      taskQueue: DEFAULT_PROVISIONING_QUEUE,
      workflowId,
      workflowIdConflictPolicy: WorkflowIdConflictPolicy.FAIL,
      args: [args],
      searchAttributes: {
        TenantId: [tenantId],
      },
      memo: {
        triggeredBy: actor,
        trigger,
        targetDescription: `Mover: identity ${input.identityId}`,
        changedFields: input.changedFields,
      },
    });

    this.logger.log(`Started mover workflow ${workflowId} (${trigger})`);

    this.eventEmitter.emit<MoverStartedPayload>(
      DomainEventType.MOVER_STARTED,
      input.identityId,
      { identityId: input.identityId, workflowId, trigger, changedFields: input.changedFields },
      { tenantId, actor },
    );

    this.auditService.logFireAndForget({
      action: 'MOVER_WORKFLOW_STARTED',
      severity: 'info',
      actor,
      resourceType: 'workflow',
      resourceId: workflowId,
      resourceName: `Mover: identity ${input.identityId}`,
      description:
        `Mover workflow started for identity ${input.identityId} (${trigger}): ` +
        (input.changedFields.join(', ') || 'no attribute changed since access was last applied'),
      tenantId,
    });

    return workflowId;
  }

  /**
   * Start the mover for an edit, or, while a run for the identity is open, queue the edit on that
   * run (signal reevaluate, mover-reevaluation.ts): the run evaluates the identity once more when
   * it ends, so the edit is never lost. Every open run is signalled, also one started before the
   * patches: this relies on every worker being commit fc1f4280 or newer, because such a worker
   * registers the handler at the start of every run and asks the patch only when the run ends,
   * while an older worker would end the run without the edit. Temporal records the signal in the
   * run's history, so nothing about the edit waits in the API. A run that ends between the start
   * and the signal is started again. Any other failure leaves a stored edit without a run: it is
   * audited as MOVER_CHANGE_NOT_STARTED (an operator re-evaluates the identity) and thrown on.
   */
  async startOrQueueMover(
    input: MoverStartInput,
    options?: { requestedBy?: string },
  ): Promise<MoverStart> {
    const tenantId = input.tenantId || getRequestContext()?.tenantId || 'default';
    const workflowId = `t-${tenantId}-mover-${input.identityId}`;
    try {
      return await this.startOrSignal(input, options, workflowId, tenantId);
    } catch (error: unknown) {
      this.auditNotStarted(input, options, workflowId, tenantId, error);
      throw error;
    }
  }

  private async startOrSignal(
    input: MoverStartInput,
    options: { requestedBy?: string } | undefined,
    workflowId: string,
    tenantId: string,
  ): Promise<MoverStart> {
    try {
      return { workflowId: await this.triggerMover(input, options), queued: false };
    } catch (error: unknown) {
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
    }
    try {
      const { handle } = await getTenantWorkflow(
        this.temporalClientProvider.getClient(),
        workflowId,
        tenantId,
      );
      await handle.signal(reevaluateMoverSignal, {
        changedFields: input.changedFields,
        // As a run's input: only what the access baseline keeps enters history
        previousAttributes: toAccessBaseline(input.previousAttributes),
        ...(input.syncToEntra ? { syncToEntra: true } : {}),
      });
    } catch (error: unknown) {
      // The open run ended (or is gone) meanwhile: this edit gets its own run
      if (error instanceof WorkflowNotFoundError || error instanceof NotFoundException) {
        return { workflowId: await this.triggerMover(input, options), queued: false };
      }
      throw error;
    }
    this.logger.log(`Queued an edit on the open mover workflow ${workflowId}`);
    this.auditQueued(input, options, workflowId, tenantId, 'on the run in progress');
    return { workflowId, queued: true };
  }

  /** An edit is stored and no run will apply it: say so, with the way to recover. */
  private auditNotStarted(
    input: MoverStartInput,
    options: { requestedBy?: string } | undefined,
    workflowId: string,
    tenantId: string,
    error: unknown,
  ): void {
    const reason = (error instanceof Error ? error.message : String(error)).slice(
      0,
      MAX_ERROR_LENGTH,
    );
    const description =
      `Mover change not started for identity ${input.identityId}: ` +
      `${input.changedFields.join(', ')} (${reason}). The edit is saved and no run applies it: ` +
      "re-evaluate the identity's access (POST /identity/:id/access/re-evaluate).";
    this.logger.error(description);
    this.auditService.logFireAndForget({
      action: 'MOVER_CHANGE_NOT_STARTED',
      severity: 'error',
      actor: options?.requestedBy ?? 'MoverService',
      resourceType: 'workflow',
      resourceId: workflowId,
      resourceName: `Mover: identity ${input.identityId}`,
      description,
      tenantId,
    });
  }

  private auditQueued(
    input: MoverStartInput,
    options: { requestedBy?: string } | undefined,
    workflowId: string,
    tenantId: string,
    where: string,
  ): void {
    this.auditService.logFireAndForget({
      action: 'MOVER_CHANGE_QUEUED',
      severity: 'info',
      actor: options?.requestedBy ?? 'MoverService',
      resourceType: 'workflow',
      resourceId: workflowId,
      resourceName: `Mover: identity ${input.identityId}`,
      description:
        `Mover change queued ${where} for identity ${input.identityId}: ` +
        input.changedFields.join(', '),
      tenantId,
    });
  }
}
