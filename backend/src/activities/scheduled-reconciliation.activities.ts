/**
 * Scheduled Reconciliation Activities
 *
 * The tick of a tenant's reconciliation schedule (scheduledReconciliationWorkflow): runs the start
 * guard and the start of the daily run in the tenant's context, so the stored setting, the
 * installed connectors and the run are the tenant's own.
 */

import { Injectable } from '@nestjs/common';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { validateActivityContext } from '@shared/utils/activity-context';
import { ScheduledReconciliationService } from '../modules/reconciliation/scheduled-reconciliation.service';
import type {
  ScheduledReconciliationFailure,
  ScheduledReconciliationResult,
} from '../workflows/scheduled-reconciliation.workflow';

@Injectable()
export class ScheduledReconciliationActivities {
  constructor(private readonly schedule: ScheduledReconciliationService) {}

  async startScheduledReconciliation(
    tenantId: string,
    correlationId?: string,
  ): Promise<ScheduledReconciliationResult> {
    validateActivityContext({ tenantId, correlationId });
    return withTenantContext(tenantId, () => this.schedule.startScheduledRun(tenantId), {
      correlationId,
    });
  }

  /** The start failed after its retries: one audit entry in the tenant's trail. */
  async recordScheduledRunFailure(
    tenantId: string,
    failure: ScheduledReconciliationFailure,
    correlationId?: string,
  ): Promise<void> {
    validateActivityContext({ tenantId, correlationId });
    return withTenantContext(tenantId, () => this.schedule.recordFailedStart(tenantId, failure), {
      correlationId,
    });
  }
}
