/**
 * The default-queue activities of the backfilled baseline check: each runs in the tenant it is
 * given (the store, the plan and the settle step read and write in that tenant only) and refuses
 * to run without one.
 */
import { requestContext } from '@infrastructure/middleware/correlation.middleware';
import type { BaselineCheckPlan, BaselineRemovalOutcome } from '@shared/types/baseline-check';
import type { BaselineCheckService } from '../modules/mover/baseline-check.service';
import type { BaselineVerificationStore } from '../modules/mover/baseline-verification.store';
import { BaselineVerificationActivities } from './baseline-verification.activities';

const TENANT = 'tenant-a';
const ID = '64b000000000000000000001';
const PLAN: BaselineCheckPlan = { outcome: 'check', systems: [], unchecked: [], requestGrants: [] };
const OUTCOME: BaselineRemovalOutcome = {
  plan: PLAN,
  fresh: { findings: [], unchecked: [] },
  removed: [],
  keep: [],
  failures: [],
  decidedBy: 'admin@acme.test',
};

function setup() {
  const tenants: string[] = [];
  const seen = <T>(value: T) =>
    jest.fn(async () => {
      tenants.push(requestContext.getStore()?.tenantId ?? '');
      return value;
    });
  const store = {
    listBackfilled: seen([ID]),
    recordCheck: seen('verified'),
    settle: seen('verified'),
  };
  const checks = { plan: seen(PLAN) };
  const activities = new BaselineVerificationActivities(
    checks as unknown as BaselineCheckService,
    store as unknown as BaselineVerificationStore,
  );
  return { activities, store, checks, tenants };
}

describe('BaselineVerificationActivities', () => {
  it('runs each activity in the tenant it is given', async () => {
    const { activities, store, checks, tenants } = setup();

    await expect(activities.listBackfilledBaselines(TENANT, null, 25, 'wf-1')).resolves.toEqual([
      ID,
    ]);
    await expect(activities.planBaselineCheck(ID, TENANT, 'wf-1')).resolves.toEqual(PLAN);
    await expect(
      activities.recordBaselineCheck(ID, PLAN, { findings: [], unchecked: [] }, TENANT, 'wf-1'),
    ).resolves.toBe('verified');
    await expect(activities.settleBaselineDecision(ID, OUTCOME, TENANT, 'wf-r')).resolves.toBe(
      'verified',
    );

    expect(tenants).toEqual([TENANT, TENANT, TENANT, TENANT]);
    expect(store.listBackfilled).toHaveBeenCalledWith(TENANT, null, 25);
    expect(checks.plan).toHaveBeenCalledWith(ID, TENANT);
    expect(store.recordCheck).toHaveBeenCalledWith(
      TENANT,
      ID,
      PLAN,
      { findings: [], unchecked: [] },
      expect.any(String),
    );
    // The removal workflow's id is the correlation id: it names the removal on the record
    expect(store.settle).toHaveBeenCalledWith(TENANT, ID, OUTCOME, 'wf-r');
  });

  it('refuses an empty tenant id', async () => {
    const { activities, store, checks } = setup();

    await expect(activities.listBackfilledBaselines('', null, 25)).rejects.toThrow(
      'tenantId is required',
    );
    await expect(activities.planBaselineCheck(ID, ' ')).rejects.toThrow('tenantId is required');
    await expect(activities.recordBaselineCheck(ID, PLAN, null, '')).rejects.toThrow(
      'tenantId is required',
    );
    await expect(activities.settleBaselineDecision(ID, OUTCOME, '')).rejects.toThrow(
      'tenantId is required',
    );
    expect(store.listBackfilled).not.toHaveBeenCalled();
    expect(checks.plan).not.toHaveBeenCalled();
    expect(store.recordCheck).not.toHaveBeenCalled();
    expect(store.settle).not.toHaveBeenCalled();
  });
});
