/**
 * The tick of a tenant's reconciliation schedule (ScheduledReconciliationActivities, in the
 * tenant's context): the start guard and the start of the daily run.
 */

import { Injectable, Logger } from '@nestjs/common';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/common';
import { TenantStatusService } from '@infrastructure/multi-tenancy/tenant-status.service';
import { AuditService } from '../audit/audit.service';
import { ConnectorConfigService } from '../connectors/connector-config.service';
import { ReconciliationService } from './reconciliation.service';
import { ReconciliationScheduleService } from './reconciliation-schedule.service';
import { RECONCILIATION_SCHEDULE_ACTOR, scheduledRunConfig } from './reconciliation-schedule';
import type {
  ScheduledReconciliationFailure,
  ScheduledReconciliationResult,
} from '../../workflows/scheduled-reconciliation.workflow';
import { maskPersonalData } from '../../activities/deprovision-failure';

type SkipReason = Extract<ScheduledReconciliationResult, { outcome: 'skipped' }>['reason'];

const SKIP_TEXT: Record<SkipReason, string> = {
  'tenant-inactive': 'the tenant is not active',
  'schedule-disabled': "the tenant's reconciliation schedule is off",
  'open-run': 'a daily reconciliation of the tenant is still running',
};

/** How much of a failed start's message goes into its audit entry. */
const FAILURE_TEXT_MAX = 300;

function dailyRunId(tenantId: string): string {
  return `t-${tenantId}-daily-recon`;
}

@Injectable()
export class ScheduledReconciliationService {
  private readonly logger = new Logger(ScheduledReconciliationService.name);

  constructor(
    private readonly settings: ReconciliationScheduleService,
    private readonly audit: AuditService,
    private readonly reconciliation: ReconciliationService,
    private readonly connectorConfig: ConnectorConfigService,
    private readonly tenantStatus: TenantStatusService,
  ) {}

  /**
   * A tick of the tenant's schedule, in the tenant's context. A tenant that is not active
   * (suspended, deprovisioned) gets no run and no connector is read; a setting that is off gets
   * none (a schedule resumed or triggered by hand in Temporal); otherwise the daily run starts with
   * the report-only config under its fixed id, and an open run of the tenant (manual or scheduled)
   * makes this tick a skip. Every skip is audited. Any other start failure propagates: the
   * activity's retry policy decides.
   */
  async startScheduledRun(tenantId: string): Promise<ScheduledReconciliationResult> {
    if (!(await this.tenantStatus.isActive(tenantId)))
      return this.skip(tenantId, 'tenant-inactive');
    const setting = await this.settings.storedSetting();
    if (!setting.enabled) return this.skip(tenantId, 'schedule-disabled');
    const installed = await this.connectorConfig.listInstalledNames();
    try {
      const workflowId = await this.reconciliation.startDailyReconciliation(
        scheduledRunConfig(tenantId, setting, installed),
        { triggeredBy: RECONCILIATION_SCHEDULE_ACTOR },
      );
      return { outcome: 'started', workflowId };
    } catch (err: unknown) {
      if (err instanceof WorkflowExecutionAlreadyStartedError)
        return this.skip(tenantId, 'open-run');
      throw err;
    }
  }

  /**
   * A tick whose start failed after its retries (scheduledReconciliationWorkflow): one error entry,
   * so the audit trail says the scheduled run did not happen. The text holds the error type and
   * its message with personal data masked, cut at FAILURE_TEXT_MAX characters, as the workflow
   * history already holds it. Awaited: a failed write reaches the workflow, which logs it and
   * still fails with the start failure.
   */
  async recordFailedStart(
    tenantId: string,
    failure: ScheduledReconciliationFailure,
  ): Promise<void> {
    const message = maskPersonalData(failure.message).slice(0, FAILURE_TEXT_MAX);
    await this.audit.log({
      action: 'RECONCILIATION_SCHEDULED_RUN_FAILED',
      severity: 'error',
      actor: RECONCILIATION_SCHEDULE_ACTOR,
      resourceType: 'workflow',
      resourceId: dailyRunId(tenantId),
      resourceName: 'Daily Reconciliation',
      description: `Scheduled daily reconciliation did not start (${failure.type}): ${message}`,
      tenantId,
    });
  }

  private skip(tenantId: string, reason: SkipReason): ScheduledReconciliationResult {
    const workflowId = dailyRunId(tenantId);
    this.logger.warn(`Scheduled reconciliation of tenant ${tenantId} skipped: ${reason}`);
    this.audit.logFireAndForget({
      action: 'RECONCILIATION_SCHEDULED_RUN_SKIPPED',
      severity: 'warning',
      actor: RECONCILIATION_SCHEDULE_ACTOR,
      resourceType: 'workflow',
      resourceId: workflowId,
      resourceName: 'Daily Reconciliation',
      description: `Scheduled daily reconciliation skipped (${reason}): ${SKIP_TEXT[reason]}`,
      tenantId,
    });
    return { outcome: 'skipped', reason };
  }
}
