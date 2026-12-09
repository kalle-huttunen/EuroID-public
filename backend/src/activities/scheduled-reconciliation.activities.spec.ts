/**
 * ScheduledReconciliationActivities: the tick of a tenant's reconciliation schedule runs the
 * start guard in that tenant's context, so the setting, the connectors and the start are the
 * tenant's own.
 */
import { getCurrentTenantId } from '@infrastructure/multi-tenancy/tenant-context.helper';
import type { ScheduledReconciliationService } from '../modules/reconciliation/scheduled-reconciliation.service';
import { ScheduledReconciliationActivities } from './scheduled-reconciliation.activities';

describe('ScheduledReconciliationActivities', () => {
  it('runs the scheduled start in the tenant context', async () => {
    const tenants: string[] = [];
    const startScheduledRun = jest.fn(async () => {
      tenants.push(getCurrentTenantId());
      return { outcome: 'started' as const, workflowId: 't-acme-daily-recon' };
    });
    const activities = new ScheduledReconciliationActivities({
      startScheduledRun,
    } as unknown as ScheduledReconciliationService);

    const result = await activities.startScheduledReconciliation('acme', 'corr-1');

    expect(result).toEqual({ outcome: 'started', workflowId: 't-acme-daily-recon' });
    expect(startScheduledRun).toHaveBeenCalledWith('acme');
    expect(tenants).toEqual(['acme']);
  });

  it('records a failed start in the tenant context', async () => {
    const tenants: string[] = [];
    const recordFailedStart = jest.fn(async () => {
      tenants.push(getCurrentTenantId());
    });
    const activities = new ScheduledReconciliationActivities({
      recordFailedStart,
    } as unknown as ScheduledReconciliationService);
    const failure = { type: 'ServiceError', message: '14 UNAVAILABLE' };

    await activities.recordScheduledRunFailure('acme', failure, 'corr-1');

    expect(recordFailedStart).toHaveBeenCalledWith('acme', failure);
    expect(tenants).toEqual(['acme']);
    await expect(activities.recordScheduledRunFailure('', failure)).rejects.toThrow('[SECURITY]');
  });

  it('refuses an empty tenant id', async () => {
    const startScheduledRun = jest.fn();
    const activities = new ScheduledReconciliationActivities({
      startScheduledRun,
    } as unknown as ScheduledReconciliationService);

    await expect(activities.startScheduledReconciliation('')).rejects.toThrow('[SECURITY]');
    await expect(activities.startScheduledReconciliation('  ')).rejects.toThrow('[SECURITY]');
    expect(startScheduledRun).not.toHaveBeenCalled();
  });
});
