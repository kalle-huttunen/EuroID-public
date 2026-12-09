/**
 * Scheduled Reconciliation Workflow: what a tenant's reconciliation schedule starts. One activity
 * call (startScheduledReconciliation) checks tenant and setting and starts the daily run under its
 * fixed id; the workflow passes the tenant id and answers what the activity did.
 *
 * Pure Jest mocks, as scheduled-sync.workflow.spec.ts.
 */

const mockActivities: Record<string, jest.Mock> = {};
const stableRefs: Record<string, (...args: unknown[]) => unknown> = {};

jest.mock('@temporalio/workflow', () => ({
  proxyActivities: jest.fn(
    () =>
      new Proxy(
        {},
        {
          get: (_target: unknown, prop: string) => {
            if (!stableRefs[prop]) {
              if (!mockActivities[prop]) mockActivities[prop] = jest.fn();
              stableRefs[prop] = (...args: unknown[]) => mockActivities[prop](...args);
            }
            return stableRefs[prop];
          },
        },
      ),
  ),
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { ActivityFailure, ApplicationFailure, RetryState } from '@temporalio/common';
import { scheduledReconciliationWorkflow } from './scheduled-reconciliation.workflow';

describe('Scheduled Reconciliation Workflow', () => {
  beforeEach(() => {
    Object.keys(mockActivities).forEach((key) => delete mockActivities[key]);
  });

  it('returns a started run', async () => {
    mockActivities.startScheduledReconciliation = jest
      .fn()
      .mockResolvedValue({ outcome: 'started', workflowId: 't-acme-daily-recon' });

    const result = await scheduledReconciliationWorkflow({ tenantId: 'acme' });

    expect(result).toEqual({ outcome: 'started', workflowId: 't-acme-daily-recon' });
    expect(mockActivities.startScheduledReconciliation).toHaveBeenCalledWith('acme');
  });

  it('returns a skipped tick as it is', async () => {
    mockActivities.startScheduledReconciliation = jest
      .fn()
      .mockResolvedValue({ outcome: 'skipped', reason: 'tenant-inactive' });

    await expect(scheduledReconciliationWorkflow({ tenantId: 'acme' })).resolves.toEqual({
      outcome: 'skipped',
      reason: 'tenant-inactive',
    });
  });

  it('fails when the activity fails', async () => {
    mockActivities.startScheduledReconciliation = jest
      .fn()
      .mockRejectedValue(new Error('Temporal is not connected'));
    mockActivities.recordScheduledRunFailure = jest.fn().mockResolvedValue(undefined);

    await expect(scheduledReconciliationWorkflow({ tenantId: 'acme' })).rejects.toThrow(
      'Temporal is not connected',
    );
  });

  it('records a start that failed after its retries in the audit trail, then fails with it', async () => {
    const failure = new ActivityFailure(
      'Activity task failed',
      'startScheduledReconciliation',
      '1',
      RetryState.MAXIMUM_ATTEMPTS_REACHED,
      'worker-1',
      ApplicationFailure.create({ message: '14 UNAVAILABLE: no connection', type: 'ServiceError' }),
    );
    mockActivities.startScheduledReconciliation = jest.fn().mockRejectedValue(failure);
    mockActivities.recordScheduledRunFailure = jest.fn().mockResolvedValue(undefined);

    await expect(scheduledReconciliationWorkflow({ tenantId: 'acme' })).rejects.toBe(failure);
    expect(mockActivities.recordScheduledRunFailure).toHaveBeenCalledWith('acme', {
      type: 'ServiceError',
      message: '14 UNAVAILABLE: no connection',
    });
  });

  it('fails with the start failure when its audit entry cannot be written either', async () => {
    const failure = new Error('Temporal is not connected');
    mockActivities.startScheduledReconciliation = jest.fn().mockRejectedValue(failure);
    mockActivities.recordScheduledRunFailure = jest
      .fn()
      .mockRejectedValue(new Error('audit store down'));

    await expect(scheduledReconciliationWorkflow({ tenantId: 'acme' })).rejects.toBe(failure);
    expect(mockActivities.recordScheduledRunFailure).toHaveBeenCalledWith('acme', {
      type: 'Error',
      message: 'Temporal is not connected',
    });
  });

  it('records nothing for a started run or a skipped tick', async () => {
    mockActivities.startScheduledReconciliation = jest
      .fn()
      .mockResolvedValue({ outcome: 'skipped', reason: 'open-run' });
    mockActivities.recordScheduledRunFailure = jest.fn();

    await scheduledReconciliationWorkflow({ tenantId: 'acme' });

    expect(mockActivities.recordScheduledRunFailure).not.toHaveBeenCalled();
  });
});
